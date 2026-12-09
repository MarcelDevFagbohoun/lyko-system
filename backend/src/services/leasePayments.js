'use strict';

/**
 * Opérations sur les baux et leurs paiements de loyer : fin de bail, registre, annulation et
 * enregistrement d'un paiement. Déplacé à l'identique depuis `routes/leases.js` : la route garde la
 * validation, les codes HTTP, les logs et la portée agent (`resolvePropertyScope`).
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { computeArrears, allocateRentPayment, firstRentCycleMonth } = require('./rentTracking');
const { claimIdempotencyKey, hasRecentIdenticalRentPayment, DUPLICATE_MESSAGE } = require('./paymentGuards');
const { assertPeriodOpen, assertPeriodOpenLocked, getTenantRhythm } = require('./accountingPeriods');
const { extourneEcriture } = require('./gl/glReversalService');
const { getEscrowBalances } = require('./commission');
const { resolveOwnerFromLease } = require('./gl/glAccountResolver');
const { notifyRentPaymentsRecorded } = require('./payments/notify');
const { notifyLeaseStaff } = require('./push/notifyLeaseEvent');
const { genererEcriture, isModuleActive } = require('./gl/glPostingService');
const { getOrCreateIssuance, ensureShareToken } = require('./documentIssuance');
const { generatePortalToken, hashToken } = require('../utils/tokens');
const { loadLease, recordRentPayment } = require('./rentPayments');
const { assertLeaseNotArchived } = require('./leaseGuards');

// Un lien de paiement expire par défaut sous 48h — assez pour laisser le
// temps au locataire de le recevoir et payer, sans rester valide indéfiniment.
const PAYMENT_LINK_TTL_HOURS = 48;

/** Termine un bail (libère l'unité) — refusé tant qu'une caution est à régulariser. */
async function endLease(tenantId, leaseId, scopeAgentId, endDate) {
  const conn = await pool.getConnection();
  try {
    const lease = await loadLease(conn, tenantId, leaseId, scopeAgentId);
    assertLeaseNotArchived(lease);
    if (lease.status !== 'active') throw new ApiError(400, 'Ce bail est déjà terminé');

    if (Number(lease.deposit_amount) > 0 && lease.deposit_status === 'held') {
      throw new ApiError(
        409,
        'La caution de ce bail est encore à régulariser — terminez le bail via un état des lieux de sortie (Locataires → Sortie), pas ce raccourci.',
      );
    }
    const [[heldAdditional]] = await conn.query(
      "SELECT COUNT(*) AS n FROM lease_deposits WHERE lease_id = :leaseId AND status = 'held'",
      { leaseId },
    );
    if (Number(heldAdditional.n) > 0) {
      throw new ApiError(
        409,
        'Une caution supplémentaire (SBEE/SONEB/peinture) de ce bail est encore à régulariser — terminez le bail via un état des lieux de sortie (Locataires → Sortie), pas ce raccourci.',
      );
    }

    await conn.beginTransaction();
    // Bug corrigé (audit du 2026-11-03, migration 140) : ce raccourci termine le bail SANS passer par
    // un état des lieux de sortie (autorisé seulement quand il n'y a aucune caution à régulariser) —
    // sans `archived_at` posé ici, le locataire disparaissait pour toujours de la fiche Locataires :
    // ni « Actifs » (bail non actif), ni « Archives » (bail non archivé), ni la boîte « État des
    // lieux » (aucun `move_out_reports` créé par ce chemin). Archivé d'office, comme les baux déjà
    // terminés avant cette migration — rien à décaisser ici, donc rien n'attend de décision humaine.
    await conn.query('UPDATE leases SET status = :status, end_date = :endDate, archived_at = NOW() WHERE id = :id', {
      status: 'ended',
      endDate: endDate,
      id: leaseId,
    });
    await conn.query("UPDATE property_units SET status = 'libre' WHERE id = :id", {
      id: lease.unit_id,
    });
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Registre des paiements non annulés du bail. */
async function listLeasePayments(tenantId, leaseId, scopeAgentId) {
  await loadLease(pool, tenantId, leaseId, scopeAgentId);
  const [payments] = await pool.query(
    'SELECT * FROM rent_payments WHERE lease_id = :leaseId AND deleted_at IS NULL ORDER BY paid_at DESC, id DESC',
    { leaseId },
  );
  return payments;
}

/** Annule (suppression logique) un paiement de loyer et extourne son écriture GL. */
async function cancelPayment(tenantId, userId, leaseId, paymentId, scopeAgentId, reason) {
  const conn = await pool.getConnection();
  try {
    const leaseForCancel = await loadLease(conn, tenantId, leaseId, scopeAgentId);
    assertLeaseNotArchived(leaseForCancel);

    const [paymentRows] = await conn.query(
      'SELECT * FROM rent_payments WHERE id = :paymentId AND lease_id = :leaseId AND tenant_id = :tenantId LIMIT 1',
      { paymentId, leaseId, tenantId: tenantId },
    );
    if (!paymentRows[0]) throw new ApiError(404, 'Paiement introuvable');
    if (paymentRows[0].deleted_at) throw new ApiError(409, 'Ce paiement est déjà annulé');

    await assertPeriodOpen(tenantId, paymentRows[0].paid_at);

    // Bug corrigé (audit comptable du 30/09/2026) : cette annulation ne
    // vérifiait jamais son impact sur le solde séquestre du propriétaire —
    // si ce loyer avait déjà servi de base à un versement, l'annuler après
    // coup pouvait faire passer le solde séquestre SOUS ZÉRO, silencieusement
    // (rien ne bloquait, rien n'alertait). Verrouille la fiche du
    // propriétaire (même principe que `assertPayoutWithinBalance`, appelé
    // pour un NOUVEAU versement) avant de décider.
    // Propriétaire EN VIGUEUR à la date du paiement annulé (pas forcément l'actuel) : c'est son
    // solde séquestre, pas celui du propriétaire courant du Bien, que ce loyer a réellement affecté.
    const owner = await resolveOwnerFromLease(conn, tenantId, leaseId, paymentRows[0].paid_at);

    // Bug corrigé (audit fermeture du mois, point 5, 16/10/2026) : SI une écriture GL validée existe
    // pour ce paiement, son extourne plus bas est datée AUJOURD'HUI (date de l'écriture MIROIR
    // elle-même, jamais celle du paiement annulé, déjà vérifiée ci-dessus) — jamais vérifiée contre la
    // clôture du mois jusqu'ici. Même principe que le correctif déjà en place sur l'extourne MANUELLE.
    const todayIso = new Date().toISOString().slice(0, 10);
    const [[existingGlEntry]] = await conn.query(
      "SELECT id FROM gl_entries WHERE tenant_id = :tenantId AND source_table = 'rent_payments' AND source_id = :paymentId AND status = 'validee' LIMIT 1",
      { tenantId: tenantId, paymentId },
    );
    if (existingGlEntry) await assertPeriodOpen(tenantId, todayIso);

    await conn.beginTransaction();
    // Bug corrigé (audit sécurité/logique) : re-vérifie SOUS VERROU, dans la
    // transaction — la vérification ci-dessus (avant `beginTransaction`)
    // n'empêchait pas une clôture de mois de se glisser entre les deux.
    await assertPeriodOpenLocked(conn, tenantId, paymentRows[0].paid_at);
    if (existingGlEntry) await assertPeriodOpenLocked(conn, tenantId, todayIso);
    await conn.query('SELECT id FROM owners WHERE id = :id AND tenant_id = :tenantId FOR UPDATE', {
      id: owner.id,
      tenantId: tenantId,
    });

    await conn.query(
      'UPDATE rent_payments SET deleted_at = NOW(), deleted_by = :by, deleted_reason = :reason WHERE id = :id',
      { by: userId, reason, id: paymentId },
    );

    // Relit le solde séquestre SOUS CE VERROU, avec l'annulation déjà
    // appliquée dans CETTE transaction (visible ici, pas encore commitée) —
    // si ce loyer avait déjà été versé au propriétaire, l'annuler ferait
    // passer son solde sous zéro : on refuse plutôt que de laisser un
    // décalage invisible entre ce qui a été versé et ce qui a réellement
    // été encaissé.
    const balancesAfterCancel = await getEscrowBalances(tenantId, conn);
    const ownerBalanceAfterCancel = balancesAfterCancel.get(owner.id)?.balance ?? 0;
    if (ownerBalanceAfterCancel < 0) {
      throw new ApiError(
        409,
        `Impossible d'annuler ce paiement : ce montant a déjà été versé à ${owner.name} (le solde séquestre passerait à ${ownerBalanceAfterCancel} FCFA). Régularisez d'abord ce versement.`,
      );
    }

    const [glEntryRows] = await conn.query(
      "SELECT id, status FROM gl_entries WHERE tenant_id = :tenantId AND source_table = 'rent_payments' AND source_id = :paymentId LIMIT 1",
      { tenantId: tenantId, paymentId },
    );
    if (glEntryRows[0] && glEntryRows[0].status === 'validee') {
      await extourneEcriture(conn, {
        tenantId: tenantId,
        entryId: glEntryRows[0].id,
        entryDate: new Date().toISOString().slice(0, 10),
        userId: userId,
        reason: `Paiement annulé — ${reason}`,
      });
    }

    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Enregistre un paiement de loyer (répartition multi-mois, quittances, écriture GL). */
async function createPayment(tenantId, userId, leaseId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const lease = await loadLease(conn, tenantId, leaseId, scopeAgentId);
    assertLeaseNotArchived(lease);
    if (lease.status !== 'active') throw new ApiError(400, 'Ce bail est terminé, impossible d\'ajouter un paiement');
    await assertPeriodOpen(tenantId, data.paidAt);

    await conn.beginTransaction();
    // Bug corrigé (audit sécurité/logique) : re-vérifie SOUS VERROU, dans la
    // transaction — voir le commentaire détaillé sur `assertPeriodOpenLocked`.
    await assertPeriodOpenLocked(conn, tenantId, data.paidAt);

    // Sérialise les enregistrements concurrents sur ce bail : un double-clic ou
    // deux requêtes simultanées ne pourront pas insérer chacune sans voir l'autre.
    await conn.query('SELECT id FROM leases WHERE id = :leaseId FOR UPDATE', { leaseId });

    // Garde anti-doublon (étape 36). Voie normale : une clé d'idempotence jointe à l'envoi,
    // réclamée ici dans la transaction — un vrai doublon (rejeu de la file hors-ligne après une
    // réponse perdue, nouvelle tentative réseau) est refusé, mais deux paiements VOULUS ne sont
    // jamais confondus, même de montants égaux le même jour avec le même mode (deux moitiés d'un
    // loyer, par exemple). Envoi SANS clé (ancien client) : heuristique héritée, qui compare
    // désormais aussi le MONTANT — elle refusait à tort de payer le reste d'un mois partiel juste
    // après un premier versement. (Le verrou FOR UPDATE ci-dessus sérialise déjà les envois
    // strictement simultanés ; un mois différent reste toujours permis.)
    if (data.idempotencyKey) {
      await claimIdempotencyKey(conn, tenantId, 'rent_payment', data.idempotencyKey);
    } else {
      const isCalendaireForGuard = lease.rent_due_day != null;
      const rhythmForGuard = { mode: isCalendaireForGuard ? 'calendaire' : 'jour_fixe' };
      const [payRowsForGuard] = await conn.query(
        'SELECT covers_month, covers_period_start, amount FROM rent_payments WHERE lease_id = :leaseId AND deleted_at IS NULL',
        { leaseId },
      );
      const startDateForGuard =
        lease.start_date instanceof Date ? lease.start_date.toISOString().slice(0, 10) : lease.start_date;
      const arrearsForGuard = computeArrears({
        startDate: startDateForGuard,
        createdAt: lease.created_at,
        upToDateAtOnboarding: !!lease.up_to_date_at_onboarding,
        rentDueDay: lease.rent_due_day,
        rentDueOffsetDays: lease.rent_due_offset_days,
        rentTiming: lease.rent_timing,
        monthlyRent: lease.monthly_rent,
        entryProration: lease.entry_proration,
        payments: payRowsForGuard.map((r) => ({
          coversMonth: isCalendaireForGuard
            ? r.covers_month
            : r.covers_period_start instanceof Date
              ? r.covers_period_start.toISOString().slice(0, 10)
              : String(r.covers_period_start).slice(0, 10),
          amount: Number(r.amount),
        })),
        rhythm: rhythmForGuard,
      });
      const startMonthForGuard =
        data.coversMonth && data.coversMonth >= arrearsForGuard.nextDueMonth
          ? data.coversMonth
          : arrearsForGuard.nextDueMonth;
      // Montant de la PREMIÈRE écriture que ce paiement créerait (même répartition que `recordRentPayment`).
      const firstAllocation = allocateRentPayment({
        nextDueMonth: startMonthForGuard,
        monthlyRent: lease.monthly_rent,
        alreadyPaidForNextDueMonth: startMonthForGuard === arrearsForGuard.nextDueMonth ? arrearsForGuard.paidForNextDueMonth : 0,
        amount: data.amount,
        rhythm: rhythmForGuard,
      }).allocations[0];
      if (
        firstAllocation &&
        (await hasRecentIdenticalRentPayment(conn, {
          leaseId,
          coversPeriodStart: isCalendaireForGuard ? `${startMonthForGuard}-01` : startMonthForGuard,
          paidAt: data.paidAt,
          paymentMethod: data.paymentMethod,
          amount: firstAllocation.amount,
        }))
      ) {
        throw new ApiError(409, DUPLICATE_MESSAGE, { code: ['duplicate_request'] });
      }
    }

    const { fullMonths, partialAmount, monthsCovered, payments: created } = await recordRentPayment(conn, {
      tenantId: tenantId,
      lease,
      coversMonth: data.coversMonth,
      amount: data.amount,
      paymentMethod: data.paymentMethod,
      paidAt: data.paidAt,
      notes: data.notes,
      recordedBy: userId,
    });

    await conn.commit();
    notifyRentPaymentsRecorded(tenantId, created.map((c) => c.paymentId));
    // Notification push au DG + à l'agent du bien — jamais bloquant pour le paiement déjà enregistré.
    notifyLeaseStaff(tenantId, lease.property_agent_id, {
      title: 'Paiement reçu',
      body: `${Number(data.amount).toLocaleString('fr-FR')} F — ${lease.property_label ? `${lease.property_label} ` : ''}${lease.unit_code}, ${lease.property_address}`,
      url: `/espace/locataires/${lease.renter_id}`,
      tag: 'payment',
    }).catch(() => {});
    return { created, monthsCovered, fullMonths, partialAmount };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Pénalités de retard du bail (lignes brutes) + total réglé par pénalité. */
async function listLateFees(tenantId, leaseId, scopeAgentId) {
  await loadLease(pool, tenantId, leaseId, scopeAgentId);
  const [rows] = await pool.query(
    `SELECT lf.*, u.first_name, u.last_name, u.role
     FROM late_fees lf LEFT JOIN users u ON u.id = lf.applied_by
     WHERE lf.lease_id = :leaseId ORDER BY lf.applied_at DESC, lf.id DESC`,
    { leaseId },
  );
  const lateFeeIds = rows.map((r) => r.id);
  let paidById = new Map();
  if (lateFeeIds.length > 0) {
    const placeholders = lateFeeIds.map(() => '?').join(',');
    const [paidRows] = await pool.query(
      `SELECT late_fee_id, SUM(amount) AS paid FROM late_fee_payments WHERE late_fee_id IN (${placeholders}) GROUP BY late_fee_id`,
      lateFeeIds,
    );
    paidById = new Map(paidRows.map((p) => [p.late_fee_id, Number(p.paid)]));
  }
  return { rows, paidById };
}

/** Solde restant d'UNE pénalité (un bail peut en avoir plusieurs, réglées indépendamment). */
async function getLateFeeRemaining(conn, tenantId, lateFee) {
  const [rows] = await conn.query(
    'SELECT COALESCE(SUM(amount), 0) AS paid FROM late_fee_payments WHERE late_fee_id = :lateFeeId AND tenant_id = :tenantId',
    { lateFeeId: lateFee.id, tenantId },
  );
  return Number(lateFee.amount) - Number(rows[0].paid);
}

/** Règle (totalement ou partiellement) une pénalité de retard déjà appliquée. */
async function payLateFee(tenantId, userId, leaseId, lateFeeId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const lease = await loadLease(conn, tenantId, leaseId, scopeAgentId);
    assertLeaseNotArchived(lease);
    await assertPeriodOpen(tenantId, data.paidAt);

    const [lateFeeRows] = await conn.query(
      'SELECT * FROM late_fees WHERE id = :lateFeeId AND lease_id = :leaseId AND tenant_id = :tenantId LIMIT 1',
      { lateFeeId, leaseId, tenantId: tenantId },
    );
    if (!lateFeeRows[0]) throw new ApiError(404, 'Pénalité introuvable');

    const [renterRows] = await conn.query('SELECT first_name, last_name FROM renters WHERE id = :id', {
      id: lease.renter_id,
    });
    const renterName = renterRows[0] ? `${renterRows[0].first_name} ${renterRows[0].last_name}` : 'Locataire';

    await conn.beginTransaction();
    // Bug corrigé (audit sécurité/logique) : re-vérifie SOUS VERROU, dans la
    // transaction — voir le commentaire détaillé sur `assertPeriodOpenLocked`.
    await assertPeriodOpenLocked(conn, tenantId, data.paidAt);

    // Verrouille la pénalité : deux règlements simultanés ne doivent jamais pouvoir dépasser ensemble
    // le solde restant (même principe que le règlement de la dette initiale ci-dessus).
    await conn.query('SELECT id FROM late_fees WHERE id = :lateFeeId FOR UPDATE', { lateFeeId });
    if (data.idempotencyKey) await claimIdempotencyKey(conn, tenantId, 'late_fee_payment', data.idempotencyKey);

    const remaining = await getLateFeeRemaining(conn, tenantId, lateFeeRows[0]);
    if (remaining <= 0) {
      throw new ApiError(409, 'Cette pénalité est déjà intégralement réglée');
    }
    if (data.amount > remaining) {
      throw new ApiError(400, `Le montant dépasse le solde restant (${remaining} FCFA)`);
    }

    const [result] = await conn.query(
      `INSERT INTO late_fee_payments (tenant_id, late_fee_id, amount, payment_method, paid_at, notes, recorded_by)
       VALUES (:tenantId, :lateFeeId, :amount, :method, :paidAt, :notes, :recordedBy)`,
      {
        tenantId: tenantId,
        lateFeeId,
        amount: data.amount,
        method: data.paymentMethod,
        paidAt: data.paidAt,
        notes: data.notes,
        recordedBy: userId,
      },
    );
    const paymentId = result.insertId;

    if (await isModuleActive(conn, tenantId)) {
      await genererEcriture(conn, {
        tenantId: tenantId,
        operationType: 'penalite_retard_encaissee',
        entryDate: data.paidAt,
        amount: data.amount,
        paymentMethod: data.paymentMethod,
        narrationVars: { locataire: renterName },
        sourceTable: 'late_fee_payments',
        sourceId: paymentId,
        createdBy: userId,
        context: { leaseId },
      });
    }

    await conn.commit();
    return { paymentId, remaining: remaining - data.amount };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Applique une pénalité de retard (montant toujours saisi à la main). */
async function createLateFee(tenantId, userId, leaseId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const lease = await loadLease(conn, tenantId, leaseId, scopeAgentId);
    assertLeaseNotArchived(lease);
    if (lease.status !== 'active') throw new ApiError(400, 'Ce bail est terminé, impossible d\'appliquer une pénalité');

    const [renterRows] = await conn.query('SELECT first_name, last_name FROM renters WHERE id = :id', {
      id: lease.renter_id,
    });
    const renterName = renterRows[0] ? `${renterRows[0].first_name} ${renterRows[0].last_name}` : 'Locataire';

    await conn.beginTransaction();
    // Clé d'idempotence (étape 36) : un envoi en double n'enregistre rien de plus.
    if (data.idempotencyKey) await claimIdempotencyKey(conn, tenantId, 'late_fee', data.idempotencyKey);

    const [result] = await conn.query(
      `INSERT INTO late_fees (tenant_id, lease_id, amount, applied_at, reason, applied_by)
       VALUES (:tenantId, :leaseId, :amount, :appliedAt, :reason, :by)`,
      {
        tenantId: tenantId,
        leaseId,
        amount: data.amount,
        appliedAt: data.appliedAt,
        reason: data.reason,
        by: userId,
      },
    );
    const lateFeeId = result.insertId;

    if (await isModuleActive(conn, tenantId)) {
      await genererEcriture(conn, {
        tenantId: tenantId,
        operationType: 'penalite_retard',
        entryDate: data.appliedAt,
        amount: data.amount,
        narrationVars: { locataire: renterName },
        sourceTable: 'late_fees',
        sourceId: lateFeeId,
        createdBy: userId,
        context: { leaseId },
      });
    }

    await conn.commit();
    return lateFeeId;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/** Photos de solde figées à chaque clôture de mois. */
async function listBalanceSnapshots(tenantId, leaseId, scopeAgentId) {
  await loadLease(pool, tenantId, leaseId, scopeAgentId);
  const [rows] = await pool.query(
    'SELECT period, amount_due, created_at FROM lease_balance_snapshots WHERE lease_id = :leaseId ORDER BY period DESC',
    { leaseId },
  );
  return rows;
}

/** Solde restant de la dette initiale d'un bail (montant déclaré − paiements déjà enregistrés). */
async function getOpeningDebtRemaining(conn, tenantId, lease) {
  const [rows] = await conn.query(
    'SELECT COALESCE(SUM(amount), 0) AS paid FROM lease_opening_debt_payments WHERE lease_id = :leaseId AND tenant_id = :tenantId',
    { leaseId: lease.id, tenantId },
  );
  return Number(lease.opening_debt_amount) - Number(rows[0].paid);
}

/**
 * Résumé des impayés à l'entrée encore dus, pour affichage sur la quittance de loyer (demande
 * utilisateur, 2026-11-12 : « les impayés doivent apparaître jusqu'au paiement définitif ») — tant
 * qu'il reste un centime dû, chaque quittance émise pour ce bail l'affiche ; `null` dès que le solde
 * est à zéro (plus rien à rappeler). Détail par poste (type + mois) si ce bail a été créé avec ce
 * détail (voir migration 151), sinon une seule ligne globale (ancien comportement, toujours valide).
 */
async function getOpeningDebtReceiptSummary(tenantId, lease) {
  const remaining = await getOpeningDebtRemaining(pool, tenantId, lease);
  if (remaining <= 0) return null;

  const [itemRows] = await pool.query(
    `SELECT i.id, i.debt_type, i.period_month, i.label, i.amount,
            COALESCE((SELECT SUM(amount) FROM lease_opening_debt_item_payments WHERE item_id = i.id), 0) AS paid
     FROM lease_opening_debt_items i
     WHERE i.lease_id = :leaseId AND i.tenant_id = :tenantId
     ORDER BY i.period_month ASC, i.debt_type ASC, i.id ASC`,
    { leaseId: lease.id, tenantId },
  );
  const items = itemRows
    .map((r) => ({
      debtType: r.debt_type,
      periodMonth: r.period_month,
      label: r.label,
      remaining: Number(r.amount) - Number(r.paid),
    }))
    .filter((i) => i.remaining > 0);

  return { remaining, items };
}

/** Règle (totalement ou partiellement) la dette initiale déclarée à la création du bail. */
async function payOpeningDebt(tenantId, userId, leaseId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const lease = await loadLease(conn, tenantId, leaseId, scopeAgentId);
    assertLeaseNotArchived(lease);
    await assertPeriodOpen(tenantId, data.paidAt);

    const [renterRows] = await conn.query('SELECT first_name, last_name FROM renters WHERE id = :id', {
      id: lease.renter_id,
    });
    const renterName = renterRows[0] ? `${renterRows[0].first_name} ${renterRows[0].last_name}` : 'Locataire';

    await conn.beginTransaction();
    // Bug corrigé (audit sécurité/logique) : re-vérifie SOUS VERROU, dans la
    // transaction — voir le commentaire détaillé sur `assertPeriodOpenLocked`.
    await assertPeriodOpenLocked(conn, tenantId, data.paidAt);

    // Verrouille le bail : deux règlements simultanés ne doivent jamais
    // pouvoir dépasser ensemble le solde restant (même principe que le
    // verrou sur le paiement de loyer ci-dessus).
    await conn.query('SELECT id FROM leases WHERE id = :leaseId FOR UPDATE', { leaseId });
    // Clé d'idempotence (étape 36) : un envoi en double n'enregistre rien de plus.
    if (data.idempotencyKey) await claimIdempotencyKey(conn, tenantId, 'opening_debt_payment', data.idempotencyKey);

    const remaining = await getOpeningDebtRemaining(conn, tenantId, lease);
    if (remaining <= 0) {
      throw new ApiError(409, 'Aucun impayé restant à l\'entrée pour ce bail');
    }
    if (data.amount > remaining) {
      throw new ApiError(400, `Le montant dépasse le solde restant (${remaining} FCFA)`);
    }

    const [result] = await conn.query(
      `INSERT INTO lease_opening_debt_payments (tenant_id, lease_id, amount, payment_method, paid_at, notes, recorded_by)
       VALUES (:tenantId, :leaseId, :amount, :method, :paidAt, :notes, :recordedBy)`,
      {
        tenantId: tenantId,
        leaseId,
        amount: data.amount,
        method: data.paymentMethod,
        paidAt: data.paidAt,
        notes: data.notes,
        recordedBy: userId,
      },
    );
    const paymentId = result.insertId;

    if (await isModuleActive(conn, tenantId)) {
      await genererEcriture(conn, {
        tenantId: tenantId,
        operationType: 'dette_initiale_encaissee',
        entryDate: data.paidAt,
        amount: data.amount,
        paymentMethod: data.paymentMethod,
        narrationVars: { locataire: renterName },
        sourceTable: 'lease_opening_debt_payments',
        sourceId: paymentId,
        createdBy: userId,
        context: { leaseId },
      });
    }

    await conn.commit();
    return { paymentId, remaining: remaining - data.amount };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Détail des impayés à l'entrée par type + mois (demande utilisateur, 2026-11-12), avec le solde
 * restant et le statut de CHAQUE poste — jamais stockés, toujours recalculés en sommant les
 * règlements réels (même principe que `getOpeningDebtRemaining`), triés du mois le plus ancien au
 * plus récent.
 */
async function listOpeningDebtItems(tenantId, leaseId, scopeAgentId) {
  await loadLease(pool, tenantId, leaseId, scopeAgentId);
  const [rows] = await pool.query(
    `SELECT i.id, i.debt_type, i.period_month, i.label, i.amount,
            COALESCE((SELECT SUM(amount) FROM lease_opening_debt_item_payments WHERE item_id = i.id), 0) AS paid
     FROM lease_opening_debt_items i
     WHERE i.lease_id = :leaseId AND i.tenant_id = :tenantId
     ORDER BY i.period_month ASC, i.debt_type ASC, i.id ASC`,
    { leaseId, tenantId },
  );
  return rows.map((r) => {
    const amount = Number(r.amount);
    const paid = Number(r.paid);
    const remaining = amount - paid;
    const status = remaining <= 0 ? 'payee' : paid > 0 ? 'partiellement_payee' : 'impayee';
    return { id: r.id, debtType: r.debt_type, periodMonth: r.period_month, label: r.label, amount, paid, remaining, status };
  });
}

/**
 * Règle (totalement ou partiellement) UN poste précis du détail des impayés à l'entrée (demande
 * utilisateur, 2026-11-12). Délègue entièrement l'écriture comptable, le verrouillage anti-double-
 * paiement et la génération de l'écriture au règlement global existant (`payOpeningDebt` ci-dessus) —
 * ce poste n'est qu'un découpage informatif du même solde, jamais une seconde source de vérité :
 * chaque règlement de poste crée AUSSI, automatiquement, la ligne `lease_opening_debt_payments`
 * correspondante, pour que tout ce qui lit déjà ce solde global (comptabilité, commissions, suivi des
 * retards) continue de fonctionner sans rien changer.
 */
async function payOpeningDebtItem(tenantId, userId, leaseId, itemId, scopeAgentId, data) {
  const [itemRows] = await pool.query(
    `SELECT i.amount, i.debt_type, i.period_month,
            l.start_date, l.created_at AS lease_created_at, l.up_to_date_at_onboarding, l.entry_proration, l.rent_due_day,
            COALESCE((SELECT SUM(amount) FROM lease_opening_debt_item_payments WHERE item_id = i.id), 0) AS paid
     FROM lease_opening_debt_items i
     JOIN leases l ON l.id = i.lease_id
     WHERE i.id = :itemId AND i.lease_id = :leaseId AND i.tenant_id = :tenantId LIMIT 1`,
    { itemId, leaseId, tenantId },
  );
  const item = itemRows[0];
  if (!item) throw new ApiError(404, 'Poste introuvable');
  const itemRemaining = Number(item.amount) - Number(item.paid);
  if (itemRemaining <= 0) throw new ApiError(409, 'Ce poste est déjà réglé');

  // Double encaissement du même loyer (bug signalé par l'utilisateur le 2026-11-13) : garde-fou pour
  // les baux créés AVANT le correctif, qui peuvent encore porter un poste « loyer » sur un mois déjà
  // réclamé par le suivi normal (voir `assertOpeningDebtMonthsNotBilledTwice`). Sans lui, régler ce
  // poste encaisserait une seconde fois un loyer déjà encaissable — ou déjà encaissé — depuis le
  // registre des paiements. Les baux créés depuis le correctif ne peuvent plus être dans ce cas.
  if (item.debt_type === 'loyer') {
    const firstBilledMonth = firstRentCycleMonth({
      startDate: item.start_date,
      createdAt: item.lease_created_at,
      upToDateAtOnboarding: !!item.up_to_date_at_onboarding,
      entryProration: item.entry_proration,
      rentDueDay: item.rent_due_day,
      rhythm: await getTenantRhythm(tenantId),
    });
    if (item.period_month >= firstBilledMonth) {
      throw new ApiError(
        409,
        `Le loyer de ce mois est déjà suivi par le registre des paiements de ce bail : il doit être encaissé depuis « Enregistrer un paiement », pas ici. ` +
          `Ce poste fait double emploi (il a été déclaré comme impayé à l'entrée sur un mois déjà facturé) : le régler encaisserait deux fois le même loyer.`,
      );
    }
  }
  if (data.amount > itemRemaining) {
    throw new ApiError(400, `Le montant dépasse le solde restant de ce poste (${itemRemaining} FCFA)`);
  }

  const { paymentId, remaining: leaseRemaining } = await payOpeningDebt(tenantId, userId, leaseId, scopeAgentId, data);
  await pool.query(
    `INSERT INTO lease_opening_debt_item_payments (tenant_id, item_id, lease_payment_id, amount, recorded_by)
     VALUES (:tenantId, :itemId, :paymentId, :amount, :recordedBy)`,
    { tenantId, itemId, paymentId, amount: data.amount, recordedBy: userId },
  );
  return { paymentId, itemRemaining: itemRemaining - data.amount, leaseRemaining };
}

/** Données de la quittance PDF d'un paiement de loyer. */
async function getRentReceiptData(tenantId, leaseId, paymentId, scopeAgentId) {
  const lease = await loadLease(pool, tenantId, leaseId, scopeAgentId);

  const [paymentRows] = await pool.query(
    'SELECT * FROM rent_payments WHERE id = :paymentId AND lease_id = :leaseId AND deleted_at IS NULL LIMIT 1',
    { paymentId, leaseId },
  );
  if (!paymentRows[0]) throw new ApiError(404, 'Paiement introuvable');

  const [receiptRows] = await pool.query('SELECT * FROM receipts WHERE payment_id = :paymentId LIMIT 1', {
    paymentId,
  });
  if (!receiptRows[0]) throw new ApiError(404, 'Quittance introuvable');

  const [renterRows] = await pool.query('SELECT * FROM renters WHERE id = :id LIMIT 1', {
    id: lease.renter_id,
  });
  const [tenantRows] = await pool.query('SELECT * FROM tenants WHERE id = :id LIMIT 1', {
    id: tenantId,
  });
  // Cachet/signature de l'employé qui a réellement encaissé ce paiement
  // (pas forcément celui qui télécharge la quittance aujourd'hui).
  const [issuerRows] = await pool.query('SELECT * FROM users WHERE id = :id LIMIT 1', {
    id: paymentRows[0].recorded_by,
  });
  // Impayés à l'entrée encore dus (demande utilisateur, 2026-11-12) : affichés sur CETTE quittance de
  // loyer jusqu'à leur règlement complet, même s'ils sont sans rapport avec le paiement qui la génère.
  const openingDebt = await getOpeningDebtReceiptSummary(tenantId, lease);
  return {
    lease,
    payment: paymentRows[0],
    receipt: receiptRows[0],
    renter: renterRows[0],
    tenant: tenantRows[0],
    issuer: issuerRows[0] || null,
    openingDebt,
  };
}

/** Données du reçu d'entrée PDF (404 si rien n'a été payé à la signature). */
async function getEntryReceiptData(tenantId, leaseId, scopeAgentId) {
  const lease = await loadLease(pool, tenantId, leaseId, scopeAgentId);

  const [entryReceiptRows] = await pool.query('SELECT * FROM lease_entry_receipts WHERE lease_id = :leaseId LIMIT 1', {
    leaseId,
  });
  if (!entryReceiptRows[0]) {
    throw new ApiError(404, "Aucun reçu d'entrée pour ce bail : rien n'a été payé à la signature.");
  }

  const [renterRows] = await pool.query('SELECT * FROM renters WHERE id = :id LIMIT 1', { id: lease.renter_id });
  const [tenantRows] = await pool.query('SELECT * FROM tenants WHERE id = :id LIMIT 1', { id: tenantId });
  const [issuerRows] = await pool.query('SELECT * FROM users WHERE id = :id LIMIT 1', {
    id: entryReceiptRows[0].created_by,
  });
  const issuance = await getOrCreateIssuance(tenantId, 'recu_entree', entryReceiptRows[0].id);
  return {
    lease,
    entryReceipt: entryReceiptRows[0],
    renter: renterRows[0],
    tenant: tenantRows[0],
    issuer: issuerRows[0] || null,
    issuance,
  };
}

/** Jeton de partage direct de la quittance d'un paiement (idempotent). */
async function getReceiptShareToken(tenantId, leaseId, paymentId, scopeAgentId) {
  await loadLease(pool, tenantId, leaseId, scopeAgentId);

  const [paymentRows] = await pool.query(
    'SELECT id FROM rent_payments WHERE id = :paymentId AND lease_id = :leaseId AND deleted_at IS NULL LIMIT 1',
    { paymentId, leaseId },
  );
  if (!paymentRows[0]) throw new ApiError(404, 'Paiement introuvable');

  const issuance = await getOrCreateIssuance(tenantId, 'quittance', paymentId);
  const token = await ensureShareToken(issuance);
  return token;
}

/** Génère un lien de paiement FedaPay (loyer) ; seule l'empreinte du token est conservée. */
async function createRentPaymentLink(tenantId, userId, leaseId, scopeAgentId, requestedAmount) {
  const lease = await loadLease(pool, tenantId, leaseId, scopeAgentId);
  assertLeaseNotArchived(lease);
  if (lease.status !== 'active') throw new ApiError(400, 'Ce bail est terminé');

  const [[tenant]] = await pool.query('SELECT fedapay_collect_enabled FROM tenants WHERE id = :id LIMIT 1', {
    id: tenantId,
  });
  if (!tenant?.fedapay_collect_enabled) {
    throw new ApiError(400, 'Le paiement en ligne (FedaPay) n\'est pas activé pour votre entreprise (Réglages).');
  }

  // Montant : celui fourni, sinon un mois de loyer (le cas d'usage courant
  // — envoyer un lien pour l'échéance du mois, pas nécessairement tout le
  // retard accumulé, que le personnel ajuste au besoin).
  let amount = Number(requestedAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    amount = Number(lease.monthly_rent);
  }

  const token = generatePortalToken();
  const [result] = await pool.query(
    `INSERT INTO payment_links (tenant_id, kind, lease_id, amount, token_hash, created_by, expires_at)
     VALUES (:tenantId, 'loyer', :leaseId, :amount, :hash, :by, DATE_ADD(NOW(), INTERVAL :ttl HOUR))`,
    { tenantId, leaseId, amount, hash: hashToken(token), by: userId, ttl: PAYMENT_LINK_TTL_HOURS },
  );
  return { token, amount, linkId: result.insertId };
}


/**
 * Pénalités de retard non soldées d'un bail, en FCFA (0 s'il n'y en a aucune).
 *
 * Pendant du `getUnpaidChargesForLease` des charges : la fiche du locataire additionne les deux
 * pour annoncer ce qu'il doit. Les pénalités y manquaient jusqu'à l'audit du 2026-12-09, si bien
 * que le total de la fiche était inférieur à ce que la caisse proposait d'encaisser.
 */
async function getUnpaidLateFeesForLease(tenantId, leaseId) {
  const [[row]] = await pool.query(
    `SELECT COALESCE(SUM(f.amount), 0) AS applied,
            COALESCE((SELECT SUM(fp.amount)
                        FROM late_fee_payments fp
                        JOIN late_fees f2 ON f2.id = fp.late_fee_id
                       WHERE f2.lease_id = :leaseId AND f2.tenant_id = :tenantId), 0) AS paid
       FROM late_fees f
      WHERE f.lease_id = :leaseId AND f.tenant_id = :tenantId`,
    { tenantId, leaseId },
  );
  return Math.max(0, Math.round(Number(row.applied) - Number(row.paid)));
}

module.exports = {
  getUnpaidLateFeesForLease,
  endLease,
  createRentPaymentLink,
  listLeasePayments,
  cancelPayment,
  createPayment,
  listLateFees,
  payLateFee,
  createLateFee,
  listBalanceSnapshots,
  payOpeningDebt,
  listOpeningDebtItems,
  payOpeningDebtItem,
  getOpeningDebtReceiptSummary,
  getRentReceiptData,
  getEntryReceiptData,
  getReceiptShareToken,
};
