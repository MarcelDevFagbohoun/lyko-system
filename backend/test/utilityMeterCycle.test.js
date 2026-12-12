'use strict';

/**
 * Charges locatives, étape 2/5 : le cycle mensuel des compteurs gérés (spécification du 2026-12-07).
 *
 * Ce que ces tests protègent, dans l'ordre d'importance :
 *   1. une facture de régie réglée devient une dépense DU BIEN, avec la règle comptable de l'avance
 *      récupérable (4674) — jamais celle qui amputerait le reversement du propriétaire ;
 *   2. un relevé de décompteur crée exactement une facture locataire dans le socle existant ;
 *   3. aucune consommation ne peut être comptée deux fois (index repris du serveur, un seul relevé
 *      par mois, une seule facture de régie par mois, pas de doublon avec l'ancien cycle).
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const path = require('path');

const { pool, closePool } = require('../src/config/db');
const meters = require('../src/services/utilityMeters');
const cycle = require('../src/services/utilityMeterCycle');
const { runUtilityMeterCycleJob, isConfiguredDay } = require('../src/jobs/utilityMeterCycleJob');
const { createFixture, teardown } = require('./gl/fixtures');

let fx;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7);
const num = () => `C${Date.now()}${(seq += 1)}`;

const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

/** Un compteur géré postpayé sur le bien (parties communes) + son décompteur sur l'unité louée. */
async function buildManagedTree({ paymentMode = 'postpaye', unitPrice = 150 } = {}) {
  const parent = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'compteur', paymentMode, billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata',
  });
  const sub = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'decompteur', unitId: fx.unitId, parentMeterId: parent.id,
    unitPrice, meterNumber: num(), startIndex: 1000, startIndexDate: '2026-01-01',
  });
  return { parent, sub };
}

const clean = async () => {
  const p = { t: fx.tenantId };
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_invoices WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', p);
  await pool.query('DELETE el FROM gl_entry_lines el JOIN gl_entries e ON e.id = el.entry_id WHERE e.tenant_id = :t', p);
  await pool.query('DELETE FROM gl_entries WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM expenses WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM gl_notifications WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM accounting_periods WHERE tenant_id = :t', p);
};

before(async () => {
  fx = await createFixture();
  // `createFixture` seed le plan comptable mais n'active PAS le module : sans cela, aucune écriture
  // ne serait générée et le test central (la règle de l'avance récupérable) ne vérifierait rien.
  await pool.query('UPDATE tenants SET gl_module_enabled = 1 WHERE id = :t', { t: fx.tenantId });
});
beforeEach(clean);
after(async () => {
  await clean();
  await teardown(fx.tenantId);
  await closePool();
});

// ── Factures de la régie et recharges ────────────────────────────────────

test('facture de la régie — une seule par compteur et par mois', async () => {
  const { parent } = await buildManagedTree();
  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, {
    periodMonth: month, amount: 120000, indexStart: 0, indexEnd: 800, invoiceNumber: 'F-1',
  });
  assert.equal(invoice.docType, 'facture', 'un compteur postpayé reçoit une facture');
  assert.equal(invoice.status, 'a_payer');
  assert.equal(invoice.billedConsumption, 800, 'la consommation facturée est déduite des index');

  await rejectsWith(
    cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 5000 }),
    /déjà enregistrée/,
    409,
  );
});

test('compteur à carte — autant de recharges que nécessaire dans le mois', async () => {
  const { parent } = await buildManagedTree({ paymentMode: 'carte' });
  const first = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 10000 });
  const second = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 15000 });
  assert.equal(first.docType, 'recharge');
  assert.equal(second.docType, 'recharge');
  const view = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, month);
  assert.equal(view.groups[0].advanced, 25000, 'les deux recharges s’additionnent');
  assert.equal(view.groups[0].todo.invoiceMissing, false, 'une carte n’attend pas de facture mensuelle');
});

