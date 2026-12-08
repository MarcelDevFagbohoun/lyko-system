'use strict';

/**
 * Charges locatives, étape 4/5 : le suivi des compteurs ENREGISTRÉS
 * (spécification utilisateur du 2026-12-07).
 *
 * Un compteur enregistré est payé directement par le locataire à la régie : l'entreprise n'avance
 * rien et ne facture rien. Elle VÉRIFIE, une fois par mois, et c'est tout — mais cette vérification
 * est ce qui évite deux ennuis coûteux :
 *
 *   une facture impayée finit en coupure, qui abîme le logement et coûte des frais de rebranchement ;
 *   à la sortie, la caution SBEE/SONEB ne doit pas être rendue à quelqu'un qui laisse une ardoise.
 *
 * Trois états, pas un de plus : à jour, impayée (avec le montant), coupé. Un état qu'un agent ne
 * peut pas constater à l'œil en passant ne serait de toute façon jamais saisi honnêtement.
 *
 * Rien n'est jamais supprimé ici. Une vérification se CORRIGE (le locataire a payé le 30 ce qui était
 * impayé le 28), elle ne se double pas : c'est l'état de fin de mois qui fait foi, et c'est lui qu'on
 * relira des mois plus tard, le jour de la sortie.
 */

const path = require('path');
const fs = require('fs/promises');
const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { loadProperty } = require('./properties');
const { utilityLabel, checkStatusLabel } = require('../constants/utilityMeters');
const { assertUploadType, randomFileName, toProtectedFileUrl } = require('../utils/uploads');
const { isoDate, todayIso } = require('../utils/dates');
const { assertMonth } = require('../utils/periodMonth');

const UPLOADS_ROOT = path.join(__dirname, '../../uploads');

const CHECK_SELECT = `
  c.id, c.meter_id, c.property_id, c.unit_id, c.lease_id, c.period_month, c.status, c.amount_due,
  c.checked_on, c.photo_path, c.notes, c.created_at, c.updated_at,
  m.utility_type, m.meter_number, m.payment_mode,
  u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
  rt.first_name, rt.last_name,
  ru.first_name AS recorder_first_name, ru.last_name AS recorder_last_name
`;
const CHECK_JOINS = `
  FROM utility_meter_checks c
  JOIN utility_meters m ON m.id = c.meter_id
  LEFT JOIN property_units u ON u.id = c.unit_id
  LEFT JOIN leases l ON l.id = c.lease_id
  LEFT JOIN renters rt ON rt.id = l.renter_id
  LEFT JOIN users ru ON ru.id = c.recorded_by
`;

