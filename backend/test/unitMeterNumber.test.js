'use strict';

/**
 * Le numéro de compteur porté par une unité (colonnes historiques `soneb_meter_number` /
 * `sbee_meter_number`).
 *
 * La migration 059 interdisait qu'un numéro serve à deux unités — hypothèse juste à l'époque, une
 * unité par compteur. Les compteurs partagés l'ont rendue fausse : un immeuble alimenté par un seul
 * appareil a plusieurs unités sous le MÊME numéro. L'index unique est tombé (migration 164) et la
 * règle vit ici, où elle peut lire `utility_meters` et faire la différence entre un partage
 * légitime et une faute de saisie.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const properties = require('../src/services/properties');
const setup = require('../src/services/utilityChargeSetup');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
let unitB;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const num = () => `S${Date.now()}${(seq += 1)}`;

before(async () => {
  fx = await createBareFixture();
});
after(async () => {
  await teardown();
  await closePool();
});

beforeEach(async () => {
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM property_units WHERE tenant_id = :t AND code = :c', { t: fx.tenantId, c: 'U-B' });
  await pool.query(
    'UPDATE property_units SET soneb_meter_number = NULL, sbee_meter_number = NULL WHERE tenant_id = :t',
    { t: fx.tenantId },
  );
  const [r] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by)
     VALUES (:t, :p, 'U-B', 'studio', 'libre', 1000, :by)`,
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  unitB = r.insertId;
});

test('deux unités sans rapport ne peuvent pas porter le même numéro', async () => {
  const numero = num();
  await properties.updateUnit(fx.tenantId, fx.propertyId, fx.unitId, null, { sonebMeterNumber: numero });
  await assert.rejects(
    properties.updateUnit(fx.tenantId, fx.propertyId, unitB, null, { sonebMeterNumber: numero }),
    (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /ne dépend pas du même compteur/i);
      return true;
    },
  );
});

test('deux unités du même compteur partagé portent le même numéro sans conflit', async () => {
  const numero = num();
  await setup.createShared(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', paymentMode: 'postpaye', meterNumber: numero,
    startIndex: 0, startIndexDate: today,
    lines: [
      { unitId: fx.unitId, unitPrice: 225 },
      { unitId: unitB, unitPrice: 180 },
    ],
  });

  await properties.updateUnit(fx.tenantId, fx.propertyId, fx.unitId, null, { sonebMeterNumber: numero });
  await properties.updateUnit(fx.tenantId, fx.propertyId, unitB, null, { sonebMeterNumber: numero });

  const [rows] = await pool.query(
    'SELECT soneb_meter_number FROM property_units WHERE id IN (:a, :b)',
    { a: fx.unitId, b: unitB },
  );
  assert.deepEqual(rows.map((r) => r.soneb_meter_number), [numero, numero]);
});

test('resaisir son propre numéro inchangé ne se déclare pas en conflit', async () => {
  const numero = num();
  await properties.updateUnit(fx.tenantId, fx.propertyId, fx.unitId, null, { sonebMeterNumber: numero });
  await properties.updateUnit(fx.tenantId, fx.propertyId, fx.unitId, null, { sonebMeterNumber: numero });
  const [[row]] = await pool.query('SELECT soneb_meter_number FROM property_units WHERE id = :id', { id: fx.unitId });
  assert.equal(row.soneb_meter_number, numero);
});

test('les deux énergies ne se gênent pas : le même numéro peut servir à l’eau et à l’électricité', async () => {
  // Cas réel : SONEB et SBEE numérotent leurs compteurs chacune de leur côté, une collision entre
  // les deux séries n'a aucune conséquence.
  const numero = num();
  await properties.updateUnit(fx.tenantId, fx.propertyId, fx.unitId, null, { sonebMeterNumber: numero });
  await properties.updateUnit(fx.tenantId, fx.propertyId, unitB, null, { sbeeMeterNumber: numero });
  const [rows] = await pool.query(
    'SELECT soneb_meter_number, sbee_meter_number FROM property_units WHERE id IN (:a, :b) ORDER BY id',
    { a: fx.unitId, b: unitB },
  );
  assert.equal(rows[0].soneb_meter_number, numero);
  assert.equal(rows[1].sbee_meter_number, numero);
});
