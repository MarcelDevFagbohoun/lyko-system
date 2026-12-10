'use strict';

/**
 * Charges locatives, étape 5/5 : le récapitulatif mensuel et le solde par bien
 * (spécification utilisateur du 2026-12-07).
 *
 * Les étapes 2 à 4 enregistrent ; celle-ci répond aux questions qu'on se pose à la fin du mois, et
 * surtout à celle que personne ne pouvait trancher jusqu'ici :
 *
 *     combien l'entreprise a-t-elle encore DEHORS sur ce bien ?
 *
 * La réponse, bien par bien :
 *
 *     reste à récupérer = avancé − encaissé − écart laissé au propriétaire
 *
 * « Encaissé » et non « facturé » : une facture envoyée n'est pas de l'argent rentré, et c'est
 * exactement la différence que ce module doit rendre visible. Le reporté (crédit encore sur une
 * carte) n'est pas déduit : il n'est pas récupéré non plus, il attend.
 *
 * Deux portées, volontairement distinctes :
 *   - le MOIS, pour le récapitulatif et son PDF — ce qui s'est passé en novembre ;
 *   - le CUMUL depuis toujours, pour le solde — ce qui reste dehors, tous mois confondus.
 */

const { pool } = require('../config/db');
const { loadProperty } = require('./properties');
const { utilityLabel, checkStatusLabel } = require('../constants/utilityMeters');
const { assertMonth, monthBounds } = require('../utils/periodMonth');
const { isoDate } = require('../utils/dates');

/** Les filtres acceptés partout dans cet écran, normalisés une fois pour toutes. */
function normalizeFilters(filters = {}) {
  const utilityType = ['sbee', 'soneb'].includes(filters.utilityType) ? filters.utilityType : null;
  const propertyId = Number.isInteger(Number(filters.propertyId)) && Number(filters.propertyId) > 0
    ? Number(filters.propertyId)
    : null;
  return { utilityType, propertyId };
}

// ────────────────────────────────────────────────────────────────────────
// Récapitulatif du mois, tous biens
// ────────────────────────────────────────────────────────────────────────

/**
 * Une ligne par bien pour le mois demandé, plus les totaux. Les biens sans aucun compteur n'y
 * figurent pas : un récapitulatif de charges sur un bien qui n'en a pas serait du bruit.
 *
 * Les agrégats passent par des sous-requêtes et non par des jointures multiples : joindre factures,
 * relevés, règlements et clôtures en une fois multiplierait les lignes entre elles et gonflerait
 * chaque somme — l'erreur classique, et invisible tant qu'un bien n'a qu'un compteur.
 */
