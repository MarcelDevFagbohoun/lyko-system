'use strict';

/**
 * Charges locatives, étape 2/5 : le cycle mensuel des compteurs GÉRÉS
 * (spécification utilisateur du 2026-12-07).
 *
 * Chaque mois, sur un compteur géré, l'entreprise fait deux choses :
 *
 *   1. elle AVANCE l'argent — facture de la régie (compteur postpayé) ou recharge (compteur à
 *      carte) ; la régler crée une dépense du bien dans le journal des dépenses, avec son écriture
 *      comptable (compte 4674, avance récupérable — voir migration 156) ;
 *   2. elle RELÈVE les décompteurs rattachés — chaque relevé dit ce que doit le locataire et crée la
 *      facture correspondante dans `utility_charges`, le socle existant, qui garde la main sur la
 *      comptabilité, le portail locataire, les relances et l'export.
 *
 * Ce service ne décide RIEN sur l'écart entre la facture du compteur et le total des décompteurs : il
 * le calcule et l'expose (`variance`), l'étape 3 s'occupera de le répartir.
 */

const path = require('path');
const fs = require('fs/promises');
const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { loadProperty } = require('./properties');
const { unitOf, utilityLabel } = require('../constants/utilityMeters');
const { assertPeriodOpen, assertPeriodOpenLocked } = require('./accountingPeriods');
const { assertNoDuplicatePeriod } = require('./utilityCharges');
const { createExpense } = require('./expenses');
const { assertUploadType, randomFileName, toProtectedFileUrl } = require('../utils/uploads');
const { isoDate, todayIso } = require('../utils/dates');
const { monthBounds, assertMonth } = require('../utils/periodMonth');
// Étape 3 : un mois clôturé ne se modifie plus — son écart est déjà réparti sur des factures.
const { assertMonthOpen } = require('./utilityMeterSettlement');
const logger = require('../utils/logger');

const UPLOADS_ROOT = path.join(__dirname, '../../uploads');


/** Le mois d'une date AAAA-MM-JJ (ou d'un objet Date relu en base). */
const monthOf = (date) => isoDate(date).slice(0, 7);

// ────────────────────────────────────────────────────────────────────────
// Lecture
// ────────────────────────────────────────────────────────────────────────

const INVOICE_SELECT = `
  i.id, i.meter_id, i.property_id, i.doc_type, i.period_month, i.period_start, i.period_end,
  i.index_start, i.index_end, i.billed_consumption, i.amount, i.invoice_number, i.document_path,
  i.status, i.due_date, i.paid_at, i.payment_method, i.expense_id, i.notes, i.created_at,
  m.utility_type, m.meter_number, m.payment_mode,
  ru.first_name AS recorder_first_name, ru.last_name AS recorder_last_name
`;
const INVOICE_JOINS = `
  FROM utility_meter_invoices i
  JOIN utility_meters m ON m.id = i.meter_id
  LEFT JOIN users ru ON ru.id = i.recorded_by
`;

function invoiceToPublic(row) {
  return {
    id: row.id,
    meterId: row.meter_id,
    propertyId: row.property_id,
    docType: row.doc_type,
    utilityType: row.utility_type,
    meterNumber: row.meter_number ?? null,
    paymentMode: row.payment_mode ?? null,
    periodMonth: row.period_month,
    periodStart: row.period_start ? isoDate(row.period_start) : null,
    periodEnd: row.period_end ? isoDate(row.period_end) : null,
    indexStart: row.index_start == null ? null : Number(row.index_start),
    indexEnd: row.index_end == null ? null : Number(row.index_end),
    billedConsumption: row.billed_consumption == null ? null : Number(row.billed_consumption),
    amount: Number(row.amount),
    invoiceNumber: row.invoice_number ?? null,
    documentUrl: row.document_path ? toProtectedFileUrl(row.document_path) : null,
    status: row.status,
    dueDate: row.due_date ? isoDate(row.due_date) : null,
    paidAt: row.paid_at ? isoDate(row.paid_at) : null,
    paymentMethod: row.payment_method ?? null,
    expenseId: row.expense_id ?? null,
    notes: row.notes ?? null,
    recordedBy: row.recorder_first_name ? `${row.recorder_first_name} ${row.recorder_last_name}` : null,
    createdAt: row.created_at,
  };
}

const READING_SELECT = `
  r.id, r.meter_id, r.property_id, r.unit_id, r.lease_id, r.period_month, r.reading_date,
  r.index_start, r.index_end, r.consumption, r.unit_price, r.amount, r.photo_path, r.charge_id,
  r.notes, r.created_at,
  m.utility_type, m.meter_number, m.parent_meter_id,
  u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
  ch.status AS charge_status, ch.amount AS charge_amount,
  rt.first_name AS renter_first_name, rt.last_name AS renter_last_name,
  ru.first_name AS recorder_first_name, ru.last_name AS recorder_last_name
`;
const READING_JOINS = `
  FROM utility_meter_readings r
  JOIN utility_meters m ON m.id = r.meter_id
  LEFT JOIN property_units u ON u.id = r.unit_id
  LEFT JOIN utility_charges ch ON ch.id = r.charge_id AND ch.deleted_at IS NULL
  LEFT JOIN leases l ON l.id = r.lease_id
  LEFT JOIN renters rt ON rt.id = l.renter_id
  LEFT JOIN users ru ON ru.id = r.recorded_by
`;

