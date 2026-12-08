'use strict';

/**
 * Le tableau des charges locatives (refonte du 2026-12-08) :
 *
 *   « Au niveau du menu charge locative, on aura un tableau regroupant tous les biens et les
 *     configurations, tarif par unité, numéro compteur, on note décompte A, B, C par exemple. […]
 *     Le résultat est affiché directement au niveau du tableau des charges locatives avec tous les
 *     détails. »
 *
 * Une ligne par compteur facturable — décompte d'un compteur partagé, ou compteur personnel d'une
 * unité —, groupée par bien. Chaque ligne porte à la fois la CONFIGURATION (unité, repère, numéro,
 * tarif, locataire) et le RÉSULTAT du mois (index, consommation, montant, encaissé, reste dû).
 * Configuration et résultat côte à côte : c'est en les comparant qu'on voit qu'un tarif est faux ou
 * qu'un compteur n'a pas été relevé.
 *
 * Les compteurs partagés apparaissent à part, en tête de leur bien : ils ne facturent personne,
 * leur relevé donne la consommation totale de l'immeuble.
 */

const { pool } = require('../config/db');
const { unitOf } = require('../constants/utilityMeters');
const { assertMonth } = require('../utils/periodMonth');

/**
 * Une seule requête, et les sommes d'argent en sous-requêtes corrélées. Joindre les paiements
 * directement multiplierait les lignes dès qu'une charge a deux règlements, et gonflerait les
 * montants sans que rien ne le signale.
 */
const BOARD_SQL = `
  SELECT
    m.id              AS meter_id,
    m.property_id,
    p.code            AS property_code,
    p.address         AS property_address,
    m.unit_id,
    u.code            AS unit_code,
    u.designation     AS unit_designation,
    m.kind,
    m.utility_type,
    m.meter_number,
    m.decompte_label,
    m.unit_price,
    m.parent_meter_id,
    pm.meter_number   AS parent_meter_number,
    re.first_name     AS renter_first_name,
    re.last_name      AS renter_last_name,
    r.id              AS reading_id,
    r.index_start,
    r.index_end,
    r.consumption,
    r.charge_id,
    c.amount          AS charge_amount,
    c.status          AS charge_status,
    (SELECT COALESCE(SUM(up.amount), 0) FROM utility_payments up WHERE up.charge_id = c.id) AS paid
  FROM utility_meters m
  JOIN properties p ON p.id = m.property_id
  LEFT JOIN property_units u ON u.id = m.unit_id
  LEFT JOIN utility_meters pm ON pm.id = m.parent_meter_id
  LEFT JOIN leases l ON l.unit_id = m.unit_id AND l.tenant_id = m.tenant_id AND l.status = 'active'
  LEFT JOIN renters re ON re.id = l.renter_id
  LEFT JOIN utility_meter_readings r ON r.meter_id = m.id AND r.period_month = :month
  LEFT JOIN utility_charges c ON c.id = r.charge_id AND c.deleted_at IS NULL
  WHERE m.tenant_id = :tenantId AND m.status = 'actif'
`;

function rowToLine(row) {
  const chargeAmount = row.charge_amount == null ? null : Number(row.charge_amount);
  const paid = row.charge_id == null ? null : Number(row.paid ?? 0);
  return {
    meterId: row.meter_id,
    kind: row.kind,
    isShared: row.kind === 'compteur' && row.unit_id == null,
    utilityType: row.utility_type,
    unitOfMeasure: unitOf(row.utility_type),
    unitId: row.unit_id,
    unitCode: row.unit_code ?? null,
    unitDesignation: row.unit_designation ?? null,
    decompteLabel: row.decompte_label ?? null,
    meterNumber: row.meter_number ?? null,
    parentMeterId: row.parent_meter_id,
    parentMeterNumber: row.parent_meter_number ?? null,
    unitPrice: row.unit_price == null ? null : Number(row.unit_price),
    renterName: row.renter_first_name ? `${row.renter_first_name} ${row.renter_last_name}` : null,
    // Résultat du mois. `null` partout = compteur pas encore relevé.
    indexStart: row.index_start == null ? null : Number(row.index_start),
    indexEnd: row.index_end == null ? null : Number(row.index_end),
    consumption: row.consumption == null ? null : Number(row.consumption),
    chargeId: row.charge_id,
    amount: chargeAmount,
    paid,
    // Ce qui reste à encaisser sur cette ligne : c'est le chiffre que le gestionnaire cherche.
    remaining: chargeAmount == null ? null : Math.max(0, chargeAmount - (paid ?? 0)),
    chargeStatus: row.charge_status ?? null,
  };
}

/**
 * Tous les biens, leur configuration et le résultat du mois. `propertyId` restreint à un seul bien.
 */
async function getBoard(tenantId, scopeAgentId, monthInput, { propertyId = null } = {}) {
  const month = assertMonth(monthInput);
  const params = { tenantId, month };
  let sql = BOARD_SQL;
  if (scopeAgentId != null) {
    sql += ' AND p.agent_id = :scopeAgentId';
    params.scopeAgentId = scopeAgentId;
  }
  if (propertyId != null) {
    sql += ' AND p.id = :propertyId';
    params.propertyId = propertyId;
  }
  sql += ' ORDER BY p.code, m.unit_id IS NULL DESC, u.code, m.decompte_label, m.id';

  const [rows] = await pool.query(sql, params);
  const lines = rows.map(rowToLine);

  const byProperty = new Map();
  for (const row of rows) {
    if (!byProperty.has(row.property_id)) {
      byProperty.set(row.property_id, {
        propertyId: row.property_id,
        code: row.property_code,
        address: row.property_address,
        shared: [],
        billable: [],
        totals: { amount: 0, paid: 0, remaining: 0, read: 0, toRead: 0 },
      });
    }
  }
  // `lines[i]` et `rows[i]` vont par paire : c'est la ligne SQL qui porte le bien, pas la ligne
  // publique, et on range chaque compteur dans son bien sans refaire de recherche.
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const group = byProperty.get(rows[i].property_id);
    if (line.isShared) {
      group.shared.push(line);
    } else {
      group.billable.push(line);
      if (line.amount != null) {
        group.totals.amount += line.amount;
        group.totals.paid += line.paid ?? 0;
        group.totals.remaining += line.remaining ?? 0;
      }
      if (line.consumption != null) group.totals.read += 1;
      else group.totals.toRead += 1;
    }
  }

  const properties = [...byProperty.values()];
  const totals = properties.reduce(
    (acc, p) => ({
      amount: acc.amount + p.totals.amount,
      paid: acc.paid + p.totals.paid,
      remaining: acc.remaining + p.totals.remaining,
      read: acc.read + p.totals.read,
      toRead: acc.toRead + p.totals.toRead,
    }),
    { amount: 0, paid: 0, remaining: 0, read: 0, toRead: 0 },
  );

  return { month, properties, totals };
}

module.exports = { getBoard };
