'use strict';

/**
 * La tournée du mois, bien par bien (refonte du 2026-12-08) :
 *
 *   « Au niveau du menu locataire on peut ajouter les index chaque fin du mois, notre système
 *     calcule cela ; pour les biens avec décompteur on ajoute les index des compteurs initial et
 *     final, il calcule. »
 *
 * Tous les compteurs d'un bien sur un seul écran : le compteur partagé et ses décomptes A, B, C,
 * puis les compteurs personnels. L'index initial n'est jamais saisi — c'est l'index final du relevé
 * précédent, ou l'index de départ du compteur s'il n'a jamais été relevé. Saisir l'initial à la
 * main ouvrirait la porte au trou ou au recouvrement entre deux mois.
 *
 * Ce que ça produit : une charge dans `utility_charges` par décompte relevé dont l'unité est louée,
 * au tarif figé de cette unité. Le socle existant prend le relais pour le paiement, le reçu et la
 * comptabilité — rien n'est réécrit ici.
 *
 * Le compteur PARTAGÉ se relève aussi, mais ne facture personne : son index sert à voir la
 * consommation totale de l'immeuble. L'écart entre ce total et la somme des décomptes n'est ni
 * réparti ni facturé (décision du 2026-12-08) ; il reste au compte du propriétaire.
 *
 * Toute la tournée s'enregistre en une transaction. Une saisie à moitié écrite laisserait des
 * locataires facturés et d'autres non pour le même mois, sans que rien ne le signale.
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { loadProperty } = require('./properties');
const { unitOf } = require('../constants/utilityMeters');
const { assertPeriodOpen, assertPeriodOpenLocked } = require('./accountingPeriods');
const { assertNoDuplicatePeriod } = require('./utilityCharges');
const { assertMonthOpen } = require('./utilityMeterSettlement');
const { monthBounds, assertMonth } = require('../utils/periodMonth');
const { todayIso } = require('../utils/dates');
const logger = require('../utils/logger');

const METER_COLUMNS = `
  m.id, m.property_id, m.unit_id, m.utility_type, m.kind, m.parent_meter_id, m.unit_price,
  m.meter_number, m.decompte_label, m.start_index, m.status
`;

/** Tous les compteurs en service d'un bien, décomptes compris. */
async function loadMeters(db, tenantId, propertyId) {
  const [rows] = await db.query(
    `SELECT ${METER_COLUMNS}, u.code AS unit_code, u.designation AS unit_designation
       FROM utility_meters m
       LEFT JOIN property_units u ON u.id = m.unit_id
      WHERE m.tenant_id = :tenantId AND m.property_id = :propertyId AND m.status = 'actif'
      ORDER BY m.parent_meter_id IS NOT NULL, m.id, m.decompte_label`,
    { tenantId, propertyId },
  );
  return rows;
}

/**
 * Comment nommer un compteur dans un message d'erreur : le repère et l'unité d'abord, parce que
 * c'est ce que l'agent a sous les yeux sur l'écran et sur le mur. Le numéro de série ne lui dit
 * rien, et beaucoup de compteurs repris n'en ont pas.
 */
function meterLabel(meter) {
  const parts = [];
  if (meter.decompte_label) parts.push(`Décompte ${meter.decompte_label}`);
  if (meter.unit_code) parts.push(meter.unit_code);
  if (parts.length === 0) parts.push(meter.meter_number || 'Compteur partagé');
  return parts.join(' — ');
}

/** Index de départ du prochain relevé : la fin du précédent, sinon l'index posé à l'installation. */
async function lastReadingOf(db, meterId, startIndex) {
  const [[last]] = await db.query(
    `SELECT index_end, period_month FROM utility_meter_readings
      WHERE meter_id = :id ORDER BY period_month DESC, id DESC LIMIT 1`,
    { id: meterId },
  );
  return {
    indexStart: last ? Number(last.index_end) : Number(startIndex),
    lastMonth: last ? last.period_month : null,
  };
}

function publicLine(meter, { month, indexStart, lastMonth, existing, lease }) {
  return {
    meterId: meter.id,
    kind: meter.kind,
    isShared: meter.kind === 'compteur' && meter.unit_id == null,
    utilityType: meter.utility_type,
    unitOfMeasure: unitOf(meter.utility_type),
    meterNumber: meter.meter_number,
    decompteLabel: meter.decompte_label,
    parentMeterId: meter.parent_meter_id,
    unitId: meter.unit_id,
    unitCode: meter.unit_code ?? null,
    unitDesignation: meter.unit_designation ?? null,
    unitPrice: meter.unit_price == null ? null : Number(meter.unit_price),
    indexStart,
    lastMonth,
    // Un relevé postérieur existe déjà : on n'en insère pas un avant lui, la chaîne des index
    // compterait deux fois la même consommation. L'écran grise la saisie et dit pourquoi.
    blockedByLaterReading: existing == null && lastMonth != null && month <= lastMonth ? lastMonth : null,
    alreadyRead: existing ? { id: existing.id, indexEnd: Number(existing.index_end), amount: Number(existing.amount) } : null,
    leaseId: lease?.id ?? null,
    renterName: lease ? `${lease.first_name} ${lease.last_name}` : null,
  };
}