function readingToPublic(row) {
  return {
    id: row.id,
    meterId: row.meter_id,
    propertyId: row.property_id,
    unitId: row.unit_id ?? null,
    unitCode: row.unit_code ?? null,
    unitDesignation: row.unit_designation_custom || row.unit_designation || null,
    leaseId: row.lease_id ?? null,
    renterName: row.renter_first_name ? `${row.renter_first_name} ${row.renter_last_name}` : null,
    utilityType: row.utility_type,
    unitOfMeasure: unitOf(row.utility_type),
    meterNumber: row.meter_number ?? null,
    parentMeterId: row.parent_meter_id ?? null,
    periodMonth: row.period_month,
    readingDate: isoDate(row.reading_date),
    indexStart: Number(row.index_start),
    indexEnd: Number(row.index_end),
    consumption: Number(row.consumption),
    unitPrice: Number(row.unit_price),
    amount: Number(row.amount),
    photoUrl: row.photo_path ? toProtectedFileUrl(row.photo_path) : null,
    chargeId: row.charge_id ?? null,
    chargeStatus: row.charge_status ?? null,
    notes: row.notes ?? null,
    recordedBy: row.recorder_first_name ? `${row.recorder_first_name} ${row.recorder_last_name}` : null,
    createdAt: row.created_at,
  };
}

/**
 * Le mois d'un bien, compteur géré par compteur géré : ce qui a été avancé, ce qui a été relevé, et
 * ce qu'il reste à faire. C'est la donnée que l'écran du mois affiche telle quelle.
 *
 * Les compteurs ENREGISTRÉS (payés par le locataire) ne sont pas ici : ils n'ont ni facture à payer
 * ni relevé à faire, seulement la vérification mensuelle de l'étape 4.
 */
async function getPropertyMonth(tenantId, scopeAgentId, propertyId, monthInput) {
  const month = assertMonth(monthInput);
  await loadProperty(pool, tenantId, propertyId, scopeAgentId);

  const [meters] = await pool.query(
    `SELECT m.id, m.unit_id, m.utility_type, m.kind, m.payment_mode, m.billing_owner, m.parent_meter_id,
            m.unit_price, m.meter_number, m.start_index, m.start_index_date, m.status,
            m.default_variance_bearer, m.default_variance_split,
            (SELECT MAX(r.period_month) FROM utility_meter_readings r WHERE r.meter_id = m.id) AS last_reading_month,
            u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            al.id AS active_lease_id, rt.first_name AS renter_first_name, rt.last_name AS renter_last_name
     FROM utility_meters m
     LEFT JOIN property_units u ON u.id = m.unit_id
     LEFT JOIN leases al ON al.unit_id = m.unit_id AND al.tenant_id = m.tenant_id AND al.status = 'active'
     LEFT JOIN renters rt ON rt.id = al.renter_id
     WHERE m.tenant_id = :tenantId AND m.property_id = :propertyId AND m.status = 'actif'
       AND (m.kind = 'decompteur' OR m.billing_owner = 'entreprise')
     ORDER BY m.utility_type, m.kind, m.id`,
    { tenantId, propertyId },
  );

  const [invoiceRows] = await pool.query(
    `SELECT ${INVOICE_SELECT} ${INVOICE_JOINS}
     WHERE i.tenant_id = :tenantId AND i.property_id = :propertyId AND i.period_month = :month
     ORDER BY i.doc_type, i.id`,
    { tenantId, propertyId, month },
  );
  const [readingRows] = await pool.query(
    `SELECT ${READING_SELECT} ${READING_JOINS}
     WHERE r.tenant_id = :tenantId AND r.property_id = :propertyId AND r.period_month = :month
     ORDER BY r.id`,
    { tenantId, propertyId, month },
  );
  const invoices = invoiceRows.map(invoiceToPublic);
  const readings = readingRows.map(readingToPublic);

  // Clôtures (étape 3) : celle du mois affiché, et le report venu de la dernière clôture antérieure,
  // qui change le calcul de l'écart avant même qu'on clôture.
  const [settlementRows] = await pool.query(
    `SELECT s.*, us.first_name, us.last_name FROM utility_meter_settlements s
     LEFT JOIN users us ON us.id = s.validated_by
     WHERE s.tenant_id = :tenantId AND s.property_id = :propertyId AND s.period_month = :month`,
    { tenantId, propertyId, month },
  );
  const [carryRows] = await pool.query(
    `SELECT s.meter_id, s.carried_out, s.period_month FROM utility_meter_settlements s
     JOIN (SELECT meter_id, MAX(period_month) AS m FROM utility_meter_settlements
           WHERE tenant_id = :tenantId AND property_id = :propertyId AND period_month < :month
           GROUP BY meter_id) last ON last.meter_id = s.meter_id AND last.m = s.period_month
     WHERE s.tenant_id = :tenantId`,
    { tenantId, propertyId, month },
  );

  const parents = meters.filter((m) => m.kind === 'compteur');
  const groups = parents.map((parent) => {
    const children = meters.filter((m) => m.kind === 'decompteur' && m.parent_meter_id === parent.id);
    const parentInvoices = invoices.filter((i) => i.meterId === parent.id);
    const childReadings = readings.filter((r) => children.some((c) => c.id === r.meterId));

    const advanced = parentInvoices.reduce((sum, i) => sum + i.amount, 0);
    const recovered = childReadings.reduce((sum, r) => sum + r.amount, 0);
    const missingReadings = children.filter(
      (c) => !childReadings.some((r) => r.meterId === c.id) && !(c.last_reading_month && c.last_reading_month >= month),
    );
    // La facture ne compte comme « attendue » que sur un compteur postpayé : une carte se recharge
    // quand c'est nécessaire, pas tous les mois.
    const invoiceMissing = parent.payment_mode === 'postpaye' && !parentInvoices.some((i) => i.docType === 'facture');
    const unpaidInvoices = parentInvoices.filter((i) => i.status === 'a_payer');

    const settled = settlementRows.find((row) => row.meter_id === parent.id) ?? null;
    const carry = carryRows.find((row) => row.meter_id === parent.id) ?? null;
    const carriedIn = carry ? Number(carry.carried_out) : 0;

    return {
      meter: meterSummary(parent),
      subMeters: children.map(meterSummary),
      invoices: parentInvoices,
      readings: childReadings,
      advanced,
      recovered,
      // Reporté de la dernière clôture antérieure (étape 3) : il entre dans l'écart du mois.
      carriedIn,
      carriedFromMonth: carry ? carry.period_month : null,
      settlement: settled
        ? {
            id: settled.id,
            treatment: settled.treatment,
            bearer: settled.bearer ?? null,
            split: settled.split ?? null,
            variance: Number(settled.variance),
            allocated: Number(settled.allocated),
            ownerAmount: Number(settled.owner_amount),
            carriedOut: Number(settled.carried_out),
            surplusComment: settled.surplus_comment ?? null,
            validatedAt: settled.validated_at,
            validatedBy: settled.first_name ? `${settled.first_name} ${settled.last_name}` : null,
          }
        : null,
      // L'écart brut du mois, sans aucune répartition : positif = l'entreprise a avancé plus qu'elle
      // ne récupère (pertes de ligne, parties communes, unité vide…), négatif = les décompteurs
      // mesurent plus que la facture, ce qui signale normalement une anomalie de relevé.
      // Calculé seulement quand les deux côtés sont là, sinon le chiffre induirait en erreur.
      variance:
        (parentInvoices.length > 0 || carriedIn !== 0) && missingReadings.length === 0
          ? advanced + carriedIn - recovered
          : null,
      todo: {
        invoiceMissing,
        unpaidInvoices: unpaidInvoices.length,
        missingReadings: missingReadings.map(meterSummary),
      },
    };
  });

  // Un décompteur dont le compteur parent n'est plus suivi (parent remplacé ou devenu « enregistré »)
  // ne doit pas disparaître de l'écran : il reste à relever.
  const orphans = meters.filter(
    (m) => m.kind === 'decompteur' && !parents.some((p) => p.id === m.parent_meter_id),
  );

  return {
    month,
    propertyId,
    groups,
    orphanSubMeters: orphans.map(meterSummary),
    orphanReadings: readings.filter((r) => orphans.some((o) => o.id === r.meterId)),
    totals: {
      advanced: groups.reduce((s, g) => s + g.advanced, 0),
      recovered: groups.reduce((s, g) => s + g.recovered, 0),
      invoicesToPay: groups.reduce((s, g) => s + g.todo.unpaidInvoices, 0),
      readingsMissing: groups.reduce((s, g) => s + g.todo.missingReadings.length, 0) + orphans.length,
    },
  };
}

