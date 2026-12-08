'use strict';

/**
 * Charges locatives, étape 3/5 : clôturer le mois d'un compteur géré
 * (spécification utilisateur du 2026-12-07).
 *
 * L'étape 2 pose les deux côtés du mois — ce que l'entreprise a AVANCÉ, ce qu'elle RÉCUPÈRE — sans
 * jamais trancher. Clôturer, c'est trancher : figer le calcul, dire qui supporte l'écart, et
 * l'appliquer pour de bon.
 *
 *   variance = (avancé + reporté du mois précédent) − récupéré
 *
 *   variance > 0 → RÉPARTIE (propriétaire, ou locataires au prorata / en parts égales)
 *                  ou REPORTÉE (cas normal d'un compteur à carte : ce n'est pas une perte, c'est du
 *                  crédit encore sur la carte).
 *   variance < 0 → SURPLUS, toujours reporté, et le commentaire devient obligatoire : les
 *                  décompteurs qui mesurent plus que la facture, c'est presque toujours une erreur
 *                  de relevé, et seul celui qui clôture sait laquelle.
 *
 * Une part mise sur un locataire vient augmenter SA facture du mois (`utility_charges.amount` et
 * `loss_share_amount`), celle que le relevé a déjà créée — pas une seconde facture. C'est le
 * mécanisme de l'ancien cycle, que la comptabilité, le portail locataire, les relances et l'export
 * savent déjà lire.
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { loadProperty } = require('./properties');
const { utilityLabel } = require('../constants/utilityMeters');
const { assertPeriodOpen, assertPeriodOpenLocked } = require('./accountingPeriods');
const { allocateVariance } = require('./utilityVarianceAllocation');
const { resolveOwnerAtDate } = require('./commission');
const { genererEcriture, isModuleActive } = require('./gl/glPostingService');
const { extourneEcriture } = require('./gl/glReversalService');
const { isoDate, todayIso } = require('../utils/dates');
const { monthBounds, assertMonth } = require('../utils/periodMonth');
const logger = require('../utils/logger');


// ────────────────────────────────────────────────────────────────────────
// Le calcul, partagé par l'aperçu et la validation
// ────────────────────────────────────────────────────────────────────────

/**
 * Tout ce qu'il faut savoir sur le mois d'un compteur géré pour décider. Lecture pure : n'écrit
 * rien, pour que l'écran puisse montrer exactement ce qui va se passer avant qu'on valide.
 */