async function getMonthlyRecap(tenantId, scopeAgentId, monthInput, filters = {}) {
  const month = assertMonth(monthInput);
  const { utilityType, propertyId } = normalizeFilters(filters);
  const bounds = monthBounds(month);

  const scopeFilter = scopeAgentId != null ? 'AND p.agent_id = :scopeAgentId' : '';
  const propertyFilter = propertyId != null ? 'AND p.id = :propertyId' : '';
  // Le filtre énergie s'applique à CHAQUE agrégat, pas au bien : un bien reste listé même si on ne
  // regarde que son eau. Les relevés ne portent pas l'énergie — elle vient de leur compteur.
  const fluidViaMeter = (alias) =>
    utilityType ? `AND EXISTS (SELECT 1 FROM utility_meters fm WHERE fm.id = ${alias}.meter_id AND fm.utility_type = :utilityType)` : '';
  const params = { tenantId, month, scopeAgentId, propertyId, utilityType, start: bounds.start };

  const [rows] = await pool.query(
    `SELECT p.id AS property_id, p.code AS property_code, p.address AS property_address,
            (SELECT COALESCE(SUM(i.amount), 0) FROM utility_meter_invoices i
             JOIN utility_meters im ON im.id = i.meter_id
             WHERE i.property_id = p.id AND i.period_month = :month ${utilityType ? 'AND im.utility_type = :utilityType' : ''}) AS advanced,
            (SELECT COALESCE(SUM(i.amount), 0) FROM utility_meter_invoices i
             JOIN utility_meters im ON im.id = i.meter_id
             WHERE i.property_id = p.id AND i.period_month = :month AND i.status = 'a_payer'
               ${utilityType ? 'AND im.utility_type = :utilityType' : ''}) AS advanced_unpaid,
            (SELECT COALESCE(SUM(r.amount), 0) FROM utility_meter_readings r
             WHERE r.property_id = p.id AND r.period_month = :month ${fluidViaMeter('r')}) AS consumption_billed,
            (SELECT COALESCE(SUM(s.allocated), 0) FROM utility_meter_settlements s
             JOIN utility_meters sm ON sm.id = s.meter_id
             WHERE s.property_id = p.id AND s.period_month = :month ${utilityType ? 'AND sm.utility_type = :utilityType' : ''}) AS allocated,
            (SELECT COALESCE(SUM(s.owner_amount), 0) FROM utility_meter_settlements s
             JOIN utility_meters sm ON sm.id = s.meter_id
             WHERE s.property_id = p.id AND s.period_month = :month ${utilityType ? 'AND sm.utility_type = :utilityType' : ''}) AS owner_amount,
            (SELECT COALESCE(SUM(s.carried_out), 0) FROM utility_meter_settlements s
             JOIN utility_meters sm ON sm.id = s.meter_id
             WHERE s.property_id = p.id AND s.period_month = :month ${utilityType ? 'AND sm.utility_type = :utilityType' : ''}) AS carried_out,
            (SELECT COUNT(*) FROM utility_meter_settlements s
             WHERE s.property_id = p.id AND s.period_month = :month) AS settled_meters,
            -- Encaissé : ce que les locataires ont réellement réglé sur les factures de CE mois.
            -- C’est la seule colonne qui parle d’argent rentré ; toutes les autres parlent de papier.
            (SELECT COALESCE(SUM(pay.amount), 0) FROM utility_payments pay
             JOIN utility_charges ch ON ch.id = pay.charge_id AND ch.deleted_at IS NULL
             JOIN utility_meter_readings r ON r.charge_id = ch.id
             WHERE r.property_id = p.id AND r.period_month = :month ${fluidViaMeter('r')}) AS collected,
            SUM(m.kind = 'compteur' AND m.billing_owner = 'entreprise') AS managed_meters,
            SUM(m.kind = 'decompteur') AS sub_meters,
            SUM(m.kind = 'compteur' AND m.billing_owner = 'locataire') AS registered_meters,
            (SELECT COUNT(*) FROM utility_meter_checks c
             JOIN utility_meters cm ON cm.id = c.meter_id
             WHERE c.property_id = p.id AND c.period_month = :month ${utilityType ? 'AND cm.utility_type = :utilityType' : ''}) AS checks_done,
            (SELECT COUNT(*) FROM utility_meter_checks c
             JOIN utility_meters cm ON cm.id = c.meter_id
             WHERE c.property_id = p.id AND c.period_month = :month AND c.status <> 'a_jour'
               ${utilityType ? 'AND cm.utility_type = :utilityType' : ''}) AS checks_trouble,
            (SELECT COALESCE(SUM(c.amount_due), 0) FROM utility_meter_checks c
             JOIN utility_meters cm ON cm.id = c.meter_id
             WHERE c.property_id = p.id AND c.period_month = :month AND c.status = 'impaye'
               ${utilityType ? 'AND cm.utility_type = :utilityType' : ''}) AS checks_amount_due
     FROM utility_meters m
     JOIN properties p ON p.id = m.property_id
     WHERE m.tenant_id = :tenantId AND m.status = 'actif' ${scopeFilter} ${propertyFilter}
       ${utilityType ? 'AND m.utility_type = :utilityType' : ''}
     GROUP BY p.id, p.code, p.address
     ORDER BY p.code`,
    params,
  );

  const properties = rows.map((r) => {
    const advanced = Number(r.advanced);
    const consumptionBilled = Number(r.consumption_billed);
    const allocated = Number(r.allocated);
    const ownerAmount = Number(r.owner_amount);
    const collected = Number(r.collected);
    return {
      propertyId: r.property_id,
      propertyCode: r.property_code,
      propertyAddress: r.property_address,
      advanced,
      advancedUnpaid: Number(r.advanced_unpaid),
      // Facturé aux locataires = leur consommation + leur part de l'écart (étape 3).
      billed: consumptionBilled + allocated,
      consumptionBilled,
      allocated,
      ownerAmount,
      carriedOut: Number(r.carried_out),
      collected,
      // Ce qui reste dehors SUR LE MOIS. Peut être négatif quand les locataires règlent des
      // factures de mois antérieurs : c'est juste, et c'est pour cela que le solde cumulé existe.
      outstanding: advanced - collected - ownerAmount,
      managedMeters: Number(r.managed_meters),
      subMeters: Number(r.sub_meters),
      settledMeters: Number(r.settled_meters),
      registered: {
        total: Number(r.registered_meters),
        checked: Number(r.checks_done),
        trouble: Number(r.checks_trouble),
        amountDue: Number(r.checks_amount_due),
      },
    };
  });

  const sum = (key) => properties.reduce((acc, p) => acc + p[key], 0);
  return {
    month,
    filters: { utilityType, propertyId },
    properties,
    totals: {
      advanced: sum('advanced'),
      advancedUnpaid: sum('advancedUnpaid'),
      billed: sum('billed'),
      consumptionBilled: sum('consumptionBilled'),
      allocated: sum('allocated'),
      ownerAmount: sum('ownerAmount'),
      carriedOut: sum('carriedOut'),
      collected: sum('collected'),
      outstanding: sum('outstanding'),
      registeredTrouble: properties.reduce((acc, p) => acc + p.registered.trouble, 0),
      registeredAmountDue: properties.reduce((acc, p) => acc + p.registered.amountDue, 0),
    },
  };
}