function meterSummary(row) {
  return {
    id: row.id,
    unitId: row.unit_id ?? null,
    unitCode: row.unit_code ?? null,
    unitDesignation: row.unit_designation_custom || row.unit_designation || null,
    utilityType: row.utility_type,
    utilityLabel: utilityLabel(row.utility_type),
    unitOfMeasure: unitOf(row.utility_type),
    kind: row.kind,
    paymentMode: row.payment_mode ?? null,
    billingOwner: row.billing_owner ?? null,
    parentMeterId: row.parent_meter_id ?? null,
    meterNumber: row.meter_number ?? null,
    unitPrice: row.unit_price == null ? null : Number(row.unit_price),
    startIndex: Number(row.start_index),
    startIndexDate: isoDate(row.start_index_date),
    defaultVarianceBearer: row.default_variance_bearer ?? null,
    defaultVarianceSplit: row.default_variance_split ?? null,
    // Dernier mois déjà relevé : un relevé ne s'insère jamais AVANT un relevé existant (sinon son
    // index de début, déjà figé, ne voudrait plus rien dire) — l'écran le signale au lieu de proposer
    // un bouton qui échouerait.
    lastReadingMonth: row.last_reading_month ?? null,
    leaseId: row.active_lease_id ?? null,
    renterName: row.renter_first_name ? `${row.renter_first_name} ${row.renter_last_name}` : null,
  };
}

/**
 * L'onglet « À faire » du mois, tous biens confondus (dans la portée de l'agent) : un bien par ligne,
 * avec ce qui manque. Volontairement une requête d'agrégats et non la boucle sur `getPropertyMonth` :
 * cet écran est le premier ouvert chaque matin, il doit rester instantané sur tout un parc.
 */