test('facture — refusée sur un décompteur et sur un compteur payé par le locataire', async () => {
  const { sub } = await buildManagedTree();
  await rejectsWith(
    cycle.recordInvoice(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, amount: 1000 }),
    /compteur parent/,
    400,
  );
  const registered = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'locataire',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
  });
  await rejectsWith(
    cycle.recordInvoice(fx.tenantId, fx.dgId, null, registered.id, { periodMonth: month, amount: 1000 }),
    /payé par le locataire/,
    400,
  );
});

test('facture — index de fin inférieur à l’index de début refusé', async () => {
  const { parent } = await buildManagedTree();
  await rejectsWith(
    cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 1000, indexStart: 900, indexEnd: 800 }),
    /inférieur/,
    400,
  );
});

test('règlement — crée une dépense DU BIEN avec la règle de l’avance récupérable (4674)', async () => {
  const { parent } = await buildManagedTree();
  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, {
    periodMonth: month, amount: 120000, invoiceNumber: 'F-42',
  });
  const paid = await cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'virement', paidAt: today });
  assert.equal(paid.status, 'payee');
  assert.ok(paid.expenseId, 'la dépense du bien est créée et rattachée');

  const [[expense]] = await pool.query('SELECT * FROM expenses WHERE id = :id', { id: paid.expenseId });
  assert.equal(expense.category, 'charges_locatives');
  assert.equal(Number(expense.property_id), fx.propertyId, 'imputée au bien');
  assert.equal(Number(expense.amount), 120000);
  assert.equal(expense.payment_status, 'paid');

  // Le cœur du test : l'écriture comptable débite l'avance récupérable, PAS le compte du propriétaire
  // (4671) — sinon son reversement serait amputé d'une facture que les locataires remboursent.
  const [lines] = await pool.query(
    `SELECT a.code, el.side, el.amount FROM gl_entries e
     JOIN gl_entry_lines el ON el.entry_id = e.id
     JOIN gl_accounts a ON a.id = el.account_id
     WHERE e.tenant_id = :t AND e.source_table = 'expenses' AND e.source_id = :id
     ORDER BY el.id`,
    { t: fx.tenantId, id: paid.expenseId },
  );
  const debits = lines.filter((l) => l.side === 'debit').map((l) => l.code);
  assert.deepEqual(debits, ['4674'], `débits trouvés : ${JSON.stringify(lines)}`);
  assert.ok(!lines.some((l) => l.code === '4671'), 'le compte du propriétaire n’est jamais touché');
});

test('règlement — rejoué, il ne crée pas une seconde dépense', async () => {
  const { parent } = await buildManagedTree();
  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 50000 });
  await cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'especes', paidAt: today });
  await rejectsWith(
    cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'especes', paidAt: today }),
    /déjà réglée/,
    409,
  );
  const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE tenant_id = :t', { t: fx.tenantId });
  assert.equal(Number(count.n), 1);
});

test('règlement impossible — la facture reste « à payer », rien n’est marqué réglé à vide', async () => {
  const { parent } = await buildManagedTree();
  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 50000 });
  // Mois comptable clôturé : `assertPeriodOpenLocked` refuse l'écriture DANS la transaction de
  // `createExpense`, après que la facture a été réservée — c'est exactement la fenêtre à couvrir.
  // (Le refus en amont, `assertPeriodOpen`, est volontairement contourné ici en fermant la période
  // juste après l'avoir vérifiée : on insère la clôture puis on règle.)
  await pool.query(
    `INSERT INTO accounting_periods (tenant_id, period, period_start, period_end, closed_by)
     VALUES (:t, :period, :start, :end, :by)`,
    { t: fx.tenantId, period: month, start: cycle.monthBounds(month).start, end: cycle.monthBounds(month).end, by: fx.dgId },
  );
  try {
    await assert.rejects(
      cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'especes', paidAt: today }),
    );
  } finally {
    await pool.query('DELETE FROM accounting_periods WHERE tenant_id = :t', { t: fx.tenantId });
  }
  const [[row]] = await pool.query('SELECT status, paid_at, expense_id FROM utility_meter_invoices WHERE id = :id', { id: invoice.id });
  assert.equal(row.status, 'a_payer', 'la réservation est bien annulée');
  assert.equal(row.paid_at, null);
  assert.equal(row.expense_id, null);
  const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM expenses WHERE tenant_id = :t', { t: fx.tenantId });
  assert.equal(Number(count.n), 0, 'aucune dépense orpheline');
});

