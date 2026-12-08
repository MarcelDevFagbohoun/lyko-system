'use strict';

/**
 * Charges locatives, étape 1/5 : compteurs et décompteurs (spécification du 2026-12-07).
 * Couvre les règles de `services/utilityMeters.js` et la reprise du parc existant (migration 155).
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { pool, closePool } = require('../src/config/db');
const meters = require('../src/services/utilityMeters');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const num = () => `N${Date.now()}${(seq += 1)}`;

const baseMeter = (over = {}) => ({
  utilityType: 'sbee', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'entreprise',
  meterNumber: num(), startIndex: 0, startIndexDate: today,
  defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata', ...over,
});
const create = (over) => meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, baseMeter(over));
const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

before(async () => { fx = await createBareFixture(); });
beforeEach(() => pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId }));
after(async () => {
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: fx.tenantId });
  await teardown(fx.tenantId);
  await closePool();
});

test('compteur géré — créé avec ses règles d’écart, sans prix ni parent qui traîneraient', async () => {
  const meter = await create({ unitId: fx.unitId });
  assert.equal(meter.kind, 'compteur');
  assert.equal(meter.managed, true, 'payé par l’entreprise = compteur géré');
  assert.equal(meter.unitPrice, null);
  assert.equal(meter.parentMeterId, null);
  assert.equal(meter.defaultVarianceBearer, 'proprietaire');
  assert.equal(meter.unitOfMeasure, 'kWh');
});

test('compteur enregistré — les règles d’écart sont effacées : sans facture d’entreprise, il n’y a pas d’écart', async () => {
  const meter = await create({ billingOwner: 'locataire', defaultVarianceBearer: 'locataires', defaultVarianceSplit: 'prorata' });
  assert.equal(meter.managed, false);
  assert.equal(meter.defaultVarianceBearer, null);
  assert.equal(meter.defaultVarianceSplit, null);
});

test('compteur — mode, payeur et, s’il est géré, règles d’écart sont obligatoires', async () => {
  await rejectsWith(create({ paymentMode: null }), /à carte ou postpayé/, 400);
  await rejectsWith(create({ billingOwner: null }), /qui paie la facture/, 400);
  await rejectsWith(create({ defaultVarianceBearer: null }), /qui supporte l.écart/, 400);
});

test('décompteur — impossible sans compteur parent (règle explicite de la spécification)', async () => {
  await rejectsWith(create({ kind: 'decompteur', unitPrice: 225 }), /rattaché à un compteur/, 400);
});

test('décompteur — le parent doit être un compteur du même bien et de la même énergie', async () => {
  const sbee = await create({});
  const soneb = await create({ utilityType: 'soneb' });
  await rejectsWith(
    create({ kind: 'decompteur', utilityType: 'soneb', parentMeterId: sbee.id, unitPrice: 225 }),
    /même énergie/, 400,
  );
  const decompteur = await create({ kind: 'decompteur', utilityType: 'soneb', parentMeterId: soneb.id, unitPrice: 300, unitId: fx.unitId });
  await rejectsWith(
    create({ kind: 'decompteur', utilityType: 'soneb', parentMeterId: decompteur.id, unitPrice: 300 }),
    /autre décompteur/, 400,
  );
});

test('décompteur — prix unitaire obligatoire ; toujours suivi par l’entreprise, sans question posée', async () => {
  const parent = await create({});
  await rejectsWith(create({ kind: 'decompteur', parentMeterId: parent.id, unitPrice: 0 }), /prix unitaire/, 400);

  const decompteur = await create({
    kind: 'decompteur', parentMeterId: parent.id, unitPrice: 225, unitId: fx.unitId,
    paymentMode: 'carte', billingOwner: 'locataire',
  });
  assert.equal(decompteur.unitPrice, 225);
  assert.equal(decompteur.paymentMode, null, 'sans objet pour un décompteur');
  assert.equal(decompteur.billingOwner, null);
  assert.equal(decompteur.managed, true, 'un décompteur est toujours suivi par l’entreprise');
  assert.equal(decompteur.parentIsManaged, true);
});

test('un numéro en service ne peut pas désigner deux compteurs de la même énergie', async () => {
  const first = await create({});
  await rejectsWith(create({ meterNumber: first.meterNumber }), /déjà utilisé/, 409);
  // La même étiquette sur l'autre énergie est courante sur le terrain : elle reste permise.
  const other = await create({ utilityType: 'soneb', meterNumber: first.meterNumber });
  assert.equal(other.meterNumber, first.meterNumber);
});

test('une unité ne porte qu’un seul compteur actif par énergie', async () => {
  const premier = await create({ unitId: fx.unitId });

  // Deux compteurs de la même énergie sur la même unité : le cycle mensuel facturerait deux fois.
  await rejectsWith(create({ unitId: fx.unitId }), /déjà un compteur/, 409);

  // Un décompteur ne contourne pas la règle : il occupe la même place.
  const parent = await create({});
  await rejectsWith(
    create({ kind: 'decompteur', parentMeterId: parent.id, unitPrice: 225, unitId: fx.unitId }),
    /n.en porte qu.un seul/, 409,
  );

  // L'autre énergie reste libre : une unité a normalement l'électricité ET l'eau.
  const eau = await create({
    utilityType: 'soneb', unitId: fx.unitId, billingOwner: 'locataire',
    defaultVarianceBearer: null, defaultVarianceSplit: null,
  });
  assert.equal(eau.unitId, fx.unitId);

  // Le message doit nommer le compteur qui occupe la place, sinon il n'aide personne.
  await assert.rejects(create({ unitId: fx.unitId }), (err) => {
    assert.match(err.message, new RegExp(premier.meterNumber));
    return true;
  });

  // Les parties communes du bien ne sont pas concernées : plusieurs compteurs y sont légitimes.
  await create({});
  await create({});
});

test('une unité ne porte qu’un seul compteur actif — la base le refuse aussi', async () => {
  const premier = await create({ unitId: fx.unitId });
  await assert.rejects(
    pool.query(
      `INSERT INTO utility_meters
         (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
          meter_number, start_index, start_index_date, created_by)
       VALUES (:t, :p, :u, 'sbee', 'compteur', 'postpaye', 'entreprise', :n, 0, :d, :by)`,
      { t: fx.tenantId, p: fx.propertyId, u: fx.unitId, n: num(), d: today, by: fx.dgId },
    ),
    /Duplicate entry/,
    'un chemin qui contourne le service doit buter sur la contrainte',
  );
  assert.ok(premier.id);
});

test('un compteur remplacé libère la place de son unité', async () => {
  const ancien = await create({ unitId: fx.unitId });

  // Le remplacement reste possible : l'ancien quitte le service avant que le nouveau n'arrive.
  const nouveau = await meters.replaceMeter(fx.tenantId, fx.dgId, ancien.id, null, {
    replacedAt: today, meterNumber: num(), startIndex: 0,
  });
  assert.equal(nouveau.unitId, fx.unitId);
  assert.notEqual(nouveau.id, ancien.id);

  const [[old]] = await pool.query(
    'SELECT status, replaced_by_meter_id FROM utility_meters WHERE id = :id', { id: ancien.id },
  );
  assert.equal(old.status, 'remplace');
  assert.equal(old.replaced_by_meter_id, nouveau.id, 'le lien vers le remplaçant doit être posé');

  // Et la place est bien prise par le nouveau, pas libre pour autant.
  await rejectsWith(create({ unitId: fx.unitId }), /déjà un compteur/, 409);
});

test('déplacer un compteur sur une unité déjà pourvue est refusé', async () => {
  const [u2] = await pool.query(
    "INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by) VALUES (:t,:p,'U-DEUX','studio','libre',1000,:by)",
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  try {
    await create({ unitId: fx.unitId });
    const second = await create({ unitId: u2.insertId });
    await rejectsWith(
      meters.updateMeter(fx.tenantId, fx.dgId, second.id, null, { unitId: fx.unitId, startIndexDate: today }),
      /déjà un compteur/, 409,
    );
    // Se modifier soi-même sans bouger d'unité reste permis : il ne se fait pas obstacle à lui-même.
    const inchange = await meters.updateMeter(fx.tenantId, fx.dgId, second.id, null, baseMeter({
      unitId: u2.insertId, meterNumber: second.meterNumber, notes: 'Révisé',
    }));
    assert.equal(inchange.unitId, u2.insertId);
    assert.equal(inchange.notes, 'Révisé');
  } finally {
    await pool.query('DELETE FROM utility_meters WHERE unit_id = :u', { u: u2.insertId });
    await pool.query('DELETE FROM property_units WHERE id = :id', { id: u2.insertId });
  }
});

test('une unité d’un autre bien est refusée', async () => {
  const [p2] = await pool.query(
    "INSERT INTO properties (tenant_id, code, owner_id, address, property_type, created_by) VALUES (:t,'BIEN-AUTRE',:o,'Ailleurs','immeuble',:by)",
    { t: fx.tenantId, o: fx.ownerId, by: fx.dgId },
  );
  const [u2] = await pool.query(
    "INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by) VALUES (:t,:p,'U-AUTRE','studio','libre',1000,:by)",
    { t: fx.tenantId, p: p2.insertId, by: fx.dgId },
  );
  await rejectsWith(create({ unitId: u2.insertId }), /n.appartient pas à ce bien/, 400);
  await pool.query('DELETE FROM properties WHERE id = :id', { id: p2.insertId });
});

test('changement de compteur — l’ancien est conservé, les décompteurs suivent le nouveau', async () => {
  const parent = await create({});
  const child = await create({ kind: 'decompteur', parentMeterId: parent.id, unitPrice: 225, unitId: fx.unitId });

  const replacement = await meters.replaceMeter(fx.tenantId, fx.dgId, parent.id, null, {
    replacedAt: today, meterNumber: num(), startIndex: 0,
  });
  assert.notEqual(replacement.id, parent.id);
  assert.equal(replacement.billingOwner, 'entreprise', 'les réglages de l’ancien sont repris');

  const [[old]] = await pool.query('SELECT status, replaced_by_meter_id FROM utility_meters WHERE id = :id', { id: parent.id });
  assert.equal(old.status, 'remplace', 'l’historique de l’ancien compteur reste');
  assert.equal(old.replaced_by_meter_id, replacement.id);

  const [[moved]] = await pool.query('SELECT parent_meter_id FROM utility_meters WHERE id = :id', { id: child.id });
  assert.equal(moved.parent_meter_id, replacement.id, 'le décompteur ne doit jamais se retrouver orphelin');

  await rejectsWith(meters.replaceMeter(fx.tenantId, fx.dgId, parent.id, null, { replacedAt: today }), /déjà été remplacé/, 409);
});

test('suppression — refusée dès que des décompteurs sont rattachés', async () => {
  const parent = await create({});
  await create({ kind: 'decompteur', parentMeterId: parent.id, unitPrice: 225, unitId: fx.unitId });
  await rejectsWith(meters.deleteMeter(fx.tenantId, parent.id, null), /décompteurs sont rattachés/, 409);
});

test('la fiche du bien range les compteurs : ceux du bien d’abord, puis chaque unité', async () => {
  const parent = await create({ meterNumber: 'PRINCIPAL' });
  await create({ kind: 'decompteur', parentMeterId: parent.id, unitPrice: 225, unitId: fx.unitId });
  await create({ utilityType: 'soneb', billingOwner: 'locataire', unitId: fx.unitId, defaultVarianceBearer: null, defaultVarianceSplit: null });

  const view = await meters.listPropertyMeters(fx.tenantId, fx.propertyId, null);
  assert.equal(view.propertyMeters.length, 1);
  assert.equal(view.propertyMeters[0].meterNumber, 'PRINCIPAL');
  const unit = view.units.find((u) => u.id === fx.unitId);
  assert.equal(unit.meters.length, 2);
  assert.equal(unit.meters[0].managed, true, 'les compteurs gérés passent en premier');
});

test('un bien d’une autre entreprise reste introuvable', async () => {
  const other = await createBareFixture();
  try {
    await rejectsWith(meters.listPropertyMeters(fx.tenantId, other.propertyId, null), /introuvable/, 404);
    const meter = await meters.createMeter(other.tenantId, other.dgId, other.propertyId, null, baseMeter());
    await rejectsWith(meters.updateMeter(fx.tenantId, fx.dgId, meter.id, null, { startIndexDate: today }), /introuvable/, 404);
  } finally {
    await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', { t: other.tenantId });
    await teardown(other.tenantId);
  }
});

test('migration 155 — le parc déjà saisi est repris : compteur du bien, décompteurs, index du dernier relevé', async () => {
  await pool.query(
    `UPDATE properties SET sbee_submetered = 1, sbee_unit_price = 225, sbee_main_meter_number = :n,
            soneb_submetered = 0, soneb_main_meter_number = NULL, sbee_loss_allocation = 'prorata'
     WHERE id = :id`,
    { n: `PRINC-${Date.now()}`, id: fx.propertyId },
  );
  await pool.query('UPDATE property_units SET sbee_meter_number = :n, soneb_meter_number = :s WHERE id = :id', {
    n: `DEC-${Date.now()}`, s: `EAU-${Date.now()}`, id: fx.unitId,
  });
  // Un relevé passé : l'index de départ doit repartir de là, pas de zéro.
  const [batch] = await pool.query(
    `INSERT INTO utility_reading_batches (tenant_id, property_id, utility_type, period_start, period_end, unit_price, main_reading_end, recorded_by)
     VALUES (:t, :p, 'sbee', '2026-10-01', '2026-10-31', 225, 8400, :by)`,
    { t: fx.tenantId, p: fx.propertyId, by: fx.dgId },
  );
  await pool.query(
    `INSERT INTO utility_readings (tenant_id, batch_id, unit_id, reading_start, reading_end, amount)
     VALUES (:t, :b, :u, 100, 180, 18000)`,
    { t: fx.tenantId, b: batch.insertId, u: fx.unitId },
  );

  const [[{ maxId }]] = await pool.query('SELECT COALESCE(MAX(id), 0) AS maxId FROM utility_meters');
  const sql = fs.readFileSync(path.join(__dirname, '../src/db/migrations/155_utility_meters.sql'), 'utf8');
  const statements = sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n').split(/;\s*$/m)
    .map((s) => s.trim()).filter((s) => s.startsWith('INSERT INTO utility_meters'));
  assert.equal(statements.length, 4, 'les 4 reprises de la migration');
  for (const statement of statements) await pool.query(statement);

  try {
    const view = await meters.listPropertyMeters(fx.tenantId, fx.propertyId, null);
    assert.equal(view.propertyMeters.length, 1, 'un seul compteur de bien : l’électricité (l’eau n’était pas configurée)');
    const principal = view.propertyMeters[0];
    assert.equal(principal.utilityType, 'sbee');
    assert.equal(principal.managed, true, 'l’entreprise saisissait déjà sa facture : compteur géré');
    assert.equal(principal.paymentMode, 'postpaye');
    assert.equal(principal.startIndex, 8400, 'index repris du dernier relevé du compteur principal');
    assert.equal(principal.defaultVarianceBearer, 'locataires', 'la répartition « prorata » configurée est conservée');

    const unit = view.units.find((u) => u.id === fx.unitId);
    const elec = unit.meters.find((m) => m.utilityType === 'sbee');
    assert.equal(elec.kind, 'decompteur', 'bien en sous-comptage : l’unité porte un décompteur');
    assert.equal(elec.parentMeterId, principal.id);
    assert.equal(elec.unitPrice, 225, 'prix unitaire du bien repris');
    assert.equal(elec.startIndex, 180, 'index repris du dernier relevé de l’unité');

    const eau = unit.meters.find((m) => m.utilityType === 'soneb');
    assert.equal(eau.kind, 'compteur', 'sans sous-comptage, l’unité porte son propre compteur');
    assert.equal(eau.managed, false, 'le locataire paie lui-même : compteur enregistré');
  } finally {
    await pool.query('DELETE FROM utility_meters WHERE id > :maxId AND tenant_id <> :t', { maxId, t: fx.tenantId });
    await pool.query('DELETE FROM utility_readings WHERE batch_id = :b', { b: batch.insertId });
    await pool.query('DELETE FROM utility_reading_batches WHERE id = :b', { b: batch.insertId });
    await pool.query('UPDATE property_units SET sbee_meter_number = NULL, soneb_meter_number = NULL WHERE id = :id', { id: fx.unitId });
  }
});
