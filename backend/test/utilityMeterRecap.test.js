'use strict';

/**
 * Charges locatives, étape 5/5 : le récapitulatif mensuel et le solde par bien
 * (spécification du 2026-12-07).
 *
 * Ce que ces tests protègent avant tout : les AGRÉGATS. Une somme fausse dans un récapitulatif ne se
 * voit pas — elle a l'air d'un chiffre comme un autre, et c'est sur elle qu'on décide. Deux pièges
 * sont couverts nommément :
 *   1. les jointures multiples qui multiplient les lignes entre elles (deux compteurs × deux relevés
 *      = quatre, et l'avancé double) ;
 *   2. la confusion entre FACTURÉ et ENCAISSÉ — c'est toute la différence entre « on a envoyé la
 *      facture » et « l'argent est rentré », et c'est précisément ce que ce module doit montrer.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const meters = require('../src/services/utilityMeters');
const cycle = require('../src/services/utilityMeterCycle');
const settlement = require('../src/services/utilityMeterSettlement');
const checksSvc = require('../src/services/utilityMeterChecks');
const recap = require('../src/services/utilityMeterRecap');
const { createFixture, teardown } = require('./gl/fixtures');

let fx;
let secondUnitId;
let secondLeaseId;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7);
const num = () => `P${Date.now()}${(seq += 1)}`;

/** Le décor complet : un compteur géré, deux décompteurs loués, un compteur enregistré. */
async function buildFullTree() {
  const parent = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'locataires', defaultVarianceSplit: 'prorata',
  });
  const subA = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'decompteur', unitId: fx.unitId, parentMeterId: parent.id,
    unitPrice: 150, meterNumber: num(), startIndex: 1000, startIndexDate: '2026-01-01',
  });
  const subB = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'decompteur', unitId: secondUnitId, parentMeterId: parent.id,
    unitPrice: 150, meterNumber: num(), startIndex: 2000, startIndexDate: '2026-01-01',
  });
  const registered = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'locataire',
    unitId: fx.unitId, meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
  });
  return { parent, subA, subB, registered };
}

const payCharge = async (chargeId, amount) => {
  await pool.query(
    `INSERT INTO utility_payments (tenant_id, charge_id, amount, paid_at, payment_method, recorded_by)
     VALUES (:t, :c, :a, :at, 'especes', :by)`,
    { t: fx.tenantId, c: chargeId, a: amount, at: today, by: fx.dgId },
  );
};

const clean = async () => {
  const p = { t: fx.tenantId };
  await pool.query('DELETE FROM utility_meter_checks WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_settlements WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_invoices WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', p);
  await pool.query('DELETE el FROM gl_entry_lines el JOIN gl_entries e ON e.id = el.entry_id WHERE e.tenant_id = :t', p);
  await pool.query('DELETE FROM gl_entries WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM expenses WHERE tenant_id = :t', p);
};