async function computeSettlement(db, tenantId, meter, month) {
  const [[advancedRow]] = await db.query(
    'SELECT COALESCE(SUM(amount), 0) AS advanced, COUNT(*) AS n FROM utility_meter_invoices WHERE meter_id = :id AND period_month = :month',
    { id: meter.id, month },
  );
  // Le report vient de la DERNIÈRE clôture antérieure, pas forcément du mois juste avant : un mois
  // sans rien à clôturer ne casse pas la chaîne.
  const [[previous]] = await db.query(
    `SELECT period_month, carried_out FROM utility_meter_settlements
     WHERE meter_id = :id AND period_month < :month ORDER BY period_month DESC LIMIT 1`,
    { id: meter.id, month },
  );

  // Tous les décompteurs actifs rattachés, relevés ou non : un relevé manquant interdit la clôture,
  // il faut donc les voir tous.
  const [subMeters] = await db.query(
    `SELECT m.id, m.meter_number, m.unit_id, u.code AS unit_code,
            u.designation AS unit_designation, u.designation_custom AS unit_designation_custom
     FROM utility_meters m
     LEFT JOIN property_units u ON u.id = m.unit_id
     WHERE m.parent_meter_id = :id AND m.status = 'actif'`,
    { id: meter.id },
  );

  const [readings] = await db.query(
    `SELECT r.id, r.meter_id, r.unit_id, r.lease_id, r.amount, r.consumption, r.charge_id,
            ch.id AS live_charge_id, ch.amount AS charge_amount, ch.loss_share_amount, ch.billed_at,
            ch.status AS charge_status,
            COALESCE(pt.paid_total, 0) AS charge_paid,
            m.meter_number, u.code AS unit_code,
            u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            rt.first_name, rt.last_name
     FROM utility_meter_readings r
     JOIN utility_meters m ON m.id = r.meter_id
     LEFT JOIN property_units u ON u.id = r.unit_id
     LEFT JOIN utility_charges ch ON ch.id = r.charge_id AND ch.deleted_at IS NULL
     LEFT JOIN (SELECT charge_id, SUM(amount) AS paid_total FROM utility_payments GROUP BY charge_id) pt
            ON pt.charge_id = ch.id
     LEFT JOIN leases l ON l.id = r.lease_id
     LEFT JOIN renters rt ON rt.id = l.renter_id
     WHERE m.parent_meter_id = :id AND r.period_month = :month
     ORDER BY r.id`,
    { id: meter.id, month },
  );

  const advanced = Number(advancedRow.advanced);
  const carriedIn = previous ? Number(previous.carried_out) : 0;
  const netAdvanced = advanced + carriedIn;
  const recovered = readings.reduce((sum, r) => sum + Number(r.amount), 0);
  const variance = netAdvanced - recovered;

  // Facturables : un bail actif ET une facture vivante à augmenter. Un relevé à consommation nulle
  // n'a pas créé de facture (voir `utilityMeterCycle.recordReading`) — on ne peut pas y poser une
  // part, même en parts égales.
  const billable = readings.filter((r) => r.lease_id && r.live_charge_id);

  const missingReadings = subMeters.filter((sm) => !readings.some((r) => r.meter_id === sm.id));

  return {
    month,
    advanced,
    invoiceCount: Number(advancedRow.n),
    carriedIn,
    carriedFromMonth: previous ? previous.period_month : null,
    netAdvanced,
    recovered,
    variance,
    readings,
    billable,
    subMeters,
    missingReadings,
    // Sur un compteur à carte, un écart positif est du crédit encore sur la carte, pas une perte :
    // le reporter est la seule lecture juste par défaut. L'utilisateur garde la main.
    suggestedTreatment: variance < 0 || meter.payment_mode === 'carte' ? 'reporte' : 'reparti',
    suggestedBearer: meter.default_variance_bearer ?? 'proprietaire',
    suggestedSplit: meter.default_variance_split ?? 'prorata',
  };
}

/** Statut d'une facture d'après ce qui a déjà été réglé dessus et son nouveau montant. */
function chargeStatusFor(paid, amount) {
  if (paid >= amount) return 'payee';
  return paid > 0 ? 'partiellement_payee' : 'impayee';
}

function readingLabel(row) {
  const place = row.unit_designation_custom || row.unit_designation || null;
  return {
    readingId: row.id,
    meterId: row.meter_id,
    meterNumber: row.meter_number ?? null,
    unitId: row.unit_id ?? null,
    unitCode: row.unit_code ?? null,
    unitDesignation: place,
    leaseId: row.lease_id ?? null,
    renterName: row.first_name ? `${row.first_name} ${row.last_name}` : null,
    consumptionAmount: Number(row.amount),
    chargeId: row.live_charge_id ?? null,
    chargeAmount: row.charge_amount == null ? null : Number(row.charge_amount),
    chargePaid: Number(row.charge_paid ?? 0),
    chargeStatus: row.charge_status ?? null,
  };
}

async function loadMeterForSettlement(db, tenantId, meterId, scopeAgentId) {
  const [[meter]] = await db.query(
    'SELECT * FROM utility_meters WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
    { id: meterId, tenantId },
  );
  if (!meter) throw new ApiError(404, 'Compteur introuvable');
  await loadProperty(db, tenantId, meter.property_id, scopeAgentId);
  if (meter.kind !== 'compteur' || meter.billing_owner !== 'entreprise') {
    throw new ApiError(400, 'Seul un compteur géré par l’entreprise se clôture : lui seul porte une avance à récupérer.');
  }
  return meter;
}