// ────────────────────────────────────────────────────────────────────────
// Solde cumulé d'un bien
// ────────────────────────────────────────────────────────────────────────

/**
 * Le solde d'un bien depuis toujours : ce que l'entreprise a sorti, ce qu'elle a récupéré, ce qui
 * reste dehors. Sans borne de mois — c'est précisément la question « où en est-on sur ce bien ? »,
 * qui ne se pose jamais sur un seul mois.
 */
async function getPropertyBalance(db, tenantId, propertyId, utilityType = null) {
  const fluidInvoice = utilityType ? 'AND im.utility_type = :utilityType' : '';
  const fluidMeter = utilityType
    ? 'AND EXISTS (SELECT 1 FROM utility_meters fm WHERE fm.id = r.meter_id AND fm.utility_type = :utilityType)'
    : '';
  const fluidSettlement = utilityType ? 'AND sm.utility_type = :utilityType' : '';
  const params = { tenantId, propertyId, utilityType };

  const [[row]] = await db.query(
    `SELECT
       (SELECT COALESCE(SUM(i.amount), 0) FROM utility_meter_invoices i
        JOIN utility_meters im ON im.id = i.meter_id
        WHERE i.property_id = :propertyId ${fluidInvoice}) AS advanced,
       (SELECT COALESCE(SUM(r.amount), 0) FROM utility_meter_readings r
        WHERE r.property_id = :propertyId ${fluidMeter}) AS consumption_billed,
       (SELECT COALESCE(SUM(s.allocated), 0) FROM utility_meter_settlements s
        JOIN utility_meters sm ON sm.id = s.meter_id
        WHERE s.property_id = :propertyId ${fluidSettlement}) AS allocated,
       (SELECT COALESCE(SUM(s.owner_amount), 0) FROM utility_meter_settlements s
        JOIN utility_meters sm ON sm.id = s.meter_id
        WHERE s.property_id = :propertyId ${fluidSettlement}) AS owner_amount,
       (SELECT COALESCE(SUM(pay.amount), 0) FROM utility_payments pay
        JOIN utility_charges ch ON ch.id = pay.charge_id AND ch.deleted_at IS NULL
        JOIN utility_meter_readings r ON r.charge_id = ch.id
        WHERE r.property_id = :propertyId ${fluidMeter}) AS collected,
       (SELECT COALESCE(SUM(ch.amount - COALESCE(pt.paid_total, 0)), 0)
        FROM utility_meter_readings r
        JOIN utility_charges ch ON ch.id = r.charge_id AND ch.deleted_at IS NULL
        LEFT JOIN (SELECT charge_id, SUM(amount) AS paid_total FROM utility_payments GROUP BY charge_id) pt
               ON pt.charge_id = ch.id
        WHERE r.property_id = :propertyId ${fluidMeter}) AS unpaid_by_renters
     FROM dual`,
    params,
  );

  // Le report EN COURS, et non la somme de tous les reports : chaque clôture reprend celui de la
  // précédente, les additionner compterait le même argent autant de fois qu'il y a eu de mois.
  const [carryRows] = await db.query(
    `SELECT s.carried_out FROM utility_meter_settlements s
     JOIN (SELECT meter_id, MAX(period_month) AS m FROM utility_meter_settlements
           WHERE property_id = :propertyId GROUP BY meter_id) last
       ON last.meter_id = s.meter_id AND last.m = s.period_month
     JOIN utility_meters sm ON sm.id = s.meter_id
     WHERE s.tenant_id = :tenantId ${fluidSettlement}`,
    params,
  );
  const carried = carryRows.reduce((acc, r) => acc + Number(r.carried_out), 0);

  const advanced = Number(row.advanced);
  const collected = Number(row.collected);
  const ownerAmount = Number(row.owner_amount);
  return {
    advanced,
    consumptionBilled: Number(row.consumption_billed),
    allocated: Number(row.allocated),
    billed: Number(row.consumption_billed) + Number(row.allocated),
    ownerAmount,
    collected,
    unpaidByRenters: Number(row.unpaid_by_renters),
    carried,
    // La seule ligne qui compte vraiment : ce que l'entreprise a sorti et pas encore revu.
    outstanding: advanced - collected - ownerAmount,
  };
}