test('suppression d’une facture — refusée une fois réglée', async () => {
  const { parent } = await buildManagedTree();
  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 7000 });
  await cycle.deleteInvoice(fx.tenantId, null, invoice.id);
  const second = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 7000 });
  await cycle.payInvoice(fx.tenantId, fx.dgId, null, second.id, { paymentMethod: 'especes', paidAt: today });
  await rejectsWith(cycle.deleteInvoice(fx.tenantId, null, second.id), /réglée/, 409);
});

// ── Relevés des décompteurs ──────────────────────────────────────────────

test('relevé — crée exactement une facture locataire dans le socle existant', async () => {
  const { sub } = await buildManagedTree({ unitPrice: 150 });
  const reading = await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1120 });
  assert.equal(reading.indexStart, 1000, 'reprend l’index de départ du compteur');
  assert.equal(reading.consumption, 120);
  assert.equal(reading.amount, 18000, '120 kWh × 150 FCFA');
  assert.ok(reading.chargeId, 'la facture locataire est créée');

  const [charges] = await pool.query('SELECT * FROM utility_charges WHERE tenant_id = :t AND deleted_at IS NULL', { t: fx.tenantId });
  assert.equal(charges.length, 1);
  assert.equal(Number(charges[0].lease_id), fx.leaseId);
  assert.equal(Number(charges[0].amount), 18000);
  assert.equal(charges[0].status, 'impayee', 'dû tout de suite par le locataire');
  assert.equal(Number(charges[0].reading_start), 1000);
  assert.equal(Number(charges[0].reading_end), 1120);
});

test('relevé suivant — repart de l’index de fin du précédent, sans trou ni doublon', async () => {
  const { sub } = await buildManagedTree();
  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-10', indexEnd: 1100 });
  const context = await cycle.getReadingContext(fx.tenantId, null, sub.id, '2026-11');
  assert.equal(context.indexStart, 1100);
  assert.equal(context.lastMonth, '2026-10');
  assert.equal(context.alreadyRecorded, false);

  const second = await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-11', indexEnd: 1150 });
  assert.equal(second.indexStart, 1100);
  assert.equal(second.consumption, 50);
});

test('relevé — refusé sur un mois ANTÉRIEUR à un relevé existant (la chaîne des index resterait fausse)', async () => {
  const { sub } = await buildManagedTree();
  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-10', indexEnd: 1100 });
  await rejectsWith(
    cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-09', indexEnd: 1050 }),
    /déjà relevé pour 2026-10/,
    409,
  );
  const context = await cycle.getReadingContext(fx.tenantId, null, sub.id, '2026-09');
  assert.equal(context.blockedByLaterReading, '2026-10', "l'écran peut le dire avant de laisser saisir");

  // Et ce décompteur ne compte plus comme « à relever » pour septembre.
  const view = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, '2026-09');
  assert.equal(view.groups[0].todo.missingReadings.length, 0);
  const todo = await cycle.getMonthTodo(fx.tenantId, null, '2026-09');
  assert.equal(todo.properties.find((p) => p.propertyId === fx.propertyId)?.readingsMissing ?? 0, 0);
});

test('relevé — un index qui recule est refusé, avec la piste du changement de compteur', async () => {
  const { sub } = await buildManagedTree();
  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-10', indexEnd: 1100 });
  await rejectsWith(
    cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-11', indexEnd: 900 }),
    /Changer le compteur/,
    400,
  );
});