/**
 * Ce que donnerait la clôture, sans rien écrire : l'écran montre les parts AVANT de valider, parce
 * que « 1 200 F de plus pour madame X » doit pouvoir être relu et discuté, jamais découvert après.
 */
async function previewSettlement(tenantId, scopeAgentId, meterId, monthInput, options = {}) {
  const month = assertMonth(monthInput);
  const meter = await loadMeterForSettlement(pool, tenantId, meterId, scopeAgentId);
  const existing = await loadSettlement(pool, meter.id, month);
  const computed = await computeSettlement(pool, tenantId, meter, month);

  const treatment = options.treatment ?? computed.suggestedTreatment;
  const bearer = options.bearer ?? computed.suggestedBearer;
  const split = options.split ?? computed.suggestedSplit;
  const applies = treatment === 'reparti' && computed.variance > 0 && bearer === 'locataires';
  const shares = applies
    ? allocateVariance(
        computed.billable.map((r) => ({ key: r.id, consumptionAmount: Number(r.amount) })),
        computed.variance,
        split,
      )
    : new Map();

  return {
    ...publicNumbers(computed),
    meterId: meter.id,
    utilityLabel: utilityLabel(meter.utility_type),
    paymentMode: meter.payment_mode,
    settlement: existing ? settlementToPublic(existing) : null,
    canValidate: !existing && computed.missingReadings.length === 0 && (computed.invoiceCount > 0 || computed.carriedIn !== 0),
    blockers: describeBlockers(existing, computed),
    treatment,
    bearer: treatment === 'reparti' ? bearer : null,
    split: treatment === 'reparti' && bearer === 'locataires' ? split : null,
    commentRequired: computed.variance < 0,
    lines: computed.readings.map((r) => ({ ...readingLabel(r), shareAmount: shares.get(r.id) ?? 0 })),
    allocated: [...shares.values()].reduce((a, b) => a + b, 0),
    ownerAmount:
      treatment === 'reparti' && computed.variance > 0 && bearer === 'proprietaire' ? computed.variance : 0,
    carriedOut: treatment === 'reporte' ? computed.variance : 0,
  };
}

function publicNumbers(computed) {
  return {
    month: computed.month,
    advanced: computed.advanced,
    invoiceCount: computed.invoiceCount,
    carriedIn: computed.carriedIn,
    carriedFromMonth: computed.carriedFromMonth,
    netAdvanced: computed.netAdvanced,
    recovered: computed.recovered,
    variance: computed.variance,
    suggestedTreatment: computed.suggestedTreatment,
    suggestedBearer: computed.suggestedBearer,
    suggestedSplit: computed.suggestedSplit,
    missingReadings: computed.missingReadings.map((m) => ({
      meterId: m.id,
      meterNumber: m.meter_number ?? null,
      unitCode: m.unit_code ?? null,
      unitDesignation: m.unit_designation_custom || m.unit_designation || null,
    })),
  };
}

function describeBlockers(existing, computed) {
  const blockers = [];
  if (existing) blockers.push('Ce mois est déjà clôturé sur ce compteur.');
  if (computed.missingReadings.length > 0) {
    blockers.push(
      `${computed.missingReadings.length} décompteur${computed.missingReadings.length > 1 ? 's' : ''} pas encore relevé${computed.missingReadings.length > 1 ? 's' : ''} : l’écart serait faux.`,
    );
  }
  if (computed.invoiceCount === 0 && computed.carriedIn === 0) {
    blockers.push('Rien n’a été avancé ce mois-ci et rien n’est reporté : il n’y a pas d’écart à trancher.');
  }
  return blockers;
}

// ────────────────────────────────────────────────────────────────────────
// Lecture des clôtures existantes
// ────────────────────────────────────────────────────────────────────────