// ────────────────────────────────────────────────────────────────────────
// Détail d'un bien : bien > unité > compteur
// ────────────────────────────────────────────────────────────────────────

/**
 * Le détail d'un bien pour un mois, rangé comme on le lit : le bien, puis ses unités, puis les
 * compteurs de chaque unité. Les compteurs sans unité (parties communes) forment une entrée à part,
 * en tête — c'est presque toujours le compteur principal, celui qui porte la facture de la régie.
 */
async function getPropertyRecap(tenantId, scopeAgentId, propertyId, monthInput, filters = {}) {
  const month = assertMonth(monthInput);
  const { utilityType } = normalizeFilters(filters);
  const property = await loadProperty(pool, tenantId, propertyId, scopeAgentId);
  const fluidFilter = utilityType ? 'AND m.utility_type = :utilityType' : '';
  const params = { tenantId, propertyId, month, utilityType };

  const [meters] = await pool.query(
    `SELECT m.id, m.unit_id, m.utility_type, m.kind, m.payment_mode, m.billing_owner, m.parent_meter_id,
            m.meter_number, m.unit_price,
            u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            al.id AS active_lease_id, rt.first_name, rt.last_name
     FROM utility_meters m
     LEFT JOIN property_units u ON u.id = m.unit_id
     LEFT JOIN leases al ON al.unit_id = m.unit_id AND al.tenant_id = m.tenant_id AND al.status = 'active'
     LEFT JOIN renters rt ON rt.id = al.renter_id
     WHERE m.tenant_id = :tenantId AND m.property_id = :propertyId AND m.status = 'actif' ${fluidFilter}
     ORDER BY u.code IS NOT NULL, u.code, m.utility_type, m.kind, m.id`,
    params,
  );

  const [invoices] = await pool.query(
    `SELECT i.meter_id, i.doc_type, i.amount, i.status, i.invoice_number
     FROM utility_meter_invoices i WHERE i.property_id = :propertyId AND i.period_month = :month`,
    params,
  );
  const [readings] = await pool.query(
    `SELECT r.meter_id, r.consumption, r.amount, r.unit_price, r.charge_id,
            ch.status AS charge_status, ch.amount AS charge_amount, ch.loss_share_amount,
            COALESCE(pt.paid_total, 0) AS charge_paid
     FROM utility_meter_readings r
     LEFT JOIN utility_charges ch ON ch.id = r.charge_id AND ch.deleted_at IS NULL
     LEFT JOIN (SELECT charge_id, SUM(amount) AS paid_total FROM utility_payments GROUP BY charge_id) pt
            ON pt.charge_id = ch.id
     WHERE r.property_id = :propertyId AND r.period_month = :month`,
    params,
  );
  const [settlements] = await pool.query(
    `SELECT s.meter_id, s.variance, s.treatment, s.bearer, s.split, s.allocated, s.owner_amount, s.carried_out
     FROM utility_meter_settlements s WHERE s.property_id = :propertyId AND s.period_month = :month`,
    params,
  );
  const [checks] = await pool.query(
    `SELECT c.meter_id, c.status, c.amount_due, c.checked_on
     FROM utility_meter_checks c WHERE c.property_id = :propertyId AND c.period_month = :month`,
    params,
  );

  const meterLine = (m) => {
    const invoice = invoices.filter((i) => i.meter_id === m.id);
    const reading = readings.find((r) => r.meter_id === m.id) ?? null;
    const settlement = settlements.find((s) => s.meter_id === m.id) ?? null;
    const check = checks.find((c) => c.meter_id === m.id) ?? null;
    return {
      meterId: m.id,
      utilityType: m.utility_type,
      utilityLabel: utilityLabel(m.utility_type),
      kind: m.kind,
      managed: m.kind === 'decompteur' ? true : m.billing_owner === 'entreprise',
      paymentMode: m.payment_mode ?? null,
      meterNumber: m.meter_number ?? null,
      unitPrice: m.unit_price == null ? null : Number(m.unit_price),
      parentMeterId: m.parent_meter_id ?? null,
      advanced: invoice.reduce((acc, i) => acc + Number(i.amount), 0),
      invoiceStatus: invoice.length === 0 ? null : invoice.every((i) => i.status === 'payee') ? 'payee' : 'a_payer',
      reading: reading
        ? {
            consumption: Number(reading.consumption),
            amount: Number(reading.amount),
            unitPrice: Number(reading.unit_price),
            chargeId: reading.charge_id ?? null,
            chargeStatus: reading.charge_status ?? null,
            chargeAmount: reading.charge_amount == null ? null : Number(reading.charge_amount),
            lossShare: reading.loss_share_amount == null ? 0 : Number(reading.loss_share_amount),
            paid: Number(reading.charge_paid),
          }
        : null,
      settlement: settlement
        ? {
            variance: Number(settlement.variance),
            treatment: settlement.treatment,
            bearer: settlement.bearer ?? null,
            split: settlement.split ?? null,
            allocated: Number(settlement.allocated),
            ownerAmount: Number(settlement.owner_amount),
            carriedOut: Number(settlement.carried_out),
          }
        : null,
      check: check
        ? {
            status: check.status,
            statusLabel: checkStatusLabel(check.status),
            amountDue: check.amount_due == null ? null : Number(check.amount_due),
            checkedOn: isoDate(check.checked_on),
          }
        : null,
    };
  };

  // Regroupement par unité, les parties communes en tête (clé `null`).
  const groups = new Map();
  for (const m of meters) {
    const key = m.unit_id ?? 0;
    if (!groups.has(key)) {
      groups.set(key, {
        unitId: m.unit_id ?? null,
        unitCode: m.unit_code ?? null,
        unitDesignation: m.unit_designation_custom || m.unit_designation || null,
        leaseId: m.active_lease_id ?? null,
        renterName: m.first_name ? `${m.first_name} ${m.last_name}` : null,
        meters: [],
      });
    }
    groups.get(key).meters.push(meterLine(m));
  }
  const units = [...groups.values()].sort((a, b) => (a.unitId === null ? -1 : b.unitId === null ? 1 : 0));

  return {
    month,
    property: { id: property.id, code: property.code, address: property.address },
    units,
    balance: await getPropertyBalance(pool, tenantId, propertyId, utilityType),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Listes du parc, un compteur par ligne
// ────────────────────────────────────────────────────────────────────────

/**
 * Tous les compteurs GÉRÉS du parc avec leur état du mois : ce qui a été avancé, ce qui a été
 * récupéré, et si le mois est clôturé. C'est l'onglet « Compteurs gérés » — la vue qui répond à
 * « où en est chaque compteur ? » quand on ne part pas d'un bien précis.
 */
async function listManagedMeters(tenantId, scopeAgentId, monthInput, filters = {}) {
  const month = assertMonth(monthInput);
  const { utilityType, propertyId } = normalizeFilters(filters);
  const scopeFilter = scopeAgentId != null ? 'AND p.agent_id = :scopeAgentId' : '';
  const propertyFilter = propertyId != null ? 'AND p.id = :propertyId' : '';
  const fluidFilter = utilityType ? 'AND m.utility_type = :utilityType' : '';

  const [rows] = await pool.query(
    `SELECT m.id, m.utility_type, m.payment_mode, m.meter_number, m.unit_id,
            p.id AS property_id, p.code AS property_code,
            u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            (SELECT COALESCE(SUM(i.amount), 0) FROM utility_meter_invoices i
             WHERE i.meter_id = m.id AND i.period_month = :month) AS advanced,
            (SELECT COUNT(*) FROM utility_meter_invoices i
             WHERE i.meter_id = m.id AND i.period_month = :month AND i.status = 'a_payer') AS invoices_to_pay,
            (SELECT COUNT(*) FROM utility_meters sub
             WHERE sub.parent_meter_id = m.id AND sub.status = 'actif') AS sub_meters,
            (SELECT COUNT(*) FROM utility_meters sub
             WHERE sub.parent_meter_id = m.id AND sub.status = 'actif'
               AND NOT EXISTS (SELECT 1 FROM utility_meter_readings r
                               WHERE r.meter_id = sub.id AND r.period_month >= :month)) AS readings_missing,
            (SELECT COALESCE(SUM(r.amount), 0) FROM utility_meter_readings r
             JOIN utility_meters sub ON sub.id = r.meter_id
             WHERE sub.parent_meter_id = m.id AND r.period_month = :month) AS recovered,
            s.id AS settlement_id, s.variance, s.treatment, s.bearer, s.allocated, s.owner_amount, s.carried_out
     FROM utility_meters m
     JOIN properties p ON p.id = m.property_id
     LEFT JOIN property_units u ON u.id = m.unit_id
     LEFT JOIN utility_meter_settlements s ON s.meter_id = m.id AND s.period_month = :month
     WHERE m.tenant_id = :tenantId AND m.status = 'actif'
       AND m.kind = 'compteur' AND m.billing_owner = 'entreprise'
       ${scopeFilter} ${propertyFilter} ${fluidFilter}
     ORDER BY p.code, m.utility_type, m.id`,
    { tenantId, month, scopeAgentId, propertyId, utilityType },
  );

  const meters = rows.map((r) => {
    const advanced = Number(r.advanced);
    const recovered = Number(r.recovered);
    const readingsMissing = Number(r.readings_missing);
    const invoicesToPay = Number(r.invoices_to_pay);
    return {
      meterId: r.id,
      propertyId: r.property_id,
      propertyCode: r.property_code,
      unitId: r.unit_id ?? null,
      unitCode: r.unit_code ?? null,
      unitDesignation: r.unit_designation_custom || r.unit_designation || null,
      utilityType: r.utility_type,
      utilityLabel: utilityLabel(r.utility_type),
      paymentMode: r.payment_mode ?? null,
      meterNumber: r.meter_number ?? null,
      subMeters: Number(r.sub_meters),
      advanced,
      recovered,
      invoicesToPay,
      readingsMissing,
      settled: r.settlement_id != null,
      settlement: r.settlement_id != null
        ? {
            variance: Number(r.variance),
            treatment: r.treatment,
            bearer: r.bearer ?? null,
            allocated: Number(r.allocated),
            ownerAmount: Number(r.owner_amount),
            carriedOut: Number(r.carried_out),
          }
        : null,
      // L'état lisible, celui sur lequel on filtre : ce qui bloque d'abord, puis ce qui reste à
      // faire, et enfin « rien ce mois-ci » — un compteur à carte sans recharge ni relevé n'a rien
      // à clôturer, et l'afficher « à clôturer » enverrait chercher un travail qui n'existe pas.
      state: r.settlement_id != null
        ? 'cloture'
        : invoicesToPay > 0
          ? 'a_regler'
          : advanced === 0 && r.payment_mode === 'postpaye'
            ? 'facture_manquante'
            : readingsMissing > 0
              ? 'releves_manquants'
              : advanced === 0 && recovered === 0
                ? 'inactif'
                : 'a_cloturer',
    };
  });

  const state = typeof filters.state === 'string' && filters.state !== 'tous' ? filters.state : null;
  return {
    month,
    filters: { utilityType, propertyId, state },
    meters: state ? meters.filter((m) => m.state === state) : meters,
  };
}

/**
 * Tous les compteurs ENREGISTRÉS du parc avec leur vérification du mois (étape 4). Un compteur pas
 * encore vérifié sort avec `check: null` et l'état `non_verifie` : c'est sur cet état qu'on filtre
 * pour savoir qui reste à voir pendant la tournée.
 */
async function listRegisteredMeters(tenantId, scopeAgentId, monthInput, filters = {}) {
  const month = assertMonth(monthInput);
  const { utilityType, propertyId } = normalizeFilters(filters);
  const scopeFilter = scopeAgentId != null ? 'AND p.agent_id = :scopeAgentId' : '';
  const propertyFilter = propertyId != null ? 'AND p.id = :propertyId' : '';
  const fluidFilter = utilityType ? 'AND m.utility_type = :utilityType' : '';

  const [rows] = await pool.query(
    `SELECT m.id, m.utility_type, m.meter_number, m.unit_id,
            p.id AS property_id, p.code AS property_code,
            u.code AS unit_code, u.designation AS unit_designation, u.designation_custom AS unit_designation_custom,
            rt.first_name, rt.last_name,
            c.id AS check_id, c.status AS check_status, c.amount_due, c.checked_on, c.notes,
            prev.period_month AS last_month, prev.status AS last_status, prev.amount_due AS last_amount_due
     FROM utility_meters m
     JOIN properties p ON p.id = m.property_id
     LEFT JOIN property_units u ON u.id = m.unit_id
     LEFT JOIN leases al ON al.unit_id = m.unit_id AND al.tenant_id = m.tenant_id AND al.status = 'active'
     LEFT JOIN renters rt ON rt.id = al.renter_id
     LEFT JOIN utility_meter_checks c ON c.meter_id = m.id AND c.period_month = :month
     LEFT JOIN (
       SELECT c2.meter_id, c2.period_month, c2.status, c2.amount_due
       FROM utility_meter_checks c2
       JOIN (SELECT meter_id, MAX(period_month) AS m FROM utility_meter_checks
             WHERE period_month < :month GROUP BY meter_id) last
         ON last.meter_id = c2.meter_id AND last.m = c2.period_month
     ) prev ON prev.meter_id = m.id
     WHERE m.tenant_id = :tenantId AND m.status = 'actif'
       AND m.kind = 'compteur' AND m.billing_owner = 'locataire'
       ${scopeFilter} ${propertyFilter} ${fluidFilter}
     ORDER BY p.code, u.code, m.utility_type, m.id`,
    { tenantId, month, scopeAgentId, propertyId, utilityType },
  );

  const meters = rows.map((r) => ({
    meterId: r.id,
    propertyId: r.property_id,
    propertyCode: r.property_code,
    unitId: r.unit_id ?? null,
    unitCode: r.unit_code ?? null,
    unitDesignation: r.unit_designation_custom || r.unit_designation || null,
    renterName: r.first_name ? `${r.first_name} ${r.last_name}` : null,
    utilityType: r.utility_type,
    utilityLabel: utilityLabel(r.utility_type),
    meterNumber: r.meter_number ?? null,
    check: r.check_id
      ? {
          status: r.check_status,
          statusLabel: checkStatusLabel(r.check_status),
          amountDue: r.amount_due == null ? null : Number(r.amount_due),
          checkedOn: isoDate(r.checked_on),
          notes: r.notes ?? null,
        }
      : null,
    lastKnown: r.last_month
      ? {
          periodMonth: r.last_month,
          status: r.last_status,
          statusLabel: checkStatusLabel(r.last_status),
          amountDue: r.last_amount_due == null ? null : Number(r.last_amount_due),
        }
      : null,
    state: r.check_id ? r.check_status : 'non_verifie',
  }));

  const state = typeof filters.state === 'string' && filters.state !== 'tous' ? filters.state : null;
  return {
    month,
    filters: { utilityType, propertyId, state },
    meters: state ? meters.filter((m) => m.state === state) : meters,
    counts: {
      total: meters.length,
      aJour: meters.filter((m) => m.state === 'a_jour').length,
      impaye: meters.filter((m) => m.state === 'impaye').length,
      coupe: meters.filter((m) => m.state === 'coupe').length,
      nonVerifie: meters.filter((m) => m.state === 'non_verifie').length,
      amountDue: meters.reduce((acc, m) => acc + (m.check?.amountDue ?? 0), 0),
    },
  };
}

module.exports = {
  listManagedMeters,
  listRegisteredMeters,
  getMonthlyRecap,
  getPropertyRecap,
  getPropertyBalance,
  normalizeFilters,
};