test('relevé — un seul par décompteur et par mois', async () => {
  const { sub } = await buildManagedTree();
  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1100 });
  await rejectsWith(
    cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1200 }),
    /déjà relevé pour/,
    409,
  );
  // Le même mois est refusé par le service ci-dessus ; la clé unique `uq_mr_meter_month` reste le
  // filet de sécurité pour deux envois RÉELLEMENT simultanés, que ce test ne peut pas provoquer.
  const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM utility_meter_readings WHERE meter_id = :id', { id: sub.id });
  assert.equal(Number(count.n), 1);
});

test('relevé — pas de second facture là où l’ancien cycle en a déjà posé une pour ce mois', async () => {
  const { sub } = await buildManagedTree();
  const bounds = cycle.monthBounds(month);
  await pool.query(
    `INSERT INTO utility_charges
       (tenant_id, lease_id, utility_type, period_start, period_end, reading_start, reading_end, unit_price, amount, billed_at, recorded_by)
     VALUES (:t, :lease, 'sbee', :start, :end, 0, 10, 150, 1500, :billedAt, :by)`,
    { t: fx.tenantId, lease: fx.leaseId, start: bounds.start, end: bounds.end, billedAt: today, by: fx.dgId },
  );
  await rejectsWith(
    cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1100 }),
    /existe déjà/,
    409,
  );
  const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM utility_meter_readings WHERE tenant_id = :t', { t: fx.tenantId });
  assert.equal(Number(count.n), 0, 'rien n’est enregistré quand la facture est refusée');
});

test('relevé d’une unité vide — conservé pour l’écart, sans facture', async () => {
  const { sub } = await buildManagedTree();
  await pool.query("UPDATE leases SET status = 'ended' WHERE id = :id", { id: fx.leaseId });
  try {
    const reading = await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1100 });
    assert.equal(reading.chargeId, null);
    assert.equal(reading.amount, 15000, 'le montant reste calculé : il compte dans l’écart du compteur parent');
    const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
    assert.equal(Number(count.n), 0);
  } finally {
    await pool.query("UPDATE leases SET status = 'active' WHERE id = :id", { id: fx.leaseId });
  }
});

test('relevé — refusé sur un compteur (seuls les décompteurs se relèvent)', async () => {
  const { parent } = await buildManagedTree();
  await rejectsWith(
    cycle.recordReading(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, indexEnd: 10 }),
    /décompteurs se relèvent/,
    400,
  );
});

test('suppression d’un relevé — emporte sa facture impayée, refusée si un règlement est arrivé', async () => {
  const { sub } = await buildManagedTree();
  const reading = await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1100 });
  await pool.query(
    'INSERT INTO utility_payments (tenant_id, charge_id, amount, paid_at, payment_method, recorded_by) VALUES (:t, :charge, 500, :at, :method, :by)',
    { t: fx.tenantId, charge: reading.chargeId, at: today, method: 'especes', by: fx.dgId },
  );
  await rejectsWith(cycle.deleteReading(fx.tenantId, fx.dgId, null, reading.id, null), /règlement/, 409);

  await pool.query('DELETE FROM utility_payments WHERE charge_id = :id', { id: reading.chargeId });
  const result = await cycle.deleteReading(fx.tenantId, fx.dgId, null, reading.id, 'erreur de saisie');
  assert.equal(result.chargeDeleted, true);
  const [[charge]] = await pool.query('SELECT deleted_at FROM utility_charges WHERE id = :id', { id: reading.chargeId });
  assert.ok(charge.deleted_at, 'suppression logique : la trace reste');
});

