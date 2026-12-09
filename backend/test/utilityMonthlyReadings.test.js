'use strict';

/**
 * La tournée du mois (refonte du 2026-12-08) : tous les compteurs d'un bien saisis d'un coup, un
 * index final par compteur, et une charge par décompte dont l'unité est louée.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const setup = require('../src/services/utilityChargeSetup');
const monthly = require('../src/services/utilityMonthlyReadings');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
let unitB;
let leaseA;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const MONTH = '2026-03';
const num = () => `R${Date.now()}${(seq += 1)}`;

const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

/** Un compteur partagé et ses deux décomptes, A sur l'unité louée et B sur l'unité vide. */
async function configure() {
  const res = await setup.createShared(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', paymentMode: 'postpaye', meterNumber: num(),
    startIndex: 1000, startIndexDate: today,
    lines: [
      { unitId: fx.unitId, unitPrice: 200, startIndex: 100 },
      { unitId: unitB, unitPrice: 150, startIndex: 50 },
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
  // Le fixture fournit déjà un locataire et un bail actif sur la première unité : c'est lui qui
  // portera les charges. La seconde unité reste vide, pour vérifier qu'un relevé sans bail ne
  // facture personne.
  leaseA = fx.leaseId;
});

beforeEach(async () => {
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
});

after(async () => {
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM property_units WHERE id = :id', { id: unitB });
  await teardown(fx.tenantId);
  await closePool();
});

test('l’écran du mois range les décomptes sous leur compteur partagé', async () => {
  const { parent, a, b } = await configure();
  const view = await monthly.getMonth(fx.tenantId, null, fx.propertyId, MONTH);

  assert.equal(view.month, MONTH);
  assert.equal(view.shared.length, 1);
  assert.equal(view.shared[0].meterId, parent.id);
  assert.equal(view.shared[0].isShared, true);
  assert.deepEqual(view.shared[0].decomptes.map((d) => d.meterId), [a.id, b.id]);
  assert.deepEqual(view.shared[0].decomptes.map((d) => d.decompteLabel), ['A', 'B']);

  // L'index de départ vient de l'installation tant qu'aucun relevé n'existe.
  assert.equal(view.shared[0].indexStart, 1000);
  assert.equal(view.shared[0].decomptes[0].indexStart, 100);
  // Le locataire du décompte A est connu, celui de B n'existe pas : l'unité est vide.
  assert.ok(view.shared[0].decomptes[0].renterName, 'le locataire du décompte A est connu');
  assert.equal(view.shared[0].decomptes[0].leaseId, leaseA);
  assert.equal(view.shared[0].decomptes[1].leaseId, null);
});

test('la tournée facture chaque décompte à son tarif, et le partagé ne facture personne', async () => {
  const { parent, a, b } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [
    { meterId: parent.id, indexEnd: 1300 },
    { meterId: a.id, indexEnd: 220 },
    { meterId: b.id, indexEnd: 90 },
  ]);

  const [charges] = await pool.query(
    'SELECT lease_id, amount, reading_start, reading_end, unit_price FROM utility_charges WHERE tenant_id = :t',
    { t: fx.tenantId },
  );
  assert.equal(charges.length, 1, 'seul le décompte dont l’unité est louée produit une charge');
  assert.equal(charges[0].lease_id, leaseA);
  // 220 − 100 = 120 kWh × 200 F = 24 000 F
  assert.equal(Number(charges[0].amount), 24000);
  assert.equal(Number(charges[0].reading_start), 100);
  assert.equal(Number(charges[0].reading_end), 220);
  assert.equal(Number(charges[0].unit_price), 200);

  const [readings] = await pool.query(
    'SELECT meter_id, consumption, amount, charge_id FROM utility_meter_readings WHERE tenant_id = :t ORDER BY meter_id',
    { t: fx.tenantId },
  );
  assert.equal(readings.length, 3, 'les trois compteurs gardent leur relevé');
  const sharedReading = readings.find((r) => r.meter_id === parent.id);
  assert.equal(Number(sharedReading.consumption), 300, 'la consommation totale de l’immeuble est conservée');
  assert.equal(Number(sharedReading.amount), 0, 'un compteur partagé ne facture personne');
  assert.equal(sharedReading.charge_id, null);
  // L'écart (300 − 120 − 40 = 140 kWh) n'est ni réparti ni facturé : aucune charge de plus.
  const vide = readings.find((r) => r.meter_id === b.id);
  assert.equal(Number(vide.consumption), 40);
  assert.equal(vide.charge_id, null, 'une unité vide garde son relevé, sans facture');
});

test('un index en recul est refusé, et rien n’est enregistré de la tournée', async () => {
  const { parent, a } = await configure();
  await rejectsWith(
    monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [
      { meterId: parent.id, indexEnd: 1300 },
      { meterId: a.id, indexEnd: 50 },
    ]),
    /Décompte A.*inférieur au dernier index connu/s, 400,
  );
  const [[n]] = await pool.query(
    'SELECT COUNT(*) AS n FROM utility_meter_readings WHERE tenant_id = :t', { t: fx.tenantId },
  );
  assert.equal(Number(n.n), 0, 'la tournée est tout ou rien : le relevé du partagé ne doit pas rester seul');
});

test('le mois suivant repart de l’index précédent', async () => {
  const { a } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 220 }]);

  const view = await monthly.getMonth(fx.tenantId, null, fx.propertyId, '2026-04');
  const ligne = view.shared[0].decomptes.find((d) => d.meterId === a.id);
  assert.equal(ligne.indexStart, 220, 'l’index de départ est la fin du relevé précédent');
  assert.equal(ligne.lastMonth, MONTH);
  assert.equal(ligne.alreadyRead, null);

  // Et le mois déjà relevé se signale comme tel.
  const passe = await monthly.getMonth(fx.tenantId, null, fx.propertyId, MONTH);
  const dejaFait = passe.shared[0].decomptes.find((d) => d.meterId === a.id);
  assert.equal(dejaFait.alreadyRead.indexEnd, 220);
  assert.equal(dejaFait.alreadyRead.amount, 24000);
});

test('on ne glisse pas un relevé avant un relevé déjà enregistré', async () => {
  const { a } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, '2026-05', [{ meterId: a.id, indexEnd: 300 }]);
  await rejectsWith(
    monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, '2026-04', [{ meterId: a.id, indexEnd: 250 }]),
    /Décompte A.*déjà relevé pour 2026-05/s, 409,
  );
});

test('le même mois ne se relève pas deux fois', async () => {
  const { a } = await configure();
  await monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 220 }]);
  await rejectsWith(
    monthly.saveMonth(fx.tenantId, fx.dgId, null, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 230 }]),
    /déjà relevé/, 409,
  );
});

test('un agent hors portefeuille ne relève ni ne consulte ce bien', async () => {
  const { a } = await configure();
  await rejectsWith(monthly.getMonth(fx.tenantId, 999999, fx.propertyId, MONTH), /introuvable/i, 404);
  await rejectsWith(
    monthly.saveMonth(fx.tenantId, fx.dgId, 999999, fx.propertyId, MONTH, [{ meterId: a.id, indexEnd: 120 }]),
    /introuvable/i, 404,
  );
});