/** L'écran du mois pour un bien : ce qu'il y a à relever, et ce qui l'est déjà. */
async function getMonth(tenantId, scopeAgentId, propertyId, monthInput) {
  const month = assertMonth(monthInput);
  const conn = await pool.getConnection();
  try {
    const property = await loadProperty(conn, tenantId, propertyId, scopeAgentId);
    const meters = await loadMeters(conn, tenantId, propertyId);

    const [existingRows] = await conn.query(
      `SELECT id, meter_id, index_end, amount FROM utility_meter_readings
        WHERE tenant_id = :tenantId AND property_id = :propertyId AND period_month = :month`,
      { tenantId, propertyId, month },
    );
    const existingByMeter = new Map(existingRows.map((r) => [r.meter_id, r]));

    const unitIds = [...new Set(meters.map((m) => m.unit_id).filter((id) => id != null))];
    const leaseByUnit = new Map();
    if (unitIds.length > 0) {
      const [leases] = await conn.query(
        `SELECT l.id, l.unit_id, r.first_name, r.last_name FROM leases l
           JOIN renters r ON r.id = l.renter_id
          WHERE l.tenant_id = :tenantId AND l.status = 'active' AND l.unit_id IN (:unitIds)`,
        { tenantId, unitIds },
      );
      for (const l of leases) leaseByUnit.set(l.unit_id, l);
    }

    const lines = [];
    for (const meter of meters) {
      const { indexStart, lastMonth } = await lastReadingOf(conn, meter.id, meter.start_index);
      lines.push(publicLine(meter, {
        month,
        indexStart,
        lastMonth,
        existing: existingByMeter.get(meter.id) ?? null,
        lease: meter.unit_id == null ? null : leaseByUnit.get(meter.unit_id),
      }));
    }

    // Les décomptes se rangent sous leur compteur partagé, dans l'ordre des repères : c'est l'ordre
    // de la tournée sur le terrain.
    const shared = lines
      .filter((l) => l.isShared)
      .map((l) => ({
        ...l,
        decomptes: lines
          .filter((d) => d.parentMeterId === l.meterId)
          .sort((a, b) => String(a.decompteLabel ?? '').localeCompare(String(b.decompteLabel ?? ''))),
      }));
    const personal = lines.filter((l) => l.kind === 'compteur' && l.unitId != null);

    return {
      property: { id: property.id, code: property.code, address: property.address },
      month,
      shared,
      personal,
    };
  } finally {
    conn.release();
  }
}

/**
 * Enregistre la tournée. `entries` : [{ meterId, indexEnd }] — seuls les compteurs présents sont
 * relevés, les autres restent à faire.
 */
