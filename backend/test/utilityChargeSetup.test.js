'use strict';

/**
 * Configuration des charges d'un bien (refonte du 2026-12-08) : on part du compteur de la régie et
 * on désigne les unités qu'il alimente, chacune avec son tarif et son repère de décompte.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const setup = require('../src/services/utilityChargeSetup');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
let unitB;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const num = () => `S${Date.now()}${(seq += 1)}`;

const shared = (over = {}) => ({
  utilityType: 'sbee', paymentMode: 'postpaye', meterNumber: num(),
  startIndex: 0, startIndexDate: today,
  lines: [{ unitId: fx.unitId, unitPrice: 225 }],
  ...over,
});
const createShared = (over) =>
  setup.createShared(fx.tenantId, fx.dgId, fx.propertyId, null, shared(over));
const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

before(async () => {
  fx = await createBareFixture();
  const [r] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by)
     VALUES (:t, :p, 'U-B', 'studio', 'libre', 1000, :by)`,
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  unitB = r.insertId;
});
beforeEach(() => pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId }));
after(async () => {
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM property_units WHERE id = :id', { id: unitB });
  await teardown(fx.tenantId);
  await closePool();
});

test('un compteur partagé et ses unités s’enregistrent ensemble, repérés A puis B', async () => {
  const result = await createShared({
    lines: [{ unitId: fx.unitId, unitPrice: 225 }, { unitId: unitB, unitPrice: 300 }],
  });

  assert.equal(result.shared.length, 1, 'un seul compteur partagé');
  const parent = result.shared[0];
  assert.equal(parent.unitId, null, 'un compteur partagé n’appartient à aucune unité');
  assert.equal(parent.managed, true, 'un compteur partagé est avancé par l’entreprise');
  assert.equal(parent.decomptes.length, 2);

  assert.deepEqual(parent.decomptes.map((d) => d.decompteLabel), ['A', 'B']);
  assert.deepEqual(parent.decomptes.map((d) => d.unitPrice), [225, 300]);
  assert.deepEqual(parent.decomptes.map((d) => d.parentMeterId), [parent.id, parent.id]);
  assert.equal(result.personal.length, 0);
  // Les unités du bien sont renvoyées pour que l'écran sache lesquelles restent à relier.
  assert.ok(result.units.length >= 2);
});

test('un repère saisi à la main prime sur celui que le serveur propose', async () => {
  const result = await createShared({
    lines: [
      { unitId: fx.unitId, unitPrice: 225, decompteLabel: 'c' },
      { unitId: unitB, unitPrice: 225 },
    ],
  });
  const labels = result.shared[0].decomptes.map((d) => d.decompteLabel);
  // « c » est repris en majuscules, et l'unité suivante prend le premier repère encore libre.
  assert.deepEqual(labels, ['A', 'C']);
});

test('rien n’est enregistré si une seule ligne est fautive', async () => {
  await rejectsWith(
    createShared({ lines: [{ unitId: fx.unitId, unitPrice: 225 }, { unitId: unitB, unitPrice: 0 }] }),
    /tarif/, 400,
  );
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS n FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId },
  );
  assert.equal(Number(rows[0].n), 0, 'le compteur partagé ne doit pas survivre à l’échec d’un décompte');
});

test('la même unité ne peut pas être reliée deux fois au même compteur', async () => {
  await rejectsWith(
    createShared({ lines: [{ unitId: fx.unitId, unitPrice: 225 }, { unitId: fx.unitId, unitPrice: 300 }] }),
    /deux fois/, 400,
  );
});

test('une unité se relie après coup, et prend le repère suivant', async () => {
  const first = await createShared({ lines: [{ unitId: fx.unitId, unitPrice: 225 }] });
  const parentId = first.shared[0].id;

  const added = await setup.attachUnit(fx.tenantId, fx.dgId, parentId, null, {
    unitId: unitB, unitPrice: 300, startIndexDate: today,
  });
  assert.equal(added.decompteLabel, 'B');
  assert.equal(added.parentMeterId, parentId);

  // Une unité déjà pourvue pour cette énergie ne peut pas être reliée une seconde fois.
  await rejectsWith(
    setup.attachUnit(fx.tenantId, fx.dgId, parentId, null, {
      unitId: unitB, unitPrice: 300, startIndexDate: today,
    }),
    /déjà un/, 409,
  );
});

test('on ne relie pas une unité à un compteur qui n’est pas partagé', async () => {
  const personnel = await createShared({ lines: [{ unitId: fx.unitId, unitPrice: 225 }] });
  const decompte = personnel.shared[0].decomptes[0];
  await rejectsWith(
    setup.attachUnit(fx.tenantId, fx.dgId, decompte.id, null, {
      unitId: unitB, unitPrice: 300, startIndexDate: today,
    }),
    /pas un compteur partagé/, 400,
  );
});

test('deux compteurs partagés peuvent avoir chacun leur décompte A', async () => {
  await createShared({ lines: [{ unitId: fx.unitId, unitPrice: 225 }] });
  const result = await createShared({
    utilityType: 'soneb', lines: [{ unitId: fx.unitId, unitPrice: 500 }],
  });
  assert.equal(result.shared.length, 2);
  const labels = result.shared.flatMap((s) => s.decomptes.map((d) => d.decompteLabel));
  assert.deepEqual(labels.sort(), ['A', 'A'], 'le repère est unique par compteur, pas par bien');
});

test('un agent hors portefeuille ne configure ni ne lit ce bien', async () => {
  // 999999 : un agent à qui ce bien n'est pas confié. 404 et non 403 — on ne révèle pas qu'un
  // bien existe à quelqu'un qui n'a pas à le savoir.
  await rejectsWith(setup.getSetup(fx.tenantId, fx.propertyId, 999999), /introuvable/i, 404);
  await rejectsWith(
    setup.createShared(fx.tenantId, fx.dgId, fx.propertyId, 999999, shared()),
    /introuvable/i, 404,
  );
});

test('toutes les unités d’un compteur partagé portent SON numéro', async () => {
  // Règle de l'utilisateur (2026-12-10) : un compteur partagé est UN appareil physique posé par la
  // régie. Les unités qu'il alimente ne peuvent pas porter des numéros différents — avant, chaque
  // ligne avait son champ, et le contrôle d'unicité refusait de toute façon le numéro commun.
  const numero = num();
  const res = await createShared({
    meterNumber: numero,
    lines: [
      { unitId: fx.unitId, unitPrice: 225 },
      { unitId: unitB, unitPrice: 180 },
    ],
  });

  const [rows] = await pool.query(
    `SELECT kind, unit_id, meter_number FROM utility_meters
      WHERE tenant_id = :t AND status = 'actif' AND (id = :p OR parent_meter_id = :p)
      ORDER BY kind, unit_id`,
    { t: fx.tenantId, p: res.shared[0].id },
  );
  assert.equal(rows.length, 3, 'le compteur et ses deux décomptes');
  for (const r of rows) {
    assert.equal(r.meter_number, numero, `${r.kind} ${r.unit_id ?? ''} doit porter le numéro du compteur`);
  }
});

test('une unité ajoutée plus tard reprend le numéro du compteur', async () => {
  const numero = num();
  const res = await createShared({ meterNumber: numero, lines: [{ unitId: fx.unitId, unitPrice: 225 }] });
  const parent = res.shared[0];

  const ajoute = await setup.attachUnit(fx.tenantId, fx.dgId, parent.id, null, {
    unitId: unitB, unitPrice: 180, startIndex: 0, startIndexDate: today,
  });
  assert.equal(ajoute.meterNumber, numero);
});

test('le numéro reste refusé à un compteur étranger', async () => {
  // L'assouplissement ne vaut QUE pour une même famille : deux appareils distincts sous le même
  // numéro rendraient les relevés impossibles à rattacher.
  const numero = num();
  await createShared({ meterNumber: numero, lines: [{ unitId: fx.unitId, unitPrice: 225 }] });
  await rejectsWith(
    createShared({ meterNumber: numero, lines: [{ unitId: unitB, unitPrice: 180 }] }),
    /déjà utilisé/i,
    409,
  );
});