test('suppression d’un relevé — refusée si un relevé plus récent existe (l’index suivant est figé)', async () => {
  const { sub } = await buildManagedTree();
  const first = await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-09', indexEnd: 1050 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: '2026-10', indexEnd: 1080 });
  await rejectsWith(cycle.deleteReading(fx.tenantId, fx.dgId, null, first.id, null), /plus récent/, 409);
});

// ── Vue du mois et rappels ───────────────────────────────────────────────

test('vue du mois — écart calculé seulement quand facture ET relevés sont là', async () => {
  const { parent, sub } = await buildManagedTree({ unitPrice: 150 });

  let view = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, month);
  assert.equal(view.groups.length, 1);
  assert.equal(view.groups[0].subMeters.length, 1);
  assert.equal(view.groups[0].variance, null, 'sans facture, aucun écart affichable');
  assert.equal(view.groups[0].todo.invoiceMissing, true);
  assert.equal(view.groups[0].todo.missingReadings.length, 1);

  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 20000 });
  view = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, month);
  assert.equal(view.groups[0].variance, null, 'un relevé manque encore');

  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1100 });
  view = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, month);
  assert.equal(view.groups[0].advanced, 20000);
  assert.equal(view.groups[0].recovered, 15000);
  assert.equal(view.groups[0].variance, 5000, 'avancé − récupéré');
  assert.equal(view.totals.readingsMissing, 0);
});

test('À faire — un bien n’apparaît que s’il lui reste quelque chose à faire', async () => {
  const { parent, sub } = await buildManagedTree();
  let todo = await cycle.getMonthTodo(fx.tenantId, null, month);
  const line = todo.properties.find((p) => p.propertyId === fx.propertyId);
  assert.ok(line, 'le bien est listé : facture et relevé manquent');
  assert.equal(line.invoicesMissing, 1);
  assert.equal(line.readingsMissing, 1);

  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 20000 });
  await cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'especes', paidAt: today });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, indexEnd: 1100 });
  todo = await cycle.getMonthTodo(fx.tenantId, null, month);
  assert.equal(todo.properties.find((p) => p.propertyId === fx.propertyId), undefined, 'plus rien à faire : le bien sort de la liste');
});