async function saveMonth(tenantId, userId, scopeAgentId, propertyId, monthInput, entries) {
  const month = assertMonth(monthInput);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ApiError(400, 'Saisissez au moins un index.');
  }
  const today = todayIso();
  const bounds = monthBounds(month);

  const conn = await pool.getConnection();
  try {
    await loadProperty(conn, tenantId, propertyId, scopeAgentId);
    // La facture générée est datée d'aujourd'hui, comme tout le socle : c'est CE mois comptable
    // qui doit être ouvert, pas celui du relevé.
    await assertPeriodOpen(tenantId, today);

    const meters = new Map((await loadMeters(conn, tenantId, propertyId)).map((m) => [m.id, m]));
    const prepared = [];

    for (const entry of entries) {
      const meter = meters.get(Number(entry.meterId));
      if (!meter) throw new ApiError(404, 'Compteur introuvable sur ce bien.');
      await assertMonthOpen(conn, meter, month);

      const { indexStart, lastMonth } = await lastReadingOf(conn, meter.id, meter.start_index);
      if (lastMonth != null && month <= lastMonth) {
        throw new ApiError(
          409,
          `${meterLabel(meter)} est déjà relevé pour ${lastMonth}. Un relevé ne s'insère `
            + 'jamais avant un relevé existant : corrigez en partant du plus récent.',
        );
      }
      const indexEnd = Number(entry.indexEnd);
      if (!Number.isFinite(indexEnd)) throw new ApiError(400, 'Index invalide.');
      if (indexEnd < indexStart) {
        throw new ApiError(
          400,
          `${meterLabel(meter)} : l'index relevé (${indexEnd}) est inférieur au dernier index connu `
            + `(${indexStart}). Erreur de saisie, ou compteur changé — `
            + 'dans ce second cas, passez par « Changer le compteur ».',
        );
      }

      // Un compteur partagé ne facture personne : son relevé sert à connaître la consommation
      // totale de l'immeuble. Ce sont ses décomptes qui portent les tarifs.
      const billable = meter.kind === 'decompteur' && Number(meter.unit_price) > 0;
      const unitPrice = billable ? Number(meter.unit_price) : 0;
      const consumption = indexEnd - indexStart;
      const amount = Math.round(consumption * unitPrice);

      let lease = null;
      if (billable && meter.unit_id != null) {
        [[lease]] = await conn.query(
          "SELECT id FROM leases WHERE tenant_id = :tenantId AND unit_id = :unitId AND status = 'active' LIMIT 1",
          { tenantId, unitId: meter.unit_id },
        );
      }
      prepared.push({ meter, indexStart, indexEnd, consumption, unitPrice, amount, lease: lease ?? null });
    }

    await conn.beginTransaction();
    await assertPeriodOpenLocked(conn, tenantId, today);

    const created = [];
    for (const p of prepared) {
      let chargeId = null;
      if (p.lease && p.amount > 0) {
        // Le refus doit nommer la ligne : dans une tournée de sept compteurs, « une facture existe
        // déjà sur ce bail » ne dit pas laquelle reprendre.
        try {
          await assertNoDuplicatePeriod(conn, tenantId, p.lease.id, p.meter.utility_type, bounds.start, null);
        } catch (err) {
          throw new ApiError(err.status ?? 409, `${meterLabel(p.meter)} — ${err.message}`);
        }
        const [charge] = await conn.query(
          `INSERT INTO utility_charges
             (tenant_id, lease_id, utility_type, period_start, period_end, reading_start, reading_end,
              unit_price, amount, billed_at, status, notes, recorded_by)
           VALUES (:tenantId, :leaseId, :utilityType, :periodStart, :periodEnd, :readingStart, :readingEnd,
                   :unitPrice, :amount, :billedAt, 'impayee', :notes, :by)`,
          {
            tenantId,
            leaseId: p.lease.id,
            utilityType: p.meter.utility_type,
            periodStart: bounds.start,
            periodEnd: bounds.end,
            readingStart: p.indexStart,
            readingEnd: p.indexEnd,
            unitPrice: p.unitPrice,
            amount: p.amount,
            billedAt: today,
            notes: p.meter.decompte_label ? `Décompte ${p.meter.decompte_label}` : null,
            by: userId,
          },
        );
        chargeId = charge.insertId;
      }

      try {
        await conn.query(
          `INSERT INTO utility_meter_readings
             (tenant_id, meter_id, property_id, unit_id, lease_id, period_month, reading_date,
              index_start, index_end, consumption, unit_price, amount, charge_id, recorded_by)
           VALUES (:tenantId, :meterId, :propertyId, :unitId, :leaseId, :month, :readingDate,
                   :indexStart, :indexEnd, :consumption, :unitPrice, :amount, :chargeId, :by)`,
          {
            tenantId,
            meterId: p.meter.id,
            propertyId,
            unitId: p.meter.unit_id ?? null,
            leaseId: p.lease?.id ?? null,
            month,
            readingDate: bounds.end,
            indexStart: p.indexStart,
            indexEnd: p.indexEnd,
            consumption: p.consumption,
            unitPrice: p.unitPrice,
            amount: p.amount,
            chargeId,
            by: userId,
          },
        );
      } catch (err) {
        // Garanti par la base (`uq_mr_meter_month`) : un double envoi ne crée pas deux relevés.
        if (err.code === 'ER_DUP_ENTRY') {
          throw new ApiError(409, `${meterLabel(p.meter)} est déjà relevé pour ${month}.`);
        }
        throw err;
      }
      created.push({ meterId: p.meter.id, consumption: p.consumption, amount: p.amount, chargeId });
    }

    await conn.commit();
    logger.info('Tournée du mois enregistrée', {
      tenantId, propertyId, month, meters: created.length,
      charges: created.filter((c) => c.chargeId).length, by: userId,
    });
    return getMonth(tenantId, scopeAgentId, propertyId, month);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { getMonth, saveMonth };