/** La clôture d'un compteur pour un mois, ou `null`. Sert aussi de verrou aux écritures de l'étape 2. */
async function loadSettlement(db, meterId, month) {
  const [[row]] = await db.query(
    'SELECT * FROM utility_meter_settlements WHERE meter_id = :id AND period_month = :month LIMIT 1',
    { id: meterId, month },
  );
  return row ?? null;
}

function settlementToPublic(row, shares = null, validator = null) {
  return {
    id: row.id,
    meterId: row.meter_id,
    propertyId: row.property_id,
    periodMonth: row.period_month,
    advanced: Number(row.advanced),
    carriedIn: Number(row.carried_in),
    netAdvanced: Number(row.net_advanced),
    recovered: Number(row.recovered),
    variance: Number(row.variance),
    treatment: row.treatment,
    bearer: row.bearer ?? null,
    split: row.split ?? null,
    allocated: Number(row.allocated),
    ownerAmount: Number(row.owner_amount),
    carriedOut: Number(row.carried_out),
    surplusComment: row.surplus_comment ?? null,
    validatedAt: row.validated_at,
    validatedBy: validator ?? null,
    shares,
  };
}

/** La clôture d'un mois avec son détail, pour l'écran et pour les justificatifs. */
async function getSettlement(tenantId, scopeAgentId, meterId, monthInput) {
  const month = assertMonth(monthInput);
  const meter = await loadMeterForSettlement(pool, tenantId, meterId, scopeAgentId);
  const row = await loadSettlement(pool, meter.id, month);
  if (!row) return null;
  const [shares] = await pool.query(
    `SELECT s.*, u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            rt.first_name, rt.last_name, ch.status AS charge_status
     FROM utility_meter_settlement_shares s
     LEFT JOIN property_units u ON u.id = s.unit_id
     LEFT JOIN leases l ON l.id = s.lease_id
     LEFT JOIN renters rt ON rt.id = l.renter_id
     LEFT JOIN utility_charges ch ON ch.id = s.charge_id AND ch.deleted_at IS NULL
     WHERE s.settlement_id = :id ORDER BY s.id`,
    { id: row.id },
  );
  const [[validator]] = await pool.query('SELECT first_name, last_name FROM users WHERE id = :id', { id: row.validated_by });
  return settlementToPublic(
    row,
    shares.map((s) => ({
      readingId: s.reading_id,
      unitId: s.unit_id ?? null,
      unitCode: s.unit_code ?? null,
      unitDesignation: s.unit_designation_custom || s.unit_designation || null,
      renterName: s.first_name ? `${s.first_name} ${s.last_name}` : null,
      consumptionAmount: Number(s.consumption_amount),
      shareAmount: Number(s.share_amount),
      chargeId: s.charge_id ?? null,
      chargeStatus: s.charge_status ?? null,
    })),
    validator ? `${validator.first_name} ${validator.last_name}` : null,
  );
}

// ────────────────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────────────────

/**
 * Clôture le mois : fige le calcul, applique le traitement choisi, trace qui a décidé quoi.
 *
 * Tout tient dans UNE transaction — les parts posées sur les factures des locataires, l'écriture
 * comptable de la part du propriétaire et la clôture elle-même : à moitié appliqué, ce mois serait
 * impossible à rattraper à la main.
 */