async function getMonthTodo(tenantId, scopeAgentId, monthInput) {
  const month = assertMonth(monthInput);
  const scopeFilter = scopeAgentId != null ? 'AND p.agent_id = :scopeAgentId' : '';
  const params = { tenantId, month, scopeAgentId };

  const [rows] = await pool.query(
    `SELECT p.id AS property_id, p.code AS property_code, p.address AS property_address,
            SUM(m.kind = 'compteur' AND m.billing_owner = 'entreprise') AS managed_meters,
            SUM(m.kind = 'decompteur') AS sub_meters,
            SUM(m.kind = 'compteur' AND m.billing_owner = 'locataire') AS registered_meters,
            -- Compteurs enregistrés pas encore vérifiés ce mois-ci (étape 4) : même tournée que les
            -- relevés, donc même écran « À faire ».
            SUM(m.kind = 'compteur' AND m.billing_owner = 'locataire'
                AND NOT EXISTS (SELECT 1 FROM utility_meter_checks c
                                WHERE c.meter_id = m.id AND c.period_month = :month)) AS checks_missing,
            -- Le filtre sur billing_owner est indispensable ici : un compteur ENREGISTRÉ est
            -- postpayé lui aussi, mais sa facture va au locataire — l'entreprise n'a rien à saisir.
            SUM(m.kind = 'compteur' AND m.billing_owner = 'entreprise' AND m.payment_mode = 'postpaye'
                AND NOT EXISTS (SELECT 1 FROM utility_meter_invoices i
                                WHERE i.meter_id = m.id AND i.period_month = :month AND i.doc_type = 'facture')) AS invoices_missing,
            SUM(m.kind = 'decompteur'
                AND NOT EXISTS (SELECT 1 FROM utility_meter_readings r
                                WHERE r.meter_id = m.id AND r.period_month >= :month)) AS readings_missing,
            (SELECT COUNT(*) FROM utility_meter_invoices i2
             WHERE i2.property_id = p.id AND i2.period_month = :month AND i2.status = 'a_payer') AS invoices_to_pay,
            (SELECT COALESCE(SUM(i3.amount), 0) FROM utility_meter_invoices i3
             WHERE i3.property_id = p.id AND i3.period_month = :month) AS advanced,
            (SELECT COALESCE(SUM(r3.amount), 0) FROM utility_meter_readings r3
             WHERE r3.property_id = p.id AND r3.period_month = :month) AS recovered
     FROM utility_meters m
     JOIN properties p ON p.id = m.property_id
     WHERE m.tenant_id = :tenantId AND m.status = 'actif' ${scopeFilter}
     GROUP BY p.id, p.code, p.address
     HAVING invoices_missing > 0 OR readings_missing > 0 OR invoices_to_pay > 0 OR checks_missing > 0
     ORDER BY (invoices_to_pay > 0) DESC, readings_missing DESC, checks_missing DESC, p.code`,
    params,
  );

  return {
    month,
    properties: rows.map((r) => ({
      propertyId: r.property_id,
      propertyCode: r.property_code,
      propertyAddress: r.property_address,
      managedMeters: Number(r.managed_meters),
      subMeters: Number(r.sub_meters),
      registeredMeters: Number(r.registered_meters),
      checksMissing: Number(r.checks_missing),
      invoicesMissing: Number(r.invoices_missing),
      readingsMissing: Number(r.readings_missing),
      invoicesToPay: Number(r.invoices_to_pay),
      advanced: Number(r.advanced),
      recovered: Number(r.recovered),
    })),
  };
}

