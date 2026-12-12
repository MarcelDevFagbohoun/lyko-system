'use strict';

/**
 * Charges locatives, étape 3/5 : clôturer le mois d'un compteur géré (spécification du 2026-12-07).
 *
 * Ce que ces tests protègent, dans l'ordre d'importance :
 *   1. l'argent est CONSERVÉ — ce qui est avancé finit toujours soit réparti sur des locataires,
 *      soit laissé au propriétaire, soit reporté ; jamais évaporé ;
 *   2. une part posée sur un locataire se retrouve bien sur SA facture, et nulle part ailleurs ;
 *   3. un mois clôturé est verrouillé : plus personne ne modifie les chiffres derrière une
 *      répartition déjà faite ;
 *   4. rouvrir défait exactement ce qui avait été fait, ou refuse de le faire.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const meters = require('../src/services/utilityMeters');
const cycle = require('../src/services/utilityMeterCycle');
const settlement = require('../src/services/utilityMeterSettlement');
const { createFixture, teardown } = require('./gl/fixtures');

let fx;
let secondUnitId;
let secondLeaseId;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7);
const num = () => `S${Date.now()}${(seq += 1)}`;

const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

/** Un compteur géré + deux décompteurs loués : le décor minimal d'un vrai écart à répartir. */
async function buildTree({ paymentMode = 'postpaye', bearer = 'locataires', split = 'prorata' } = {}) {
  const parent = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'compteur', paymentMode, billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: bearer, defaultVarianceSplit: split,
  });
  const subA = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'decompteur', unitId: fx.unitId, parentMeterId: parent.id,
    unitPrice: 150, meterNumber: num(), startIndex: 1000, startIndexDate: '2026-01-01',
  });
  const subB = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'decompteur', unitId: secondUnitId, parentMeterId: parent.id,
    unitPrice: 150, meterNumber: num(), startIndex: 2000, startIndexDate: '2026-01-01',
  });
  return { parent, subA, subB };
}

const chargeOf = async (readingId) => {
  const [[row]] = await pool.query(
    `SELECT ch.* FROM utility_meter_readings r JOIN utility_charges ch ON ch.id = r.charge_id WHERE r.id = :id`,
    { id: readingId },
  );
  return row;
};

const clean = async () => {
  const p = { t: fx.tenantId };
  await pool.query('DELETE FROM utility_meter_settlements WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_invoices WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', p);
  await pool.query('DELETE el FROM gl_entry_lines el JOIN gl_entries e ON e.id = el.entry_id WHERE e.tenant_id = :t', p);
  await pool.query('DELETE FROM gl_entries WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM expenses WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM accounting_periods WHERE tenant_id = :t', p);
};