async function validateSettlement(tenantId, userId, scopeAgentId, meterId, monthInput, data) {
  const month = assertMonth(monthInput);
  const meter = await loadMeterForSettlement(pool, tenantId, meterId, scopeAgentId);
  const today = todayIso();
  // Vérifié avant d'ouvrir la transaction : c'est le refus le plus fréquent.
  await assertPeriodOpen(tenantId, today);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await assertPeriodOpenLocked(conn, tenantId, today);

    const computed = await computeSettlement(conn, tenantId, meter, month);
    const blockers = describeBlockers(await loadSettlement(conn, meter.id, month), computed);
    if (blockers.length > 0) throw new ApiError(409, blockers.join(' '));

    // Un surplus ne se répartit pas : il n'y a rien à faire payer à personne, seulement à expliquer
    // et à reporter. Le choix du client est ignoré plutôt que refusé — il ne peut pas le deviner
    // avant de voir le calcul.
    const treatment = computed.variance < 0 ? 'reporte' : (data.treatment ?? computed.suggestedTreatment);
    if (computed.variance < 0 && !data.surplusComment) {
      throw new ApiError(
        400,
        'Les décompteurs mesurent plus que ce qui a été avancé. Expliquez pourquoi avant de clôturer : '
          + 'recharge du mois précédent, facture à cheval sur deux mois, erreur de relevé déjà corrigée…',
      );
    }

    const bearer = treatment === 'reparti' && computed.variance > 0 ? (data.bearer ?? computed.suggestedBearer) : null;
    const split = bearer === 'locataires' ? (data.split ?? computed.suggestedSplit) : null;

    let allocated = 0;
    let ownerAmount = 0;
    let carriedOut = 0;
    let shares = new Map();

    if (treatment === 'reporte' || computed.variance === 0) {
      carriedOut = computed.variance;
    } else if (bearer === 'proprietaire') {
      ownerAmount = computed.variance;
    } else {
      if (computed.billable.length === 0) {
        throw new ApiError(
          409,
          'Aucun locataire facturable ce mois-ci : l’écart ne peut pas leur être réparti. '
            + 'Laissez-le au propriétaire, ou reportez-le sur le mois suivant.',
        );
      }
      shares = allocateVariance(
        computed.billable.map((r) => ({ key: r.id, consumptionAmount: Number(r.amount) })),
        computed.variance,
        split,
      );
      allocated = [...shares.values()].reduce((a, b) => a + b, 0);
    }

    const [result] = await conn.query(
      `INSERT INTO utility_meter_settlements
         (tenant_id, meter_id, property_id, period_month, advanced, carried_in, net_advanced, recovered,
          variance, treatment, bearer, split, allocated, owner_amount, carried_out, surplus_comment, validated_by)
       VALUES (:tenantId, :meterId, :propertyId, :month, :advanced, :carriedIn, :netAdvanced, :recovered,
               :variance, :treatment, :bearer, :split, :allocated, :ownerAmount, :carriedOut, :comment, :by)`,
      {
        tenantId,
        meterId: meter.id,
        propertyId: meter.property_id,
        month,
        advanced: computed.advanced,
        carriedIn: computed.carriedIn,
        netAdvanced: computed.netAdvanced,
        recovered: computed.recovered,
        variance: computed.variance,
        treatment,
        bearer,
        split,
        allocated,
        ownerAmount,
        carriedOut,
        comment: data.surplusComment ?? null,
        by: userId,
      },
    ).catch((err) => {
      // Garantie par `uq_settlement_meter_month` : deux clics simultanés ne répartissent pas deux
      // fois le même écart.
      if (err.code === 'ER_DUP_ENTRY') throw new ApiError(409, 'Ce mois vient d’être clôturé sur ce compteur.');
      throw err;
    });
    const settlementId = result.insertId;

    // Les parts vont sur les factures DÉJÀ créées par les relevés : jamais une seconde facture pour
    // le même mois et le même fluide (le socle l'interdit, à raison).
    for (const row of computed.billable) {
      const share = shares.get(row.id) ?? 0;
      if (share > 0) {
        // Chaque facture touchée doit être dans un mois comptable ouvert : on augmente un montant
        // déjà passé en comptabilité.
        await assertPeriodOpenLocked(conn, tenantId, isoDate(row.billed_at));
        // Statut calculé ICI et pas en SQL : dans un même UPDATE, MySQL applique les affectations de
        // gauche à droite, donc `amount` vaudrait déjà la NOUVELLE valeur dans l'expression suivante
        // et la part serait comptée deux fois.
        const newAmount = Number(row.charge_amount) + share;
        await conn.query(
          `UPDATE utility_charges
           SET amount = :newAmount, loss_share_amount = loss_share_amount + :share, status = :status
           WHERE id = :id AND tenant_id = :tenantId`,
          {
            newAmount,
            share,
            status: chargeStatusFor(Number(row.charge_paid), newAmount),
            id: row.live_charge_id,
            tenantId,
          },
        );
      }
      await conn.query(
        `INSERT INTO utility_meter_settlement_shares
           (tenant_id, settlement_id, reading_id, unit_id, lease_id, charge_id, consumption_amount, share_amount)
         VALUES (:tenantId, :settlementId, :readingId, :unitId, :leaseId, :chargeId, :consumption, :share)`,
        {
          tenantId,
          settlementId,
          readingId: row.id,
          unitId: row.unit_id ?? null,
          leaseId: row.lease_id,
          chargeId: row.live_charge_id,
          consumption: Number(row.amount),
          share,
        },
      );
    }

    // La part du propriétaire quitte l'avance (4674) pour son compte (4671) : son reversement baisse
    // d'exactement ce montant. Voir la migration 157.
    if (ownerAmount > 0 && (await isModuleActive(conn, tenantId))) {
      const ownerId =
        (await resolveOwnerAtDate(tenantId, meter.property_id, today, conn))
        ?? (await conn.query('SELECT owner_id FROM properties WHERE id = :id', { id: meter.property_id }))[0][0]?.owner_id;
      if (ownerId) {
        await genererEcriture(conn, {
          tenantId,
          operationType: 'ecart_charges_proprietaire',
          entryDate: today,
          amount: ownerAmount,
          narrationVars: { libelle: `${utilityLabel(meter.utility_type)} ${month}` },
          sourceTable: 'utility_meter_settlements',
          sourceId: settlementId,
          createdBy: userId,
          context: { ownerId },
        });
      } else {
        logger.warn('Écart propriétaire sans propriétaire identifié : aucune écriture comptable', {
          tenantId, settlementId, propertyId: meter.property_id,
        });
      }
    }

    await conn.commit();
    return getSettlement(tenantId, scopeAgentId, meter.id, month);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// ────────────────────────────────────────────────────────────────────────
// Réouverture
// ────────────────────────────────────────────────────────────────────────

/**
 * Rouvre un mois clôturé : retire les parts des factures, supprime l'écriture de la part du
 * propriétaire, efface la clôture. Refusé si un locataire a déjà payé plus que ce que sa facture
 * vaudrait sans sa part — retirer la part créerait un trop-perçu fantôme.
 *
 * Refusé aussi quand un mois POSTÉRIEUR est clôturé : son report part de celui-ci, le défaire
 * rendrait la chaîne fausse. Même principe qu'un relevé qu'on ne supprime pas avant le plus récent.
 */
async function reopenSettlement(tenantId, userId, scopeAgentId, meterId, monthInput, reason) {
  const month = assertMonth(monthInput);
  const meter = await loadMeterForSettlement(pool, tenantId, meterId, scopeAgentId);
  const today = todayIso();
  await assertPeriodOpen(tenantId, today);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await assertPeriodOpenLocked(conn, tenantId, today);

    const row = await loadSettlement(conn, meter.id, month);
    if (!row) throw new ApiError(404, 'Ce mois n’est pas clôturé sur ce compteur.');

    const [[later]] = await conn.query(
      'SELECT period_month FROM utility_meter_settlements WHERE meter_id = :id AND period_month > :month ORDER BY period_month LIMIT 1',
      { id: meter.id, month },
    );
    if (later) {
      throw new ApiError(
        409,
        `Le mois ${later.period_month} est déjà clôturé et repart de celui-ci : rouvrez-le d’abord, en partant du plus récent.`,
      );
    }

    const [shares] = await conn.query(
      `SELECT s.id, s.share_amount, s.charge_id, ch.amount AS charge_amount, ch.loss_share_amount, ch.billed_at,
              COALESCE(pt.paid_total, 0) AS paid_total
       FROM utility_meter_settlement_shares s
       LEFT JOIN utility_charges ch ON ch.id = s.charge_id AND ch.deleted_at IS NULL
       LEFT JOIN (SELECT charge_id, SUM(amount) AS paid_total FROM utility_payments GROUP BY charge_id) pt
              ON pt.charge_id = ch.id
       WHERE s.settlement_id = :id`,
      { id: row.id },
    );

    for (const share of shares) {
      const amount = Number(share.share_amount);
      if (amount === 0 || !share.charge_id || share.charge_amount == null) continue;
      const after = Number(share.charge_amount) - amount;
      if (Number(share.paid_total) > after) {
        throw new ApiError(
          409,
          'Un locataire a déjà réglé plus que ce que sa facture vaudrait sans sa part de l’écart : '
            + 'rembourser ou corriger ce règlement avant de rouvrir le mois.',
        );
      }
      await assertPeriodOpenLocked(conn, tenantId, isoDate(share.billed_at));
      await conn.query(
        `UPDATE utility_charges
         SET amount = :newAmount, loss_share_amount = GREATEST(loss_share_amount - :share, 0), status = :status
         WHERE id = :id AND tenant_id = :tenantId`,
        {
          newAmount: after,
          share: amount,
          status: chargeStatusFor(Number(share.paid_total), after),
          id: share.charge_id,
          tenantId,
        },
      );
    }

    // L'écriture de la part du propriétaire est EXTOURNÉE, jamais effacée : une écriture validée ne
    // disparaît pas des livres, elle reçoit son miroir (voir gl/glReversalService.js).
    if (Number(row.owner_amount) > 0 && (await isModuleActive(conn, tenantId))) {
      const [entries] = await conn.query(
        `SELECT id FROM gl_entries
         WHERE tenant_id = :tenantId AND source_table = 'utility_meter_settlements' AND source_id = :id
           AND status = 'validee'`,
        { tenantId, id: row.id },
      );
      for (const entry of entries) {
        await extourneEcriture(conn, {
          tenantId,
          entryId: entry.id,
          entryDate: today,
          userId,
          reason: reason || `Réouverture de la clôture ${month}`,
        });
      }
    }

    await conn.query('DELETE FROM utility_meter_settlements WHERE id = :id AND tenant_id = :tenantId', { id: row.id, tenantId });
    await conn.commit();
    logger.info('Clôture de charges rouverte', { tenantId, meterId: meter.id, month, reason: reason ?? null, by: userId });
    return { reopened: true, sharesRemoved: shares.filter((s) => Number(s.share_amount) > 0).length };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// ────────────────────────────────────────────────────────────────────────
// Verrou pour les écritures de l'étape 2
// ────────────────────────────────────────────────────────────────────────

/**
 * Refuse de toucher un mois clôturé : son écart a déjà été réparti sur des factures de locataires,
 * changer les montants derrière rendrait cette répartition fausse sans que personne le voie.
 * `parentMeterId` : pour un décompteur, c'est la clôture de son compteur parent qui verrouille.
 */
async function assertMonthOpen(db, meter, month) {
  const lockingMeterId = meter.kind === 'decompteur' ? meter.parent_meter_id : meter.id;
  if (!lockingMeterId) return;
  const settlement = await loadSettlement(db, lockingMeterId, month);
  if (settlement) {
    throw new ApiError(
      409,
      `Le mois ${month} est clôturé sur ce compteur : son écart est déjà réparti. `
        + 'Rouvrez la clôture avant de corriger une facture ou un relevé.',
    );
  }
}

module.exports = {
  computeSettlement,
  previewSettlement,
  getSettlement,
  loadSettlement,
  validateSettlement,
  reopenSettlement,
  assertMonthOpen,
  monthBounds,
};