before(async () => {
  fx = await createFixture();
  const [u] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by)
     VALUES (:t, :p, 'R2', 'studio', 'loue', 50000, :by)`,
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  secondUnitId = u.insertId;
  const [r] = await pool.query(
    "INSERT INTO renters (tenant_id, first_name, last_name, phone, created_by) VALUES (:t, 'Reca', 'Deux', :ph, :by)",
    { t: fx.tenantId, ph: `06${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`, by: fx.dgId },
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

// ── Agrégats du mois ─────────────────────────────────────────────────────

test('récapitulatif — avancé, facturé, encaissé et reste à récupérer, bien par bien', async () => {
  const { parent, subA, subB } = await buildFullTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 }); // 18 000
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 }); // 12 000
  // Un seul locataire règle, et partiellement : c'est le cas qui distingue facturé et encaissé.
  await payCharge(rA.chargeId, 10000);

  const result = await recap.getMonthlyRecap(fx.tenantId, null, month);
  const line = result.properties.find((p) => p.propertyId === fx.propertyId);
  assert.equal(line.advanced, 35000);
  assert.equal(line.billed, 30000, 'consommation facturée, l’écart n’est pas encore tranché');
  assert.equal(line.collected, 10000, 'seul l’argent réellement rentré');
  assert.equal(line.ownerAmount, 0);
  assert.equal(line.outstanding, 25000, '35 000 sortis − 10 000 rentrés');
  assert.equal(result.totals.outstanding, 25000);
});

test('récapitulatif — la part d’écart répartie entre dans le « facturé »', async () => {
  const { parent, subA, subB } = await buildFullTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'locataires', split: 'prorata',
  });

  const line = (await recap.getMonthlyRecap(fx.tenantId, null, month)).properties
    .find((p) => p.propertyId === fx.propertyId);
  assert.equal(line.allocated, 5000);
  assert.equal(line.billed, 35000, 'consommation 30 000 + écart réparti 5 000 : tout est sur les locataires');
  assert.equal(line.outstanding, 35000, 'rien n’est encore encaissé');
});

test('récapitulatif — l’écart laissé au propriétaire sort du reste à récupérer', async () => {
  const { parent, subA, subB } = await buildFullTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  const rB = await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {
    treatment: 'reparti', bearer: 'proprietaire',
  });
  await payCharge(rA.chargeId, 18000);
  await payCharge(rB.chargeId, 12000);

  const line = (await recap.getMonthlyRecap(fx.tenantId, null, month)).properties
    .find((p) => p.propertyId === fx.propertyId);
  assert.equal(line.ownerAmount, 5000);
  assert.equal(line.collected, 30000);
  assert.equal(line.outstanding, 0, '35 000 sortis = 30 000 encaissés + 5 000 au propriétaire : tout est soldé');
});

test('agrégats — deux compteurs sur un bien ne doublent aucune somme', async () => {
  // Le piège classique : joindre factures ET relevés en une fois multiplie les lignes entre elles.
  const { parent, subA, subB } = await buildFullTree();
  const second = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'carte', billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata',
  });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, second.id, { periodMonth: month, amount: 7000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  const line = (await recap.getMonthlyRecap(fx.tenantId, null, month)).properties
    .find((p) => p.propertyId === fx.propertyId);
  assert.equal(line.advanced, 42000, 'exactement 35 000 + 7 000, pas un multiple');
  assert.equal(line.billed, 30000, 'exactement 18 000 + 12 000');
});

// ── Filtres ──────────────────────────────────────────────────────────────

test('filtre par énergie — seule l’eau, ou seule l’électricité', async () => {
  const { parent, subA, subB } = await buildFullTree();
  const eau = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'carte', billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata',
  });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, eau.id, { periodMonth: month, amount: 7000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  const elec = await recap.getMonthlyRecap(fx.tenantId, null, month, { utilityType: 'sbee' });
  const elecLine = elec.properties.find((p) => p.propertyId === fx.propertyId);
  assert.equal(elecLine.advanced, 35000);
  assert.equal(elecLine.billed, 30000);

  const water = await recap.getMonthlyRecap(fx.tenantId, null, month, { utilityType: 'soneb' });
  const waterLine = water.properties.find((p) => p.propertyId === fx.propertyId);
  assert.equal(waterLine.advanced, 7000);
  assert.equal(waterLine.billed, 0, 'ce compteur d’eau n’a pas de décompteur');
});

test('filtre par bien — les autres biens disparaissent', async () => {
  await buildFullTree();
  const empty = await recap.getMonthlyRecap(fx.tenantId, null, month, { propertyId: 999999 });
  assert.equal(empty.properties.length, 0);
  const one = await recap.getMonthlyRecap(fx.tenantId, null, month, { propertyId: fx.propertyId });
  assert.equal(one.properties.length, 1);
});

// ── Solde cumulé ─────────────────────────────────────────────────────────

test('solde du bien — cumulé sur plusieurs mois, le report compté UNE seule fois', async () => {
  const { parent, subA, subB } = await buildFullTree();
  // Octobre : 20 000 avancés, 12 000 consommés, le reste reporté.
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: '2026-10', amount: 20000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-10', indexEnd: 1050 }); // 7 500
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-10', indexEnd: 2030 }); // 4 500
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-10', { treatment: 'reporte' });

  // Novembre : rien avancé, 8 000 consommés, le reste encore reporté.
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: '2026-11', indexEnd: 1080 }); // 4 500
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: '2026-11', indexEnd: 2053 }); // 3 450
  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, '2026-11', { treatment: 'reporte' });

  const balance = await recap.getPropertyBalance(pool, fx.tenantId, fx.propertyId);
  assert.equal(balance.advanced, 20000);
  assert.equal(balance.billed, 19950, '12 000 en octobre + 7 950 en novembre');
  assert.equal(balance.collected, 0);
  assert.equal(balance.outstanding, 20000, 'tout est encore dehors : rien n’a été encaissé');
  assert.equal(balance.carried, 50, 'le report EN COURS, pas la somme des reports successifs');
  assert.equal(balance.unpaidByRenters, 19950);
});

test('solde du bien — ce qui rentre le fait baisser, franc pour franc', async () => {
  const { parent, subA, subB } = await buildFullTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const rA = await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });

  let balance = await recap.getPropertyBalance(pool, fx.tenantId, fx.propertyId);
  assert.equal(balance.outstanding, 35000);
  await payCharge(rA.chargeId, 18000);
  balance = await recap.getPropertyBalance(pool, fx.tenantId, fx.propertyId);
  assert.equal(balance.collected, 18000);
  assert.equal(balance.outstanding, 17000);
  assert.equal(balance.unpaidByRenters, 12000, 'ce que les locataires doivent encore');
});

// ── Détail bien > unité > compteur ───────────────────────────────────────

test('détail — les parties communes en tête, puis chaque unité avec ses compteurs', async () => {
  const { parent, subA, registered } = await buildFullTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await checksSvc.recordCheck(fx.tenantId, fx.dgId, null, registered.id, {
    periodMonth: month, status: 'impaye', amountDue: 9000,
  });

  const detail = await recap.getPropertyRecap(fx.tenantId, null, fx.propertyId, month);
  assert.equal(detail.units[0].unitId, null, 'les parties communes d’abord : c’est là qu’est le compteur principal');
  assert.equal(detail.units[0].meters[0].meterId, parent.id);
  assert.equal(detail.units[0].meters[0].advanced, 35000);

  const unitA = detail.units.find((u) => u.unitId === fx.unitId);
  assert.ok(unitA.renterName, 'on sait qui habite là');
  const sub = unitA.meters.find((m) => m.meterId === subA.id);
  assert.equal(sub.reading.amount, 18000);
  assert.equal(sub.reading.chargeStatus, 'impayee');
  const reg = unitA.meters.find((m) => m.meterId === registered.id);
  assert.equal(reg.managed, false);
  assert.equal(reg.check.status, 'impaye');
  assert.equal(reg.check.amountDue, 9000);

  assert.equal(detail.balance.advanced, 35000, 'le solde du bien accompagne toujours son détail');
});

// ── Listes du parc ───────────────────────────────────────────────────────

test('compteurs gérés — l’état lisible de chacun, et le filtre dessus', async () => {
  const { parent, subA, subB } = await buildFullTree();
  let list = await recap.listManagedMeters(fx.tenantId, null, month);
  assert.equal(list.meters.length, 1);
  assert.equal(list.meters[0].state, 'facture_manquante');
  assert.equal(list.meters[0].subMeters, 2);

  const invoice = await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  list = await recap.listManagedMeters(fx.tenantId, null, month);
  assert.equal(list.meters[0].state, 'a_regler', 'une facture non réglée passe devant tout le reste');

  await cycle.payInvoice(fx.tenantId, fx.dgId, null, invoice.id, { paymentMethod: 'especes', paidAt: today });
  list = await recap.listManagedMeters(fx.tenantId, null, month);
  assert.equal(list.meters[0].state, 'releves_manquants');

  await cycle.recordReading(fx.tenantId, fx.dgId, null, subA.id, { periodMonth: month, indexEnd: 1120 });
  await cycle.recordReading(fx.tenantId, fx.dgId, null, subB.id, { periodMonth: month, indexEnd: 2080 });
  list = await recap.listManagedMeters(fx.tenantId, null, month);
  assert.equal(list.meters[0].state, 'a_cloturer');

  await settlement.validateSettlement(fx.tenantId, fx.dgId, null, parent.id, month, {});
  list = await recap.listManagedMeters(fx.tenantId, null, month);
  assert.equal(list.meters[0].state, 'cloture');
  assert.equal(list.meters[0].settlement.allocated, 5000);

  assert.equal((await recap.listManagedMeters(fx.tenantId, null, month, { state: 'a_regler' })).meters.length, 0);
  assert.equal((await recap.listManagedMeters(fx.tenantId, null, month, { state: 'cloture' })).meters.length, 1);
});

test('compteurs gérés — un compteur sans rien ce mois-ci n’est pas « à clôturer »', async () => {
  // Un compteur à carte qu'on n'a pas eu besoin de recharger, sans décompteur relevé : il n'y a
  // rien à trancher. L'afficher « à clôturer » enverrait chercher un travail qui n'existe pas.
  await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'carte', billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata',
  });
  const list = await recap.listManagedMeters(fx.tenantId, null, month);
  assert.equal(list.meters.length, 1);
  assert.equal(list.meters[0].state, 'inactif');
});

test('compteurs enregistrés — comptage par état, et le dernier état connu quand le mois manque', async () => {
  const { registered } = await buildFullTree();
  await checksSvc.recordCheck(fx.tenantId, fx.dgId, null, registered.id, { periodMonth: '2026-10', status: 'coupe' });

  let list = await recap.listRegisteredMeters(fx.tenantId, null, '2026-11');
  assert.equal(list.meters.length, 1);
  assert.equal(list.meters[0].state, 'non_verifie');
  assert.equal(list.meters[0].lastKnown.status, 'coupe', 'octobre ne doit pas se cacher');
  assert.equal(list.counts.nonVerifie, 1);

  await checksSvc.recordCheck(fx.tenantId, fx.dgId, null, registered.id, {
    periodMonth: '2026-11', status: 'impaye', amountDue: 23000,
  });
  list = await recap.listRegisteredMeters(fx.tenantId, null, '2026-11');
  assert.equal(list.meters[0].state, 'impaye');
  assert.equal(list.counts.impaye, 1);
  assert.equal(list.counts.amountDue, 23000);
  assert.equal((await recap.listRegisteredMeters(fx.tenantId, null, '2026-11', { state: 'a_jour' })).meters.length, 0);
});

// ── Portée agent ─────────────────────────────────────────────────────────

test('portée agent — un bien hors portefeuille n’entre dans aucun total', async () => {
  const { parent } = await buildFullTree();
  await cycle.recordInvoice(fx.tenantId, fx.dgId, null, parent.id, { periodMonth: month, amount: 35000 });
  const [other] = await pool.query(
    "INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash) VALUES (:t, 'agent', 'Agent', 'Autre', :phone, 'x')",
    { t: fx.tenantId, phone: `04${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  const scoped = await recap.getMonthlyRecap(fx.tenantId, other.insertId, month);
  assert.equal(scoped.properties.length, 0);
  assert.equal(scoped.totals.advanced, 0);
  assert.equal((await recap.listManagedMeters(fx.tenantId, other.insertId, month)).meters.length, 0);
  assert.equal((await recap.listRegisteredMeters(fx.tenantId, other.insertId, month)).meters.length, 0);
  await pool.query('DELETE FROM users WHERE id = :id', { id: other.insertId });
});