test('portée agent — un compteur hors portefeuille reste invisible (404, jamais 403)', async () => {
  const { parent } = await buildManagedTree();
  const [other] = await pool.query(
    "INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash) VALUES (:t, 'agent', 'Agent', 'Autre', :phone, 'x')",
    { t: fx.tenantId, phone: `09${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  await rejectsWith(
    cycle.recordInvoice(fx.tenantId, fx.dgId, other.insertId, parent.id, { periodMonth: month, amount: 1000 }),
    /Bien introuvable/,
    404,
  );
  await pool.query('DELETE FROM users WHERE id = :id', { id: other.insertId });
});

test('jour configuré — 0 et un jour trop grand tombent tous deux le dernier jour du mois', () => {
  assert.equal(isConfiguredDay(25, '2026-12-25'), true);
  assert.equal(isConfiguredDay(25, '2026-12-24'), false);
  assert.equal(isConfiguredDay(0, '2026-12-31'), true, '0 = dernier jour du mois');
  assert.equal(isConfiguredDay(0, '2026-12-30'), false);
  assert.equal(isConfiguredDay(31, '2026-11-30'), true, 'un 31 réglé dans un mois de 30 jours ne saute pas');
});

test('rappels — envoyés le jour configuré, une seule fois, et seulement s’il reste à faire', async () => {
  await buildManagedTree();
  await pool.query('UPDATE tenants SET utility_invoice_day = :day, utility_reading_day = :day WHERE id = :t', {
    day: Number(today.slice(8, 10)),
    t: fx.tenantId,
  });

  await runUtilityMeterCycleJob({ tenantIds: [fx.tenantId], today });
  let [rows] = await pool.query(
    "SELECT type FROM gl_notifications WHERE tenant_id = :t AND type IN ('utility_invoice_day', 'utility_reading_day') ORDER BY type",
    { t: fx.tenantId },
  );
  assert.deepEqual(rows.map((r) => r.type), ['utility_invoice_day', 'utility_reading_day']);

  // Rejoué le même jour (redémarrage du serveur) : rien de plus.
  await runUtilityMeterCycleJob({ tenantIds: [fx.tenantId], today });
  [rows] = await pool.query(
    "SELECT type FROM gl_notifications WHERE tenant_id = :t AND type IN ('utility_invoice_day', 'utility_reading_day')",
    { t: fx.tenantId },
  );
  assert.equal(rows.length, 2, 'dédoublonné sur (entreprise, type, jour)');
});

test('rappels — un autre jour que celui configuré ne notifie rien', async () => {
  await buildManagedTree();
  await pool.query('UPDATE tenants SET utility_invoice_day = 25, utility_reading_day = 0 WHERE id = :t', { t: fx.tenantId });
  await runUtilityMeterCycleJob({ tenantIds: [fx.tenantId], today: '2026-12-10' });
  const [[count]] = await pool.query(
    "SELECT COUNT(*) AS n FROM gl_notifications WHERE tenant_id = :t AND type IN ('utility_invoice_day', 'utility_reading_day')",
    { t: fx.tenantId },
  );
  assert.equal(Number(count.n), 0);
});

test('migration 156 — la règle comptable arrive aussi aux entreprises déjà initialisées', async () => {
  // Les règles sont créées par `db/seedGeneralLedger.js` pour une NOUVELLE entreprise ; la migration
  // doit faire le même travail pour celles qui existaient avant. Testé en supprimant la règle de
  // l'entreprise de test, puis en rejouant les instructions de la migration.
  const [[rule]] = await pool.query(
    "SELECT id FROM gl_posting_rules WHERE tenant_id = :t AND operation_type = 'depense_charges_locatives'",
    { t: fx.tenantId },
  );
  assert.ok(rule, 'le seed la crée pour une nouvelle entreprise');
  await pool.query('DELETE FROM gl_posting_rule_lines WHERE rule_id = :id', { id: rule.id });
  await pool.query('DELETE FROM gl_posting_rules WHERE id = :id', { id: rule.id });

  const sql = fs.readFileSync(path.join(__dirname, '../src/db/migrations/156_utility_meter_cycle.sql'), 'utf8');
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((st) => st.trim())
    .filter((st) => st.toUpperCase().startsWith('INSERT INTO GL_'));
  assert.equal(statements.length, 4, 'compte attendu : compte 4674, règle, puis ses 2 lignes');

  const [[maxRule]] = await pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM gl_posting_rules');
  for (const statement of statements) await pool.query(statement);

  const [lines] = await pool.query(
    `SELECT a.code, l.side, l.account_role, l.amount_formula FROM gl_posting_rules r
     JOIN gl_posting_rule_lines l ON l.rule_id = r.id
     LEFT JOIN gl_accounts a ON a.id = l.account_id
     WHERE r.tenant_id = :t AND r.operation_type = 'depense_charges_locatives'
     ORDER BY l.line_order`,
    { t: fx.tenantId },
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[0].code, '4674');
  assert.equal(lines[0].side, 'debit');
  assert.equal(lines[1].side, 'credit');
  assert.equal(lines[1].account_role, 'tresorerie_ou_fournisseur');

  // La migration touche TOUTES les entreprises : nettoie celles que ce test aurait créées ailleurs
  // (résidus d'autres suites dans la base de test partagée).
  await pool.query(
    `DELETE l FROM gl_posting_rule_lines l JOIN gl_posting_rules r ON r.id = l.rule_id
     WHERE r.id > :maxId AND r.tenant_id <> :t`,
    { maxId: maxRule.id, t: fx.tenantId },
  );
  await pool.query('DELETE FROM gl_posting_rules WHERE id > :maxId AND tenant_id <> :t', { maxId: maxRule.id, t: fx.tenantId });
});
