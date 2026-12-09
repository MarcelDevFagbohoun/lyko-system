'use strict';

/**
 * Le tableau des charges locatives (refonte du 2026-12-08) : configuration et résultat du mois
 * côte à côte, bien par bien.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const setup = require('../src/services/utilityChargeSetup');
const monthly = require('../src/services/utilityMonthlyReadings');
const board = require('../src/services/utilityChargeBoard');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
let unitB;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const MONTH = '2026-07';
const num = () => `B${Date.now()}${(seq += 1)}`;

async function configure() {
  const res = await setup.createShared(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', paymentMode: 'postpaye', meterNumber: num(),
    startIndex: 0, startIndexDate: today,
    lines: [
      { unitId: fx.unitId, unitPrice: 200, startIndex: 0 },
      { unitId: unitB, unitPrice: 150, startIndex: 0 },
    ],
  });
  const parent = res.shared[0];
  return { parent, a: parent.decomptes[0], b: parent.decomptes[1] };
}

before(async () => {
  fx = await createBareFixture();
  const [u] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by)
     VALUES (:t, :p, 'U-B', 'studio', 'libre', 1000, :by)`,
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  unitB = u.insertId;
});

beforeEach(async () => {
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
});

after(async () => {
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM property_units WHERE id = :id', { id: unitB });
  await teardown(fx.tenantId);
  await closePool();
});

test('la configuration apparaît même sans relevé, et signale ce qui reste à relever', async () => {
  const { parent, a, b } = await configure();
  const res = await board.getBoard(fx.tenantId, null, MONTH);
  const prop = res.properties.find((p) => p.propertyId === fx.propertyId);

  assert.ok(prop, 'le bien apparaît même si rien n’est relevé');
  assert.deepEqual(prop.shared.map((s) => s.meterId), [parent.id]);
  assert.deepEqual(prop.billable.map((l) => l.meterId).sort(), [a.id, b.id].sort());

  const ligneA = prop.billable.find((l) => l.meterId === a.id);
  assert.equal(ligneA.decompteLabel, 'A');
  assert.equal(ligneA.unitPrice, 200, 'le tarif de l’unité est visible sans relevé');
  assert.ok(ligneA.renterName, 'le locataire de l’unité louée est nommé');
  assert.equal(ligneA.consumption, null, 'pas encore relevé');
  assert.equal(ligneA.amount, null);

  assert.equal(prop.totals.toRead, 2, 'les deux décomptes restent à relever');
  assert.equal(prop.totals.read, 0);
  assert.equal(prop.totals.amount, 0);
});

test('après la tournée, le tableau montre consommation, montant et reste dû', async () => {
  const { parent, a, b } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [
    { meterId: parent.id, indexEnd: 400 },
    { meterId: a.id, indexEnd: 100 },
    { meterId: b.id, indexEnd: 60 },
  ]);

  const res = await board.getBoard(fx.tenantId, null, MONTH);
  const prop = res.properties.find((p) => p.propertyId === fx.propertyId);

  const ligneA = prop.billable.find((l) => l.meterId === a.id);
  assert.equal(ligneA.consumption, 100);
  assert.equal(ligneA.amount, 20000, '100 kWh × 200 F');
  assert.equal(ligneA.paid, 0);
  assert.equal(ligneA.remaining, 20000);
  assert.equal(ligneA.chargeStatus, 'impayee');

  // L'unité vide est relevée mais ne facture pas : pas de charge, donc pas de reste dû.
  const ligneB = prop.billable.find((l) => l.meterId === b.id);
  assert.equal(ligneB.consumption, 60);
  assert.equal(ligneB.amount, null, 'aucun bail actif sur cette unité');

  // Le compteur partagé donne le total de l'immeuble, sans facturer personne.
  assert.equal(prop.shared[0].consumption, 400);
  assert.equal(prop.shared[0].amount, null);

  assert.equal(prop.totals.amount, 20000);
  assert.equal(prop.totals.remaining, 20000);
  assert.equal(prop.totals.read, 2);
  assert.equal(res.totals.remaining, 20000, 'le total général reprend les biens');
});

test('un règlement partiel se voit : encaissé et reste dû', async () => {
  const { a } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 100 }]);

  const [[charge]] = await pool.query(
    'SELECT id FROM utility_charges WHERE tenant_id = :t LIMIT 1', { t: fx.tenantId },
  );
  await pool.query(
    `INSERT INTO utility_payments (tenant_id, charge_id, amount, paid_at, payment_method, recorded_by)
     VALUES (:t, :c, 8000, :d, 'especes', :by)`,
    { t: fx.tenantId, c: charge.id, d: today, by: fx.dgId },
  );

  const res = await board.getBoard(fx.tenantId, null, MONTH);
  const prop = res.properties.find((p) => p.propertyId === fx.propertyId);
  const ligneA = prop.billable.find((l) => l.meterId === a.id);
  assert.equal(ligneA.amount, 20000);
  assert.equal(ligneA.paid, 8000);
  assert.equal(ligneA.remaining, 12000);
});

test('deux règlements sur la même charge ne gonflent pas les totaux', async () => {
  const { a } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 100 }]);
  const [[charge]] = await pool.query(
    'SELECT id FROM utility_charges WHERE tenant_id = :t LIMIT 1', { t: fx.tenantId },
  );
  for (const amount of [5000, 7000]) {
    await pool.query(
      `INSERT INTO utility_payments (tenant_id, charge_id, amount, paid_at, payment_method, recorded_by)
       VALUES (:t, :c, :a, :d, 'especes', :by)`,
      { t: fx.tenantId, c: charge.id, a: amount, d: today, by: fx.dgId },
    );
  }

  const res = await board.getBoard(fx.tenantId, null, MONTH);
  const prop = res.properties.find((p) => p.propertyId === fx.propertyId);
  const ligneA = prop.billable.find((l) => l.meterId === a.id);
  // Le piège classique : joindre les paiements dupliquerait la ligne et compterait 40 000 F facturés.
  assert.equal(ligneA.amount, 20000, 'le montant facturé ne double pas avec deux règlements');
  assert.equal(ligneA.paid, 12000);
  assert.equal(ligneA.remaining, 8000);
  assert.equal(prop.totals.amount, 20000);
});

test('un agent ne voit que les biens de son portefeuille', async () => {
  const { a } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 100 }]);

  // Un agent à qui ce bien n'est PAS confié : le tableau ne doit rien lui montrer de ce bien.
  const etranger = await board.getBoard(fx.tenantId, 999999, MONTH);
  assert.equal(
    etranger.properties.find((p) => p.propertyId === fx.propertyId),
    undefined,
    'le bien d’un autre agent ne doit pas apparaître',
  );
  assert.equal(etranger.totals.remaining, 0, 'ni son argent');

  // Le même bien confié à un agent : il le voit, avec ses chiffres.
  const [agent] = await pool.query(
    `INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash, status)
     VALUES (:t, 'agent', 'Koffi', 'Agent', :ph, 'x', 'active')`,
    { t: fx.tenantId, ph: `7${Date.now()}`.slice(0, 10) },
  );
  await pool.query('UPDATE properties SET agent_id = :a WHERE id = :p', { a: agent.insertId, p: fx.propertyId });
  try {
    const sien = await board.getBoard(fx.tenantId, agent.insertId, MONTH);
    const prop = sien.properties.find((p) => p.propertyId === fx.propertyId);
    assert.ok(prop, 'l’agent voit le bien qui lui est confié');
    assert.equal(prop.totals.remaining, 20000);
  } finally {
    await pool.query('UPDATE properties SET agent_id = NULL WHERE id = :p', { p: fx.propertyId });
    await pool.query('DELETE FROM users WHERE id = :id', { id: agent.insertId });
  }
});