function checkToPublic(row) {
  return {
    id: row.id,
    meterId: row.meter_id,
    propertyId: row.property_id,
    unitId: row.unit_id ?? null,
    unitCode: row.unit_code ?? null,
    unitDesignation: row.unit_designation_custom || row.unit_designation || null,
    leaseId: row.lease_id ?? null,
    renterName: row.first_name ? `${row.first_name} ${row.last_name}` : null,
    utilityType: row.utility_type,
    utilityLabel: utilityLabel(row.utility_type),
    meterNumber: row.meter_number ?? null,
    paymentMode: row.payment_mode ?? null,
    periodMonth: row.period_month,
    status: row.status,
    statusLabel: checkStatusLabel(row.status),
    amountDue: row.amount_due == null ? null : Number(row.amount_due),
    checkedOn: isoDate(row.checked_on),
    photoUrl: row.photo_path ? toProtectedFileUrl(row.photo_path) : null,
    notes: row.notes ?? null,
    recordedBy: row.recorder_first_name ? `${row.recorder_first_name} ${row.recorder_last_name}` : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Charge un compteur ENREGISTRÉ dans la portée de l'agent (404 jamais 403, comme partout). */
async function loadRegisteredMeter(db, tenantId, meterId, scopeAgentId) {
  const [[meter]] = await db.query(
    'SELECT * FROM utility_meters WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
    { id: meterId, tenantId },
  );
  if (!meter) throw new ApiError(404, 'Compteur introuvable');
  await loadProperty(db, tenantId, meter.property_id, scopeAgentId);
  if (meter.kind === 'decompteur') {
    throw new ApiError(400, 'Un décompteur se relève, il ne se vérifie pas : sa facture est faite par l’entreprise.');
  }
  if (meter.billing_owner !== 'locataire') {
    throw new ApiError(
      400,
      'Ce compteur est payé par l’entreprise : son suivi passe par la facture de la régie et les relevés, pas par une vérification.',
    );
  }
  if (meter.status !== 'actif') throw new ApiError(409, "Ce compteur n'est plus en service.");
  return meter;
}

// ────────────────────────────────────────────────────────────────────────
// Lecture
// ────────────────────────────────────────────────────────────────────────

/**
 * Les compteurs enregistrés d'un bien pour un mois : l'état constaté s'il l'a été, et le locataire
 * concerné. Ceux qui n'ont pas encore été vérifiés sortent avec `check: null` — c'est précisément la
 * liste de ce qu'il reste à faire.
 */
async function getPropertyChecks(tenantId, scopeAgentId, propertyId, monthInput) {
  const month = assertMonth(monthInput);
  await loadProperty(pool, tenantId, propertyId, scopeAgentId);

  const [meters] = await pool.query(
    `SELECT m.id, m.unit_id, m.utility_type, m.payment_mode, m.meter_number, m.status,
            u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            al.id AS active_lease_id, rt.first_name, rt.last_name
     FROM utility_meters m
     LEFT JOIN property_units u ON u.id = m.unit_id
     LEFT JOIN leases al ON al.unit_id = m.unit_id AND al.tenant_id = m.tenant_id AND al.status = 'active'
     LEFT JOIN renters rt ON rt.id = al.renter_id
     WHERE m.tenant_id = :tenantId AND m.property_id = :propertyId AND m.status = 'actif'
       AND m.kind = 'compteur' AND m.billing_owner = 'locataire'
     ORDER BY m.utility_type, u.code, m.id`,
    { tenantId, propertyId },
  );

  const [checkRows] = await pool.query(
    `SELECT ${CHECK_SELECT} ${CHECK_JOINS}
     WHERE c.tenant_id = :tenantId AND c.property_id = :propertyId AND c.period_month = :month`,
    { tenantId, propertyId, month },
  );
  const checks = checkRows.map(checkToPublic);

  // Le dernier état connu, même d'un mois antérieur : un compteur coupé en octobre et pas revérifié
  // depuis doit sauter aux yeux, pas se cacher derrière un « pas encore vérifié ».
  const [lastRows] = await pool.query(
    `SELECT c.meter_id, c.status, c.amount_due, c.period_month FROM utility_meter_checks c
     JOIN (SELECT meter_id, MAX(period_month) AS m FROM utility_meter_checks
           WHERE tenant_id = :tenantId AND property_id = :propertyId AND period_month < :month
           GROUP BY meter_id) last ON last.meter_id = c.meter_id AND last.m = c.period_month
     WHERE c.tenant_id = :tenantId`,
    { tenantId, propertyId, month },
  );

  return {
    month,
    propertyId,
    meters: meters.map((m) => {
      const last = lastRows.find((r) => r.meter_id === m.id) ?? null;
      return {
        id: m.id,
        unitId: m.unit_id ?? null,
        unitCode: m.unit_code ?? null,
        unitDesignation: m.unit_designation_custom || m.unit_designation || null,
        utilityType: m.utility_type,
        utilityLabel: utilityLabel(m.utility_type),
        paymentMode: m.payment_mode ?? null,
        meterNumber: m.meter_number ?? null,
        leaseId: m.active_lease_id ?? null,
        renterName: m.first_name ? `${m.first_name} ${m.last_name}` : null,
        check: checks.find((c) => c.meterId === m.id) ?? null,
        lastKnown: last
          ? {
              periodMonth: last.period_month,
              status: last.status,
              statusLabel: checkStatusLabel(last.status),
              amountDue: last.amount_due == null ? null : Number(last.amount_due),
            }
          : null,
      };
    }),
  };
}

/** L'historique d'un compteur, du plus récent au plus ancien. */
async function getMeterChecks(tenantId, scopeAgentId, meterId, { limit = 24 } = {}) {
  const rowLimit = Math.min(Math.max(Number.isInteger(limit) ? limit : 24, 1), 120);
  const [[meter]] = await pool.query(
    'SELECT property_id FROM utility_meters WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
    { id: meterId, tenantId },
  );
  if (!meter) throw new ApiError(404, 'Compteur introuvable');
  await loadProperty(pool, tenantId, meter.property_id, scopeAgentId);
  const [rows] = await pool.query(
    `SELECT ${CHECK_SELECT} ${CHECK_JOINS}
     WHERE c.meter_id = :id ORDER BY c.period_month DESC LIMIT ${rowLimit}`,
    { id: meterId },
  );
  return rows.map(checkToPublic);
}

/**
 * L'historique d'un BAIL — ce qu'on regarde le jour de la sortie, avant de rendre la caution
 * SBEE/SONEB. Renvoie aussi le résumé qui compte : le dernier état connu et le montant impayé le
 * plus récent, pour qu'on ne rende pas une caution à quelqu'un qui laisse une ardoise.
 */
async function getLeaseChecks(tenantId, scopeAgentId, leaseId) {
  const [[lease]] = await pool.query(
    `SELECT l.id, l.unit_id, p.id AS property_id FROM leases l
     JOIN property_units u ON u.id = l.unit_id
     JOIN properties p ON p.id = u.property_id
     WHERE l.id = :id AND l.tenant_id = :tenantId LIMIT 1`,
    { id: leaseId, tenantId },
  );
  if (!lease) throw new ApiError(404, 'Bail introuvable');
  await loadProperty(pool, tenantId, lease.property_id, scopeAgentId);

  const [rows] = await pool.query(
    `SELECT ${CHECK_SELECT} ${CHECK_JOINS} WHERE c.lease_id = :id ORDER BY c.period_month DESC`,
    { id: leaseId },
  );
  const checks = rows.map(checkToPublic);

  // Un résumé par compteur, parce qu'un bail peut avoir l'électricité à jour et l'eau coupée.
  const byMeter = new Map();
  for (const check of checks) {
    // `checks` est trié du plus récent au plus ancien : le premier vu est le dernier connu.
    if (!byMeter.has(check.meterId)) {
      byMeter.set(check.meterId, {
        meterId: check.meterId,
        utilityType: check.utilityType,
        utilityLabel: check.utilityLabel,
        meterNumber: check.meterNumber,
        lastStatus: check.status,
        lastStatusLabel: check.statusLabel,
        lastMonth: check.periodMonth,
        lastAmountDue: check.amountDue,
        monthsImpaye: 0,
        monthsCoupe: 0,
      });
    }
    const summary = byMeter.get(check.meterId);
    if (check.status === 'impaye') summary.monthsImpaye += 1;
    if (check.status === 'coupe') summary.monthsCoupe += 1;
  }
  const summaries = [...byMeter.values()];

  return {
    leaseId,
    checks,
    summaries,
    // Ce qui doit arrêter la main de celui qui s'apprête à rendre la caution.
    needsAttention: summaries.some((s) => s.lastStatus !== 'a_jour'),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Écriture
// ────────────────────────────────────────────────────────────────────────

/**
 * Enregistre — ou corrige — la vérification du mois. Le même mois saisi deux fois CORRIGE la
 * première saisie : une situation constatée le 28 peut changer le 30, et c'est l'état de fin de mois
 * qui fait foi.
 */
async function recordCheck(tenantId, userId, scopeAgentId, meterId, data, file) {
  const month = assertMonth(data.periodMonth);
  let writtenPath = null;
  const conn = await pool.getConnection();
  try {
    const meter = await loadRegisteredMeter(conn, tenantId, meterId, scopeAgentId);

    // Le montant n'a de sens que sur une facture impayée. Sur « à jour » il serait contradictoire,
    // sur « coupé » il est inconnu tant que la régie n'a pas chiffré le rebranchement.
    if (data.status === 'impaye' && !(Number(data.amountDue) > 0)) {
      throw new ApiError(400, 'Indiquez le montant de la facture impayée : c’est ce chiffre qu’on retrouvera à la sortie du locataire.');
    }
    const amountDue = data.status === 'impaye' ? Number(data.amountDue) : null;
    const checkedOn = data.checkedOn ?? todayIso();

    // Le bail actif de l'unité, figé au moment de la vérification : c'est lui qui portera cette
    // trace dans son historique de sortie, même s'il se termine le mois suivant.
    const [[lease]] = await conn.query(
      "SELECT id FROM leases WHERE tenant_id = :tenantId AND unit_id = :unitId AND status = 'active' LIMIT 1",
      { tenantId, unitId: meter.unit_id },
    );

    await conn.beginTransaction();
    const [[existing]] = await conn.query(
      'SELECT id, photo_path FROM utility_meter_checks WHERE meter_id = :id AND period_month = :month LIMIT 1 FOR UPDATE',
      { id: meterId, month },
    );

    let checkId;
    if (existing) {
      checkId = existing.id;
      await conn.query(
        `UPDATE utility_meter_checks
         SET status = :status, amount_due = :amountDue, checked_on = :checkedOn, notes = :notes,
             lease_id = :leaseId, recorded_by = :by
         WHERE id = :id AND tenant_id = :tenantId`,
        {
          status: data.status, amountDue, checkedOn, notes: data.notes ?? null,
          leaseId: lease?.id ?? null, by: userId, id: checkId, tenantId,
        },
      );
    } else {
      const [result] = await conn.query(
        `INSERT INTO utility_meter_checks
           (tenant_id, meter_id, property_id, unit_id, lease_id, period_month, status, amount_due,
            checked_on, notes, recorded_by)
         VALUES (:tenantId, :meterId, :propertyId, :unitId, :leaseId, :month, :status, :amountDue,
                 :checkedOn, :notes, :by)`,
        {
          tenantId, meterId, propertyId: meter.property_id, unitId: meter.unit_id ?? null,
          leaseId: lease?.id ?? null, month, status: data.status, amountDue, checkedOn,
          notes: data.notes ?? null, by: userId,
        },
      ).catch((err) => {
        // Garantie par `uq_check_meter_month` : deux envois simultanés ne créent pas deux états
        // contradictoires pour le même mois.
        if (err.code === 'ER_DUP_ENTRY') throw new ApiError(409, 'Ce compteur vient d’être vérifié pour ce mois.');
        throw err;
      });
      checkId = result.insertId;
    }

    if (file) {
      const ext = assertUploadType(file, { pdf: true, label: 'Justificatif' });
      const dir = path.join(UPLOADS_ROOT, `tenants/${tenantId}/utility-meters/${meter.property_id}`);
      await fs.mkdir(dir, { recursive: true });
      const rel = `tenants/${tenantId}/utility-meters/${meter.property_id}/${randomFileName(`check-${checkId}`, ext)}`;
      await fs.writeFile(path.join(UPLOADS_ROOT, rel), file.buffer);
      writtenPath = rel;
      await conn.query('UPDATE utility_meter_checks SET photo_path = :path WHERE id = :id', { path: rel, id: checkId });
    }

    await conn.commit();
    // L'ancienne photo n'est effacée qu'une fois la nouvelle en base : si l'écriture échoue, on
    // préfère un fichier orphelin à un justificatif perdu.
    if (writtenPath && existing?.photo_path && existing.photo_path !== writtenPath) {
      await fs.unlink(path.join(UPLOADS_ROOT, existing.photo_path)).catch(() => {});
    }
    writtenPath = null;

    const [rows] = await pool.query(`SELECT ${CHECK_SELECT} ${CHECK_JOINS} WHERE c.id = :id`, { id: checkId });
    return checkToPublic(rows[0]);
  } catch (err) {
    await conn.rollback().catch(() => {});
    // Le fichier est écrit hors transaction SQL : jamais annulé par le rollback.
    if (writtenPath) await fs.unlink(path.join(UPLOADS_ROOT, writtenPath)).catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Supprime une vérification saisie par erreur (mauvais compteur, mauvais mois). Rare, et
 * volontairement sans condition : une vérification n'engage aucun argent, contrairement à un relevé
 * ou à une clôture — se tromper de ligne ne doit pas devenir un problème administratif.
 */
async function deleteCheck(tenantId, scopeAgentId, checkId) {
  const [[existing]] = await pool.query(
    'SELECT * FROM utility_meter_checks WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
    { id: checkId, tenantId },
  );
  if (!existing) throw new ApiError(404, 'Vérification introuvable');
  await loadProperty(pool, tenantId, existing.property_id, scopeAgentId);
  await pool.query('DELETE FROM utility_meter_checks WHERE id = :id AND tenant_id = :tenantId', { id: checkId, tenantId });
  if (existing.photo_path) await fs.unlink(path.join(UPLOADS_ROOT, existing.photo_path)).catch(() => {});
}

// ────────────────────────────────────────────────────────────────────────
// Vue d'ensemble du parc
// ────────────────────────────────────────────────────────────────────────

/**
 * Les compteurs enregistrés en souffrance, tous biens confondus : ceux dont le DERNIER état connu
 * n'est pas « à jour ». C'est la liste qu'on veut voir avant qu'une coupure ne devienne un problème.
 */
async function getTroubledMeters(tenantId, scopeAgentId) {
  const scopeFilter = scopeAgentId != null ? 'AND p.agent_id = :scopeAgentId' : '';
  const [rows] = await pool.query(
    `SELECT c.meter_id, c.period_month, c.status, c.amount_due, c.checked_on,
            m.utility_type, m.meter_number,
            p.id AS property_id, p.code AS property_code,
            u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            rt.first_name, rt.last_name
     FROM utility_meter_checks c
     JOIN (SELECT meter_id, MAX(period_month) AS m FROM utility_meter_checks
           WHERE tenant_id = :tenantId GROUP BY meter_id) last
       ON last.meter_id = c.meter_id AND last.m = c.period_month
     JOIN utility_meters m ON m.id = c.meter_id AND m.status = 'actif'
     JOIN properties p ON p.id = c.property_id
     LEFT JOIN property_units u ON u.id = c.unit_id
     LEFT JOIN leases l ON l.id = c.lease_id
     LEFT JOIN renters rt ON rt.id = l.renter_id
     WHERE c.tenant_id = :tenantId AND c.status <> 'a_jour' ${scopeFilter}
     ORDER BY FIELD(c.status, 'coupe', 'impaye'), c.period_month DESC`,
    { tenantId, scopeAgentId },
  );
  return rows.map((r) => ({
    meterId: r.meter_id,
    propertyId: r.property_id,
    propertyCode: r.property_code,
    unitCode: r.unit_code ?? null,
    unitDesignation: r.unit_designation_custom || r.unit_designation || null,
    renterName: r.first_name ? `${r.first_name} ${r.last_name}` : null,
    utilityType: r.utility_type,
    utilityLabel: utilityLabel(r.utility_type),
    meterNumber: r.meter_number ?? null,
    periodMonth: r.period_month,
    status: r.status,
    statusLabel: checkStatusLabel(r.status),
    amountDue: r.amount_due == null ? null : Number(r.amount_due),
    checkedOn: isoDate(r.checked_on),
  }));
}

/** Combien de compteurs enregistrés restent à vérifier ce mois-ci (pour les rappels et « À faire »). */
async function countPendingChecks(tenantId, month, scopeAgentId = null) {
  const scopeFilter = scopeAgentId != null ? 'AND p.agent_id = :scopeAgentId' : '';
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS n FROM utility_meters m
     JOIN properties p ON p.id = m.property_id
     WHERE m.tenant_id = :tenantId AND m.status = 'actif'
       AND m.kind = 'compteur' AND m.billing_owner = 'locataire' ${scopeFilter}
       AND NOT EXISTS (SELECT 1 FROM utility_meter_checks c
                       WHERE c.meter_id = m.id AND c.period_month = :month)`,
    { tenantId, month, scopeAgentId },
  );
  return Number(row?.n ?? 0);
}

module.exports = {
  getPropertyChecks,
  getMeterChecks,
  getLeaseChecks,
  recordCheck,
  deleteCheck,
  getTroubledMeters,
  countPendingChecks,
};