before(async () => {
  fx = await createFixture();
  await pool.query('UPDATE tenants SET gl_module_enabled = 1 WHERE id = :t', { t: fx.tenantId });
  // Une deuxième unité louée : un écart ne se répartit intéressamment qu'à plusieurs.
  const [u] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by)
     VALUES (:t, :p, 'B2', 'studio', 'loue', 50000, :by)`,
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  secondUnitId = u.insertId;
  const [r] = await pool.query(
    "INSERT INTO renters (tenant_id, first_name, last_name, phone, created_by) VALUES (:t, 'Locataire', 'Deux', :ph, :by)",
    { t: fx.tenantId, ph: `05${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`, by: fx.dgId },
  );
  const [l] = await pool.query(
    `INSERT INTO leases (tenant_id, renter_id, unit_id, start_date, monthly_rent, rent_due_day, deposit_amount, status, created_by)
     VALUES (:t, :r, :u, '2026-01-01', 50000, 5, 50000, 'active', :by)`,
    { t: fx.tenantId, r: r.insertId, u: secondUnitId, by: fx.dgId },
  );
  secondLeaseId = l.insertId;
});

beforeEach(clean);

after(async () => {
  await clean();
  await pool.query('DELETE FROM leases WHERE id = :id', { id: secondLeaseId });
  await pool.query('DELETE FROM property_units WHERE id = :id', { id: secondUnitId });
  await teardown(fx.tenantId);
  await closePool();
});

// ── Répartition aux locataires ───────────────────────────────────────────

test('écart au prorata — chaque facture augmente de la part de son locataire, au franc près', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 }); // 18 000
  const rB = await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 }); // 12 000

  const preview = await settlement.previewSettlement(fx.tenantId, null, parent.id, month);
  assert.equal(preview.recovered, 30000);
  assert.equal(preview.variance, 5000);
  assert.equal(preview.suggestedTreatment, 'reparti', 'un compteur postpayé mesure une vraie consommation');
  assert.equal(preview.canValidate, true);

  const result = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'locataires', split: 'prorata',
  });
  assert.equal(result.allocated, 5000);
  assert.equal(result.ownerAmount, 0);
  assert.equal(result.carriedOut, 0);

  const chargeA = await chargeOf(rA.id);
  const chargeB = await chargeOf(rB.id);
  assert.equal(Number(chargeA.amount), 18000 + 3000);
  assert.equal(Number(chargeA.loss_share_amount), 3000);
  assert.equal(Number(chargeB.amount), 12000 + 2000);
  assert.equal(Number(chargeB.loss_share_amount), 2000);
  assert.equal(
    Number(chargeA.loss_share_amount) + Number(chargeB.loss_share_amount),
    5000,
    'tout l’écart est sur les locataires, pas un franc de perdu',
  );
});

test('écart en parts égales — même part pour chacun, quelle que soit la consommation', async () => {
  const { parent, subA, subB } = await buildTree({ split: 'parts_egales' });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  const rB = await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'locataires', split: 'parts_egales',
  });
  assert.equal(Number((await chargeOf(rA.id)).loss_share_amount), 2500);
  assert.equal(Number((await chargeOf(rB.id)).loss_share_amount), 2500);
});

test('part posée sur une facture déjà réglée — elle repasse « partiellement payée »', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  // Le locataire A paie ses 18 000 avant que la facture de la régie n'arrive.
  const chargeBefore = await chargeOf(rA.id);
  await pool.query(
    `INSERT INTO utility_payments (tenant_id, charge_id, amount, paid_at, payment_method, recorded_by)
     VALUES (:t, :c, 18000, :at, 'especes', :by)`,
    { t: fx.tenantId, c: chargeBefore.id, at: today, by: fx.dgId },
  );
  await pool.query("UPDATE utility_charges SET status = 'payee', paid_at = :at WHERE id = :id", { at: today, id: chargeBefore.id });

  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'locataires', split: 'prorata',
  });
  const chargeAfter = await chargeOf(rA.id);
  assert.equal(Number(chargeAfter.amount), 21000);
  assert.equal(chargeAfter.status, 'partiellement_payee', 'il doit encore sa part de l’écart');
});

// ── Écart laissé au propriétaire ─────────────────────────────────────────

test('écart au propriétaire — son compte est débité, les factures des locataires ne bougent pas', async () => {
  const { parent, subA, subB } = await buildTree({ bearer: 'proprietaire' });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  const result = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'proprietaire',
  });
  assert.equal(result.ownerAmount, 5000);
  assert.equal(result.allocated, 0);
  assert.equal(Number((await chargeOf(rA.id)).loss_share_amount), 0, 'rien n’est mis sur les locataires');

  const [lines] = await pool.query(
    `SELECT a.code, el.side, el.amount FROM gl_entries e
     JOIN gl_entry_lines el ON el.entry_id = e.id
     JOIN gl_accounts a ON a.id = el.account_id
     WHERE e.tenant_id = :t AND e.source_table = 'utility_meter_settlements' ORDER BY el.id`,
    { t: fx.tenantId },
  );
  assert.equal(lines.length, 2, `écriture attendue, trouvé ${JSON.stringify(lines)}`);
  assert.equal(lines[0].side, 'debit');
  assert.ok(lines[0].code.startsWith('4671'), `le compte du propriétaire est débité, trouvé ${lines[0].code}`);
  assert.equal(Number(lines[0].amount), 5000);
  assert.equal(lines[1].side, 'credit');
  assert.equal(lines[1].code, '4674', 'la part quitte l’avance récupérable');
});

// ── Surplus et report ────────────────────────────────────────────────────

test('surplus — refusé sans explication, puis reporté sur le mois suivant', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 10000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  const preview = await settlement.previewSettlement(fx.tenantId, null, parent.id, month);
  assert.equal(preview.variance, -20000);
  assert.equal(preview.commentRequired, true);
  assert.equal(preview.suggestedTreatment, 'reporte');

  await rejectsWith(
    settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, { treatment: 'reparti', bearer: 'locataires' }),
    /Expliquez pourquoi/,
    400,
  );

  const result = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'locataires', surplusComment: 'Recharge du mois précédent encore sur la carte.',
  });
  assert.equal(result.treatment, 'reporte', 'un surplus ne se répartit jamais, quoi qu’on demande');
  assert.equal(result.carriedOut, -20000);
  assert.equal(result.allocated, 0);
  assert.equal(result.surplusComment, 'Recharge du mois précédent encore sur la carte.');
});

test('compteur à carte — le solde restant est reporté par défaut, pas facturé comme une perte', async () => {
  const { parent, subA, subB } = await buildTree({ paymentMode: 'carte' });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 50000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  const preview = await settlement.previewSettlement(fx.tenantId, null, parent.id, month);
  assert.equal(preview.variance, 20000);
  assert.equal(preview.suggestedTreatment, 'reporte', 'une recharge est une avance, pas une consommation');

  const result = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {});
  assert.equal(result.carriedOut, 20000);
  assert.equal(result.allocated, 0);
  assert.equal(Number((await chargeOf(rA.id)).loss_share_amount), 0);
});

test('le report entre dans le calcul du mois suivant — rien ne se perd d’un mois à l’autre', async () => {
  const { parent, subA, subB } = await buildTree({ paymentMode: 'carte' });
  // Octobre : 50 000 rechargés, 30 000 consommés → 20 000 encore sur la carte.
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: '2026-10', amount: 50000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-10', indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-10', indexEnd: 2080 });
  const october = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-10', {});
  assert.equal(october.carriedOut, 20000);

  // Novembre : rien de rechargé, 15 000 consommés → il reste 5 000 sur la carte.
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-11', indexEnd: 1170 }); // 7 500
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-11', indexEnd: 2130 }); // 7 500
  const preview = await settlement.previewSettlement(fx.tenantId, null, parent.id, '2026-11');
  assert.equal(preview.advanced, 0);
  assert.equal(preview.carriedIn, 20000);
  assert.equal(preview.carriedFromMonth, '2026-10');
  assert.equal(preview.netAdvanced, 20000);
  assert.equal(preview.recovered, 15000);
  assert.equal(preview.variance, 5000);
  assert.equal(preview.canValidate, true, 'un mois sans recharge se clôture quand même, grâce au report');

  const november = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-11', {});
  assert.equal(november.carriedOut, 5000);
  // Conservation : 50 000 avancés = 45 000 récupérés + 5 000 encore sur la carte.
  assert.equal(30000 + 15000 + november.carriedOut, 50000);
});

// ── Garde-fous ───────────────────────────────────────────────────────────

test('clôture refusée tant qu’un décompteur n’est pas relevé — l’écart serait faux', async () => {
  const { parent, subA } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });

  const preview = await settlement.previewSettlement(fx.tenantId, null, parent.id, month);
  assert.equal(preview.canValidate, false);
  assert.equal(preview.missingReadings.length, 1);
  await rejectsWith(
    settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {}),
    /pas encore relevé/,
    409,
  );
});

test('clôture refusée quand rien n’a été avancé et rien n’est reporté', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await rejectsWith(settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {}), /pas d’écart à trancher/, 409);
});

test('clôture refusée deux fois sur le même mois', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {});
  await rejectsWith(settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {}), /déjà clôturé/, 409);
});

test('clôture refusée sur un décompteur et sur un compteur payé par le locataire', async () => {
  const { subA } = await buildTree();
  await rejectsWith(settlement.previewSettlement(fx.tenantId, null, subA.id, month), /compteur géré/, 400);
  const registered = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'locataire',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
  });
  await rejectsWith(settlement.previewSettlement(fx.tenantId, null, registered.id, month), /compteur géré/, 400);
});

test('mois clôturé — plus aucune facture ni relevé ne se modifie derrière', async () => {
  const { parent, subA, subB } = await buildTree();
  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {});

  await rejectsWith(
    cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 1000 }),
    /clôturé/,
    409,
  );
  await rejectsWith(cycle.updateInvoice(fx.tenantId, null, invoice.id, { amount: 40000 }), /clôturé/, 409);
  await rejectsWith(cycle.deleteInvoice(fx.tenantId, null, invoice.id), /clôturé/, 409);
  await rejectsWith(cycle.deleteReading(fx.tenantId, fx.dgId, null, rA.id, null), /clôturé/, 409);

  // Régler la facture de la régie reste permis : cela ne change aucun montant.
  const paid = await cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'especes', paidAt: today });
  assert.equal(paid.status, 'payee');
});

// ── Réouverture ──────────────────────────────────────────────────────────

test('réouverture — les parts quittent les factures et l’écriture du propriétaire est extournée', async () => {
  const { parent, subA, subB } = await buildTree({ bearer: 'proprietaire' });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, { bearer: 'proprietaire' });

  await settlement.reopenSettlement(fx.tenantId, fx.dgId, null, parent.id, month, 'Facture corrigée par la régie');
  assert.equal(await settlement.getSettlement(fx.tenantId, null, parent.id, month), null);

  // L'écriture miroir hérite de la même source : on attend donc l'originale extournée ET son miroir.
  const [entries] = await pool.query(
    `SELECT status, reverses_entry_id FROM gl_entries
     WHERE tenant_id = :t AND source_table = 'utility_meter_settlements' ORDER BY id`,
    { t: fx.tenantId },
  );
  assert.equal(entries.length, 2, 'l’originale reste dans les livres, avec son miroir');
  assert.equal(entries[0].status, 'extournee', 'rien n’est effacé, tout est contre-passé');
  assert.equal(entries[1].reverses_entry_id != null, true, 'le miroir pointe l’originale');

  // Et le mois se reclôture, autrement cette fois.
  const again = await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    bearer: 'locataires', split: 'prorata',
  });
  assert.equal(again.allocated, 5000);
  assert.equal(Number((await chargeOf(rA.id)).loss_share_amount), 3000);
});

test('réouverture — les parts sont bien retirées des factures des locataires', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  const rB = await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {});

  const result = await settlement.reopenSettlement(fx.tenantId, fx.dgId, null, parent.id, month, null);
  assert.equal(result.sharesRemoved, 2);
  assert.equal(Number((await chargeOf(rA.id)).amount), 18000, 'la facture retrouve son montant d’origine');
  assert.equal(Number((await chargeOf(rA.id)).loss_share_amount), 0);
  assert.equal(Number((await chargeOf(rB.id)).amount), 12000);
});

test('réouverture refusée quand le locataire a déjà payé sa part', async () => {
  const { parent, subA, subB } = await buildTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {});

  const charge = await chargeOf(rA.id);
  await pool.query(
    `INSERT INTO utility_payments (tenant_id, charge_id, amount, paid_at, payment_method, recorded_by)
     VALUES (:t, :c, 21000, :at, 'especes', :by)`,
    { t: fx.tenantId, c: charge.id, at: today, by: fx.dgId },
  );
  await rejectsWith(settlement.reopenSettlement(fx.tenantId, fx.dgId, null, parent.id, month, null), /déjà réglé/, 409);
});

test('réouverture refusée quand un mois postérieur est clôturé — la chaîne des reports resterait fausse', async () => {
  const { parent, subA, subB } = await buildTree({ paymentMode: 'carte' });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: '2026-10', amount: 50000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-10', indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-10', indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-10', {});
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-11', indexEnd: 1170 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-11', indexEnd: 2130 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-11', {});

  await rejectsWith(settlement.reopenSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-10', null), /2026-11/, 409);
  // Dans l'ordre, en partant du plus récent, cela passe.
  await settlement.reopenSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-11', null);
  await settlement.reopenSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-10', null);
});

// ── Portée agent ─────────────────────────────────────────────────────────

test('portée agent — une clôture hors portefeuille est invisible (404, jamais 403)', async () => {
  const { parent } = await buildTree();
  const [other] = await pool.query(
    "INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash) VALUES (:t, 'agent', 'Agent', 'Autre', :phone, 'x')",
    { t: fx.tenantId, phone: `07${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  await rejectsWith(settlement.previewSettlement(fx.tenantId, other.insertId, parent.id, month), /Bien introuvable/, 404);
  await pool.query('DELETE FROM users WHERE id = :id', { id: other.insertId });
});

// ── Vue du mois (étape 2) enrichie ───────────────────────────────────────

test('la vue du mois montre la clôture faite et le report qui entre dans l’écart', async () => {
  const { parent, subA, subB } = await buildTree({ paymentMode: 'carte' });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: '2026-10', amount: 50000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-10', indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-10', indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-10', {});

  const october = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, '2026-10');
  assert.equal(october.groups[0].settlement.treatment, 'reporte');
  assert.equal(october.groups[0].settlement.carriedOut, 20000);
  assert.ok(october.groups[0].settlement.validatedBy, 'on sait qui a clôturé');

  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-11', indexEnd: 1170 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-11', indexEnd: 2130 });
  const november = await cycle.getPropertyMonth(fx.tenantId, null, fx.propertyId, '2026-11');
  assert.equal(november.groups[0].carriedIn, 20000);
  assert.equal(november.groups[0].carriedFromMonth, '2026-10');
  assert.equal(november.groups[0].settlement, null);
  assert.equal(november.groups[0].variance, 5000, 'le report compte dans l’écart affiché');
});