/** Tout l'historique d'un compteur : ses factures/recharges s'il est géré, ses relevés s'il est décompteur. */
async function getMeterHistory(tenantId, scopeAgentId, meterId, { limit = 24 } = {}) {
  const rowLimit = Math.min(Math.max(Number.isInteger(limit) ? limit : 24, 1), 120);
  const [[meter]] = await pool.query(
    `SELECT m.*, u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom
     FROM utility_meters m LEFT JOIN property_units u ON u.id = m.unit_id
     WHERE m.id = :id AND m.tenant_id = :tenantId LIMIT 1`,
    { id: meterId, tenantId },
  );
  if (!meter) throw new ApiError(404, 'Compteur introuvable');
  await loadProperty(pool, tenantId, meter.property_id, scopeAgentId);

  const [invoices] = await pool.query(
    `SELECT ${INVOICE_SELECT} ${INVOICE_JOINS} WHERE i.meter_id = :id ORDER BY i.period_month DESC, i.id DESC LIMIT ${rowLimit}`,
    { id: meterId },
  );
  const [readings] = await pool.query(
    `SELECT ${READING_SELECT} ${READING_JOINS} WHERE r.meter_id = :id ORDER BY r.period_month DESC, r.id DESC LIMIT ${rowLimit}`,
    { id: meterId },
  );
  return {
    meter: meterSummary(meter),
    invoices: invoices.map(invoiceToPublic),
    readings: readings.map(readingToPublic),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Garde-fous communs
// ────────────────────────────────────────────────────────────────────────

/** Charge un compteur dans la portée de l'agent (404 jamais 403 — voir services/properties.js). */
async function loadMeterInScope(db, tenantId, meterId, scopeAgentId) {
  const [[meter]] = await db.query(
    'SELECT * FROM utility_meters WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
    { id: meterId, tenantId },
  );
  if (!meter) throw new ApiError(404, 'Compteur introuvable');
  await loadProperty(db, tenantId, meter.property_id, scopeAgentId);
  return meter;
}

function assertManagedParent(meter) {
  if (meter.kind !== 'compteur') {
    throw new ApiError(400, "Un décompteur n'a pas de facture de régie : elle est portée par son compteur parent.");
  }
  if (meter.billing_owner !== 'entreprise') {
    throw new ApiError(400, 'Ce compteur est payé par le locataire : l’entreprise n’a aucune facture à enregistrer dessus.');
  }
  if (meter.status !== 'actif') throw new ApiError(409, "Ce compteur n'est plus en service.");
}

// ────────────────────────────────────────────────────────────────────────
// Factures de la régie et recharges
// ────────────────────────────────────────────────────────────────────────

/**
 * Enregistre ce que l'entreprise avance sur un compteur géré. Le type de document découle du mode de
 * paiement du compteur, il n'est pas choisi : un compteur postpayé reçoit une FACTURE (une seule par
 * mois, c'est celle de la régie), un compteur à carte des RECHARGES (autant que nécessaire).
 */
async function recordInvoice(tenantId, userId, scopeAgentId, meterId, data, file) {
  const month = assertMonth(data.periodMonth);
  let writtenPath = null;
  const conn = await pool.getConnection();
  try {
    const meter = await loadMeterInScope(conn, tenantId, meterId, scopeAgentId);
    assertManagedParent(meter);
    await assertMonthOpen(conn, meter, month);

    const docType = meter.payment_mode === 'carte' ? 'recharge' : 'facture';
    const bounds = monthBounds(month);
    const periodStart = data.periodStart ?? (docType === 'facture' ? bounds.start : null);
    const periodEnd = data.periodEnd ?? (docType === 'facture' ? bounds.end : null);

    let billedConsumption = null;
    if (data.indexEnd != null) {
      if (data.indexStart == null) throw new ApiError(400, "Renseignez aussi l'index de début de la facture.");
      if (data.indexEnd < data.indexStart) {
        throw new ApiError(400, "L'index de fin de la facture est inférieur à son index de début.");
      }
      billedConsumption = data.indexEnd - data.indexStart;
    }

    await conn.beginTransaction();
    if (docType === 'facture') {
      // Une seule facture de régie par compteur et par mois : deux factures voudraient dire deux
      // écarts à répartir sur la même consommation. Les recharges, elles, sont libres.
      const [[clash]] = await conn.query(
        `SELECT id FROM utility_meter_invoices
         WHERE meter_id = :meterId AND period_month = :month AND doc_type = 'facture' LIMIT 1 FOR UPDATE`,
        { meterId, month },
      );
      if (clash) throw new ApiError(409, 'Une facture de la régie est déjà enregistrée sur ce compteur pour ce mois.');
    }

    const [result] = await conn.query(
      `INSERT INTO utility_meter_invoices
         (tenant_id, meter_id, property_id, doc_type, period_month, period_start, period_end,
          index_start, index_end, billed_consumption, amount, invoice_number, due_date, notes, recorded_by)
       VALUES (:tenantId, :meterId, :propertyId, :docType, :month, :periodStart, :periodEnd,
               :indexStart, :indexEnd, :billedConsumption, :amount, :invoiceNumber, :dueDate, :notes, :by)`,
      {
        tenantId,
        meterId,
        propertyId: meter.property_id,
        docType,
        month,
        periodStart,
        periodEnd,
        indexStart: data.indexStart ?? null,
        indexEnd: data.indexEnd ?? null,
        billedConsumption,
        amount: data.amount,
        invoiceNumber: data.invoiceNumber ?? null,
        dueDate: data.dueDate ?? null,
        notes: data.notes ?? null,
        by: userId,
      },
    );
    const invoiceId = result.insertId;

    if (file) {
      const ext = assertUploadType(file, { pdf: true, label: 'Facture' });
      // Rangé par Bien : c'est ce qui fait hériter le fichier du périmètre de l'agent côté
      // `/api/files` (voir SCOPED_CATEGORIES, routes/files.js).
      const dir = path.join(UPLOADS_ROOT, `tenants/${tenantId}/utility-meters/${meter.property_id}`);
      await fs.mkdir(dir, { recursive: true });
      const rel = `tenants/${tenantId}/utility-meters/${meter.property_id}/${randomFileName(`inv-${invoiceId}`, ext)}`;
      await fs.writeFile(path.join(UPLOADS_ROOT, rel), file.buffer);
      writtenPath = rel;
      await conn.query('UPDATE utility_meter_invoices SET document_path = :path WHERE id = :id', { path: rel, id: invoiceId });
    }

    await conn.commit();
    writtenPath = null; // conservé : plus rien à nettoyer
    return getInvoice(tenantId, invoiceId);
  } catch (err) {
    await conn.rollback().catch(() => {});
    // Le fichier est écrit hors transaction SQL : jamais annulé par le rollback (même raison que
    // `services/expenses.js`), donc nettoyé explicitement.
    if (writtenPath) await fs.unlink(path.join(UPLOADS_ROOT, writtenPath)).catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function getInvoice(tenantId, invoiceId) {
  const [rows] = await pool.query(
    `SELECT ${INVOICE_SELECT} ${INVOICE_JOINS} WHERE i.id = :id AND i.tenant_id = :tenantId`,
    { id: invoiceId, tenantId },
  );
  if (!rows[0]) throw new ApiError(404, 'Facture introuvable');
  return invoiceToPublic(rows[0]);
}

async function loadInvoiceInScope(db, tenantId, invoiceId, scopeAgentId) {
  const [[row]] = await db.query(
    'SELECT * FROM utility_meter_invoices WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
    { id: invoiceId, tenantId },
  );
  if (!row) throw new ApiError(404, 'Facture introuvable');
  await loadProperty(db, tenantId, row.property_id, scopeAgentId);
  return row;
}

/** Corrige une facture pas encore réglée (montant, index, numéro, échéance). */
async function updateInvoice(tenantId, scopeAgentId, invoiceId, data) {
  const existing = await loadInvoiceInScope(pool, tenantId, invoiceId, scopeAgentId);
  if (existing.status !== 'a_payer') {
    throw new ApiError(409, 'Cette facture est déjà réglée : annulez son règlement avant de la corriger.');
  }
  await assertMonthOpen(pool, { id: existing.meter_id, kind: 'compteur' }, existing.period_month);
  const indexStart = data.indexStart === undefined ? (existing.index_start == null ? null : Number(existing.index_start)) : data.indexStart;
  const indexEnd = data.indexEnd === undefined ? (existing.index_end == null ? null : Number(existing.index_end)) : data.indexEnd;
  if (indexEnd != null) {
    if (indexStart == null) throw new ApiError(400, "Renseignez aussi l'index de début de la facture.");
    if (indexEnd < indexStart) throw new ApiError(400, "L'index de fin de la facture est inférieur à son index de début.");
  }
  await pool.query(
    `UPDATE utility_meter_invoices SET
       amount = :amount, index_start = :indexStart, index_end = :indexEnd,
       billed_consumption = :billedConsumption, invoice_number = :invoiceNumber,
       period_start = :periodStart, period_end = :periodEnd, due_date = :dueDate, notes = :notes
     WHERE id = :id AND tenant_id = :tenantId`,
    {
      id: invoiceId,
      tenantId,
      amount: data.amount ?? Number(existing.amount),
      indexStart,
      indexEnd,
      billedConsumption: indexEnd != null ? indexEnd - indexStart : null,
      invoiceNumber: data.invoiceNumber === undefined ? existing.invoice_number : (data.invoiceNumber ?? null),
      periodStart: data.periodStart === undefined ? existing.period_start : (data.periodStart ?? null),
      periodEnd: data.periodEnd === undefined ? existing.period_end : (data.periodEnd ?? null),
      dueDate: data.dueDate === undefined ? existing.due_date : (data.dueDate ?? null),
      notes: data.notes === undefined ? existing.notes : (data.notes ?? null),
    },
  );
  return getInvoice(tenantId, invoiceId);
}

/**
 * Règle la facture de la régie (ou la recharge) : l'argent sort vraiment, donc la dépense entre dans
 * le journal des dépenses du bien avec son écriture comptable — via `createExpense`, jamais en SQL
 * direct, pour garder exercice ouvert, justificatif, idempotence, fournisseur et seuil d'alerte.
 *
 * Ordre volontaire : la facture est d'abord RÉSERVÉE (`status = 'payee'` sous condition
 * `status = 'a_payer'`), ce qui rend un double-clic sans effet, puis la dépense est créée. Si cette
 * création échoue (exercice clos, par exemple), la réservation est annulée — jamais de facture
 * marquée réglée sans dépense derrière.
 */
async function payInvoice(tenantId, userId, scopeAgentId, invoiceId, data) {
  const existing = await loadInvoiceInScope(pool, tenantId, invoiceId, scopeAgentId);
  if (existing.status !== 'a_payer') throw new ApiError(409, 'Cette facture est déjà réglée.');
  const paidAt = data.paidAt ?? todayIso();
  // Vérifié AVANT toute écriture : c'est le refus le plus fréquent, autant ne rien avoir à annuler.
  await assertPeriodOpen(tenantId, paidAt);

  const [claim] = await pool.query(
    `UPDATE utility_meter_invoices
     SET status = 'payee', paid_at = :paidAt, payment_method = :method, paid_recorded_by = :by
     WHERE id = :id AND tenant_id = :tenantId AND status = 'a_payer'`,
    { id: invoiceId, tenantId, paidAt, method: data.paymentMethod, by: userId },
  );
  if (claim.affectedRows === 0) throw new ApiError(409, 'Cette facture est déjà réglée.');

  try {
    const [[meter]] = await pool.query(
      'SELECT utility_type, meter_number FROM utility_meters WHERE id = :id',
      { id: existing.meter_id },
    );
    const docLabel = existing.doc_type === 'recharge' ? 'Recharge' : 'Facture';
    const label = `${docLabel} ${utilityLabel(meter.utility_type)} ${existing.period_month}${meter.meter_number ? ` — compteur ${meter.meter_number}` : ''}`;
    const expenseId = await createExpense(tenantId, userId, {
      category: 'charges_locatives',
      label: label.slice(0, 120),
      amount: Number(existing.amount),
      expenseDate: paidAt,
      paymentMethod: data.paymentMethod,
      paymentStatus: 'paid',
      notes: existing.invoice_number ? `N° ${existing.invoice_number}` : null,
      propertyId: existing.property_id,
      unitId: null,
      // Une seule dépense par facture, quoi qu'il arrive — y compris si l'appel est rejoué.
      idempotencyKey: `utility-meter-invoice-${invoiceId}`,
    });
    await pool.query('UPDATE utility_meter_invoices SET expense_id = :expenseId WHERE id = :id', { expenseId, id: invoiceId });
  } catch (err) {
    await pool
      .query(
        `UPDATE utility_meter_invoices SET status = 'a_payer', paid_at = NULL, payment_method = NULL, paid_recorded_by = NULL
         WHERE id = :id AND tenant_id = :tenantId`,
        { id: invoiceId, tenantId },
      )
      .catch((revertErr) => logger.error('Règlement de facture régie : annulation impossible', { invoiceId, error: revertErr.message }));
    throw err;
  }
  return getInvoice(tenantId, invoiceId);
}

/**
 * Supprime une facture ou une recharge. Réservé à une erreur de saisie : une fois réglée, la dépense
 * du bien et son écriture comptable existent — il faut d'abord les annuler côté Comptabilité.
 */
async function deleteInvoice(tenantId, scopeAgentId, invoiceId) {
  const existing = await loadInvoiceInScope(pool, tenantId, invoiceId, scopeAgentId);
  await assertMonthOpen(pool, { id: existing.meter_id, kind: 'compteur' }, existing.period_month);
  if (existing.status === 'payee') {
    throw new ApiError(409, 'Cette facture a été réglée : supprimez d’abord la dépense correspondante dans Comptabilité.');
  }
  await pool.query('DELETE FROM utility_meter_invoices WHERE id = :id AND tenant_id = :tenantId', { id: invoiceId, tenantId });
  if (existing.document_path) {
    await fs.unlink(path.join(UPLOADS_ROOT, existing.document_path)).catch(() => {});
  }
}

// ────────────────────────────────────────────────────────────────────────
// Relevés des décompteurs
// ────────────────────────────────────────────────────────────────────────

/**
 * L'index de début du prochain relevé : celui de fin du dernier relevé connu, sinon l'index de départ
 * du compteur. JAMAIS saisi par l'utilisateur — c'est ce qui garantit qu'aucune consommation ne peut
 * être ni comptée deux fois ni oubliée entre deux mois.
 */
async function getNextReadingStart(db, meter) {
  const [[last]] = await db.query(
    'SELECT index_end, period_month FROM utility_meter_readings WHERE meter_id = :id ORDER BY period_month DESC, id DESC LIMIT 1',
    { id: meter.id },
  );
  return {
    indexStart: last ? Number(last.index_end) : Number(meter.start_index),
    lastMonth: last ? last.period_month : null,
  };
}

/** Ce que le prochain relevé d'un décompteur doit préremplir (index de début, prix, locataire). */
async function getReadingContext(tenantId, scopeAgentId, meterId, monthInput) {
  const month = assertMonth(monthInput);
  const meter = await loadMeterInScope(pool, tenantId, meterId, scopeAgentId);
  if (meter.kind !== 'decompteur') throw new ApiError(400, 'Seuls les décompteurs se relèvent : la consommation d’un compteur vient de sa facture.');
  const { indexStart, lastMonth } = await getNextReadingStart(pool, meter);
  const [[existing]] = await pool.query(
    'SELECT id FROM utility_meter_readings WHERE meter_id = :id AND period_month = :month LIMIT 1',
    { id: meterId, month },
  );
  const [[lease]] = await pool.query(
    `SELECT l.id, r.first_name, r.last_name FROM leases l JOIN renters r ON r.id = l.renter_id
     WHERE l.tenant_id = :tenantId AND l.unit_id = :unitId AND l.status = 'active' LIMIT 1`,
    { tenantId, unitId: meter.unit_id },
  );
  return {
    meterId,
    month,
    indexStart,
    lastMonth,
    // Un relevé postérieur existe déjà : impossible d'en insérer un avant lui (voir `recordReading`).
    blockedByLaterReading: lastMonth != null && month <= lastMonth ? lastMonth : null,
    unitPrice: meter.unit_price == null ? null : Number(meter.unit_price),
    unitOfMeasure: unitOf(meter.utility_type),
    utilityType: meter.utility_type,
    alreadyRecorded: !!existing,
    leaseId: lease?.id ?? null,
    renterName: lease ? `${lease.first_name} ${lease.last_name}` : null,
  };
}

/**
 * Enregistre le relevé mensuel d'un décompteur et, s'il y a un bail actif, crée la facture
 * correspondante dans `utility_charges` — « ce que le locataire doit tout de suite » (spécification).
 *
 * Unité vide : le relevé est conservé quand même (sa consommation compte dans l'écart du compteur
 * parent, étape 3), simplement sans facture.
 */
async function recordReading(tenantId, userId, scopeAgentId, meterId, data, file) {
  const month = assertMonth(data.periodMonth);
  let writtenPath = null;
  const conn = await pool.getConnection();
  try {
    const meter = await loadMeterInScope(conn, tenantId, meterId, scopeAgentId);
    if (meter.kind !== 'decompteur') {
      throw new ApiError(400, 'Seuls les décompteurs se relèvent : la consommation d’un compteur vient de sa facture.');
    }
    if (meter.status !== 'actif') throw new ApiError(409, "Ce décompteur n'est plus en service.");
    if (!(Number(meter.unit_price) > 0)) {
      throw new ApiError(400, 'Ce décompteur n’a pas de prix unitaire : complétez-le avant de relever.');
    }
    await assertMonthOpen(conn, meter, month);

    const readingDate = data.readingDate ?? monthBounds(month).end;
    // La facture générée est datée d'aujourd'hui (`billed_at`, comme tout le socle existant) : c'est
    // CE mois comptable qui doit être ouvert, pas celui du relevé.
    const today = todayIso();
    await assertPeriodOpen(tenantId, today);

    const { indexStart, lastMonth } = await getNextReadingStart(conn, meter);
    // Les relevés se suivent : l'index de début de chacun est l'index de fin du précédent. Insérer un
    // relevé AVANT un relevé déjà enregistré casserait cette chaîne — la même consommation serait
    // comptée deux fois. Le mois déjà relevé, lui, est refusé par la clé unique en base.
    if (lastMonth != null && month <= lastMonth) {
      throw new ApiError(
        409,
        `Ce décompteur est déjà relevé pour ${lastMonth}. Un relevé ne s'ajoute jamais avant un relevé existant : `
          + 'corrigez en partant du plus récent, ou relevez un mois postérieur.',
      );
    }
    if (data.indexEnd < indexStart) {
      throw new ApiError(
        400,
        `L'index relevé (${data.indexEnd}) est inférieur au dernier index connu (${indexStart}${lastMonth ? `, relevé de ${lastMonth}` : ''}). `
          + 'Soit c’est une erreur de saisie, soit le compteur a été changé — dans ce cas, utilisez « Changer le compteur » pour repartir d’un nouvel index.',
      );
    }
    const consumption = data.indexEnd - indexStart;
    const unitPrice = Number(meter.unit_price);
    const amount = Math.round(consumption * unitPrice);
    const bounds = monthBounds(month);

    // Bail actif de l'unité : celui qui portera la facture.
    const [[lease]] = await conn.query(
      "SELECT id FROM leases WHERE tenant_id = :tenantId AND unit_id = :unitId AND status = 'active' LIMIT 1",
      { tenantId, unitId: meter.unit_id },
    );

    await conn.beginTransaction();
    await assertPeriodOpenLocked(conn, tenantId, today);

    let chargeId = null;
    if (lease && amount > 0) {
      // Ne jamais doubler une facture déjà posée par l'ancien cycle (lots de relevés) ou à la main.
      await assertNoDuplicatePeriod(conn, tenantId, lease.id, meter.utility_type, bounds.start, null);
      const [chargeResult] = await conn.query(
        `INSERT INTO utility_charges
           (tenant_id, lease_id, utility_type, period_start, period_end, reading_start, reading_end,
            unit_price, amount, billed_at, status, notes, recorded_by)
         VALUES (:tenantId, :leaseId, :utilityType, :periodStart, :periodEnd, :readingStart, :readingEnd,
                 :unitPrice, :amount, :billedAt, 'impayee', :notes, :by)`,
        {
          tenantId,
          leaseId: lease.id,
          utilityType: meter.utility_type,
          periodStart: bounds.start,
          periodEnd: bounds.end,
          readingStart: indexStart,
          readingEnd: data.indexEnd,
          unitPrice,
          amount,
          billedAt: today,
          notes: data.notes ?? null,
          by: userId,
        },
      );
      chargeId = chargeResult.insertId;
    }

    let readingId;
    try {
      const [result] = await conn.query(
        `INSERT INTO utility_meter_readings
           (tenant_id, meter_id, property_id, unit_id, lease_id, period_month, reading_date,
            index_start, index_end, consumption, unit_price, amount, charge_id, notes, recorded_by)
         VALUES (:tenantId, :meterId, :propertyId, :unitId, :leaseId, :month, :readingDate,
                 :indexStart, :indexEnd, :consumption, :unitPrice, :amount, :chargeId, :notes, :by)`,
        {
          tenantId,
          meterId,
          propertyId: meter.property_id,
          unitId: meter.unit_id ?? null,
          leaseId: lease?.id ?? null,
          month,
          readingDate,
          indexStart,
          indexEnd: data.indexEnd,
          consumption,
          unitPrice,
          amount,
          chargeId,
          notes: data.notes ?? null,
          by: userId,
        },
      );
      readingId = result.insertId;
    } catch (err) {
      // Garanti par la base (`uq_mr_meter_month`) : la règle « un seul relevé par décompteur et par
      // mois » tient même sur deux envois simultanés.
      if (err.code === 'ER_DUP_ENTRY') {
        throw new ApiError(409, 'Un relevé existe déjà pour ce décompteur sur ce mois.');
      }
      throw err;
    }

    if (file) {
      const ext = assertUploadType(file, { pdf: false, label: 'Photo du compteur' });
      const dir = path.join(UPLOADS_ROOT, `tenants/${tenantId}/utility-meters/${meter.property_id}`);
      await fs.mkdir(dir, { recursive: true });
      const rel = `tenants/${tenantId}/utility-meters/${meter.property_id}/${randomFileName(`read-${readingId}`, ext)}`;
      await fs.writeFile(path.join(UPLOADS_ROOT, rel), file.buffer);
      writtenPath = rel;
      await conn.query('UPDATE utility_meter_readings SET photo_path = :path WHERE id = :id', { path: rel, id: readingId });
    }

    await conn.commit();
    writtenPath = null;
    const [rows] = await pool.query(`SELECT ${READING_SELECT} ${READING_JOINS} WHERE r.id = :id`, { id: readingId });
    return readingToPublic(rows[0]);
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (writtenPath) await fs.unlink(path.join(UPLOADS_ROOT, writtenPath)).catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Supprime un relevé et la facture qu'il a générée (erreur de saisie). Refusé dès qu'un règlement,
 * même partiel, a été reçu : l'argent encaissé disparaîtrait des livres — même règle que la
 * réouverture d'un lot de relevés (`utilityReadings.reopenBatch`).
 */
async function deleteReading(tenantId, userId, scopeAgentId, readingId, reason) {
  const conn = await pool.getConnection();
  try {
    const [[existing]] = await conn.query(
      'SELECT * FROM utility_meter_readings WHERE id = :id AND tenant_id = :tenantId LIMIT 1',
      { id: readingId, tenantId },
    );
    if (!existing) throw new ApiError(404, 'Relevé introuvable');
    await loadProperty(conn, tenantId, existing.property_id, scopeAgentId);
    const [[parent]] = await conn.query('SELECT parent_meter_id FROM utility_meters WHERE id = :id', { id: existing.meter_id });
    await assertMonthOpen(conn, { kind: 'decompteur', parent_meter_id: parent?.parent_meter_id }, existing.period_month);

    // Un relevé ne se supprime que s'il est le DERNIER du compteur : sinon l'index de début du mois
    // suivant, déjà figé, ne correspondrait plus à rien.
    const [[later]] = await conn.query(
      'SELECT id FROM utility_meter_readings WHERE meter_id = :meterId AND (period_month > :month OR (period_month = :month AND id > :id)) LIMIT 1',
      { meterId: existing.meter_id, month: existing.period_month, id: readingId },
    );
    if (later) throw new ApiError(409, 'Un relevé plus récent existe sur ce décompteur : corrigez-le d’abord, en partant du plus récent.');

    let charge = null;
    if (existing.charge_id) {
      const [[row]] = await conn.query(
        `SELECT ch.id, ch.status, ch.billed_at, COALESCE(pt.paid_total, 0) AS paid_total
         FROM utility_charges ch
         LEFT JOIN (SELECT charge_id, SUM(amount) AS paid_total FROM utility_payments GROUP BY charge_id) pt ON pt.charge_id = ch.id
         WHERE ch.id = :id AND ch.deleted_at IS NULL LIMIT 1`,
        { id: existing.charge_id },
      );
      charge = row ?? null;
      if (charge && Number(charge.paid_total) > 0) {
        throw new ApiError(409, 'La facture issue de ce relevé a déjà reçu un règlement (même partiel) — impossible de la supprimer.');
      }
      if (charge) await assertPeriodOpen(tenantId, isoDate(charge.billed_at));
    }

    await conn.beginTransaction();
    if (charge) {
      await assertPeriodOpenLocked(conn, tenantId, isoDate(charge.billed_at));
      // Suppression LOGIQUE, comme partout sur `utility_charges` : la trace reste.
      await conn.query(
        'UPDATE utility_charges SET deleted_at = NOW(), deleted_by = :by, deleted_reason = :reason WHERE id = :id AND tenant_id = :tenantId',
        { by: userId, reason: reason || 'Relevé de décompteur supprimé', id: charge.id, tenantId },
      );
    }
    await conn.query('DELETE FROM utility_meter_readings WHERE id = :id AND tenant_id = :tenantId', { id: readingId, tenantId });
    await conn.commit();

    if (existing.photo_path) await fs.unlink(path.join(UPLOADS_ROOT, existing.photo_path)).catch(() => {});
    return { chargeDeleted: !!charge };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  monthBounds,
  monthOf,
  getMonthTodo,
  getPropertyMonth,
  getMeterHistory,
  getReadingContext,
  recordInvoice,
  updateInvoice,
  payInvoice,
  deleteInvoice,
  recordReading,
  deleteReading,
};
