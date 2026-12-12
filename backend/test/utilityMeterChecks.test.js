'use strict';

/**
 * Charges locatives, étape 4/5 : le suivi des compteurs ENREGISTRÉS (spécification du 2026-12-07).
 *
 * Ce que ces tests protègent :
 *   1. la vérification se CORRIGE et ne se double pas — l'historique de sortie doit montrer un seul
 *      état par mois, pas trois versions contradictoires ;
 *   2. un impayé porte toujours son montant : c'est ce chiffre qu'on relira avant de rendre la
 *      caution SBEE/SONEB ;
 *   3. l'historique suit le BAIL, pour que le jour de la sortie on sache ce que le locataire laisse ;
 *   4. on ne vérifie que ce qui se vérifie : ni un décompteur, ni un compteur payé par l'entreprise.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const meters = require('../src/services/utilityMeters');
const checks = require('../src/services/utilityMeterChecks');
const cycle = require('../src/services/utilityMeterCycle');
const { runUtilityMeterCycleJob } = require('../src/jobs/utilityMeterCycleJob');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
let seq = 0;
const today = new Date().toISOString().slice(0, 10);
const month = today.slice(0, 7);
const num = () => `R${Date.now()}${(seq += 1)}`;

const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

/** Un compteur ENREGISTRÉ sur l'unité louée : le locataire paie la SBEE lui-même. */
const registeredMeter = (utilityType = 'sbee') =>
  meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType,
    kind: 'compteur',
    paymentMode: 'postpaye',
    billingOwner: 'locataire',
    unitId: fx.unitId,
    meterNumber: num(),
    startIndex: 0,
    startIndexDate: '2026-01-01',
  });

const clean = async () => {
  const p = { t: fx.tenantId };
  await pool.query('DELETE FROM utility_meter_checks WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_readings WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meter_invoices WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM utility_meters WHERE tenant_id = :t', p);
  await pool.query('DELETE FROM gl_notifications WHERE tenant_id = :t', p);
};

before(async () => { fx = await createBareFixture(); });
beforeEach(clean);
after(async () => {
  await clean();
  await teardown(fx.tenantId);
  await closePool();
});

// ── Saisie ───────────────────────────────────────────────────────────────

test('à jour — l’état le plus simple, sans montant', async () => {
  const meter = await registeredMeter();
  const check = await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'a_jour' });
  assert.equal(check.status, 'a_jour');
  assert.equal(check.statusLabel, 'À jour');
  assert.equal(check.amountDue, null);
  assert.equal(check.leaseId, fx.leaseId, 'rattaché au bail en cours : c’est lui qui le relira à la sortie');
  assert.equal(check.checkedOn, today);
});

test('impayé — le montant est exigé, c’est le chiffre qu’on relira à la sortie', async () => {
  const meter = await registeredMeter();
  await rejectsWith(
    checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'impaye' }),
    /montant de la facture impayée/,
    400,
  );
  const check = await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, {
    periodMonth: month, status: 'impaye', amountDue: 45000,
  });
  assert.equal(check.amountDue, 45000);
});

test('coupé — pas de montant : la régie n’a pas encore chiffré le rebranchement', async () => {
  const meter = await registeredMeter();
  const check = await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, {
    periodMonth: month, status: 'coupe', amountDue: 99000, notes: 'Coupé depuis le 12',
  });
  assert.equal(check.status, 'coupe');
  assert.equal(check.amountDue, null, 'le montant envoyé par erreur est ignoré, pas enregistré');
  assert.equal(check.notes, 'Coupé depuis le 12');
});

test('deux saisies le même mois — la seconde CORRIGE la première, elle ne s’ajoute pas', async () => {
  const meter = await registeredMeter();
  await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'coupe' });
  const fixed = await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'a_jour' });
  assert.equal(fixed.status, 'a_jour');

  const history = await checks.getMeterChecks(fx.tenantId, null, meter.id);
  assert.equal(history.length, 1, 'un seul état par mois dans l’historique');
  assert.equal(history[0].status, 'a_jour', 'c’est l’état de fin de mois qui fait foi');
});

// ── Ce qui ne se vérifie pas ─────────────────────────────────────────────

test('refusé sur un compteur géré et sur un décompteur', async () => {
  const managed = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata',
  });
  await rejectsWith(
    checks.recordCheck(fx.tenantId, fx.dgId, null, managed.id, { periodMonth: month, status: 'a_jour' }),
    /payé par l’entreprise/,
    400,
  );

  const sub = await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'sbee', kind: 'decompteur', unitId: fx.unitId, parentMeterId: managed.id,
    unitPrice: 150, meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
  });
  await rejectsWith(
    checks.recordCheck(fx.tenantId, fx.dgId, null, sub.id, { periodMonth: month, status: 'a_jour' }),
    /décompteur se relève/,
    400,
  );
});

test('portée agent — un compteur hors portefeuille reste invisible (404, jamais 403)', async () => {
  const meter = await registeredMeter();
  const [other] = await pool.query(
    "INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash) VALUES (:t, 'agent', 'Agent', 'Autre', :phone, 'x')",
    { t: fx.tenantId, phone: `08${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  await rejectsWith(
    checks.recordCheck(fx.tenantId, fx.dgId, other.insertId, meter.id, { periodMonth: month, status: 'a_jour' }),
    /Bien introuvable/,
    404,
  );
  await pool.query('DELETE FROM users WHERE id = :id', { id: other.insertId });
});

// ── Vue du bien ──────────────────────────────────────────────────────────

test('vue du bien — les compteurs pas encore vérifiés sortent avec leur dernier état connu', async () => {
  const meter = await registeredMeter();
  await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, {
    periodMonth: '2026-10', status: 'coupe', notes: 'Coupé en octobre',
  });

  const view = await checks.getPropertyChecks(fx.tenantId, null, fx.propertyId, '2026-11');
  assert.equal(view.meters.length, 1);
  assert.equal(view.meters[0].check, null, 'novembre n’est pas encore vérifié');
  assert.equal(view.meters[0].lastKnown.status, 'coupe', 'mais octobre dit qu’il est coupé — ça ne doit pas se cacher');
  assert.equal(view.meters[0].lastKnown.periodMonth, '2026-10');
  assert.ok(view.meters[0].renterName, 'on sait à qui parler');
});

test('vue du bien — un compteur géré n’y figure pas : il se suit autrement', async () => {
  await meters.createMeter(fx.tenantId, fx.dgId, fx.propertyId, null, {
    utilityType: 'soneb', kind: 'compteur', paymentMode: 'postpaye', billingOwner: 'entreprise',
    meterNumber: num(), startIndex: 0, startIndexDate: '2026-01-01',
    defaultVarianceBearer: 'proprietaire', defaultVarianceSplit: 'prorata',
  });
  const view = await checks.getPropertyChecks(fx.tenantId, null, fx.propertyId, month);
  assert.equal(view.meters.length, 0);
});

// ── Historique à la sortie ───────────────────────────────────────────────

test('historique du bail — ce qu’on regarde avant de rendre la caution SBEE/SONEB', async () => {
  const sbee = await registeredMeter('sbee');
  const soneb = await registeredMeter('soneb');
  await checks.recordCheck(fx.tenantId, fx.dgId, null, sbee.id, { periodMonth: '2026-09', status: 'a_jour' });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, sbee.id, { periodMonth: '2026-10', status: 'impaye', amountDue: 30000 });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, sbee.id, { periodMonth: '2026-11', status: 'impaye', amountDue: 52000 });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, soneb.id, { periodMonth: '2026-11', status: 'a_jour' });

  const history = await checks.getLeaseChecks(fx.tenantId, null, fx.leaseId);
  assert.equal(history.checks.length, 4);
  assert.equal(history.checks[0].periodMonth, '2026-11', 'du plus récent au plus ancien');
  assert.equal(history.needsAttention, true, 'la main doit s’arrêter avant de rendre la caution');

  const electricite = history.summaries.find((s) => s.meterId === sbee.id);
  assert.equal(electricite.lastStatus, 'impaye');
  assert.equal(electricite.lastMonth, '2026-11');
  assert.equal(electricite.lastAmountDue, 52000, 'le montant le plus récent, pas celui d’octobre');
  assert.equal(electricite.monthsImpaye, 2, 'deux mois d’impayé : ce n’est pas un oubli, c’est une habitude');

  const eau = history.summaries.find((s) => s.meterId === soneb.id);
  assert.equal(eau.lastStatus, 'a_jour');
  assert.equal(eau.monthsImpaye, 0);
});

test('historique du bail — tout à jour : rien n’arrête la restitution de la caution', async () => {
  const meter = await registeredMeter();
  await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: '2026-10', status: 'impaye', amountDue: 20000 });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: '2026-11', status: 'a_jour' });
  const history = await checks.getLeaseChecks(fx.tenantId, null, fx.leaseId);
  assert.equal(history.needsAttention, false, 'il a fini par payer : le dernier état est ce qui compte');
  assert.equal(history.summaries[0].monthsImpaye, 1, 'mais octobre reste visible');
});

test('historique du bail — une unité vide n’empêche rien, et la trace survit au bail', async () => {
  const meter = await registeredMeter();
  await pool.query("UPDATE leases SET status = 'ended' WHERE id = :id", { id: fx.leaseId });
  try {
    const check = await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'coupe' });
    assert.equal(check.leaseId, null, 'unité vide : rattaché à personne');
    const view = await checks.getPropertyChecks(fx.tenantId, null, fx.propertyId, month);
    assert.equal(view.meters[0].check.status, 'coupe', 'un compteur coupé dans un logement vide se répare avant de relouer');
  } finally {
    await pool.query("UPDATE leases SET status = 'active' WHERE id = :id", { id: fx.leaseId });
  }
});

// ── Parc en souffrance ───────────────────────────────────────────────────

test('compteurs en souffrance — seuls ceux dont le DERNIER état n’est pas « à jour »', async () => {
  const bad = await registeredMeter('sbee');
  const good = await registeredMeter('soneb');
  await checks.recordCheck(fx.tenantId, fx.dgId, null, bad.id, { periodMonth: '2026-10', status: 'impaye', amountDue: 15000 });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, bad.id, { periodMonth: '2026-11', status: 'coupe' });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, good.id, { periodMonth: '2026-10', status: 'impaye', amountDue: 8000 });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, good.id, { periodMonth: '2026-11', status: 'a_jour' });

  const troubled = await checks.getTroubledMeters(fx.tenantId, null);
  assert.equal(troubled.length, 1, 'celui qui a payé depuis ne doit plus apparaître');
  assert.equal(troubled[0].meterId, bad.id);
  assert.equal(troubled[0].status, 'coupe');
  assert.equal(troubled[0].periodMonth, '2026-11');
});

// ── « À faire » et rappels ───────────────────────────────────────────────

test('À faire — un bien dont les compteurs enregistrés ne sont pas vérifiés apparaît', async () => {
  const meter = await registeredMeter();
  let todo = await cycle.getMonthTodo(fx.tenantId, null, month);
  const line = todo.properties.find((p) => p.propertyId === fx.propertyId);
  assert.ok(line, 'le bien est listé');
  assert.equal(line.checksMissing, 1);
  assert.equal(line.registeredMeters, 1);

  await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'a_jour' });
  todo = await cycle.getMonthTodo(fx.tenantId, null, month);
  assert.equal(todo.properties.find((p) => p.propertyId === fx.propertyId), undefined, 'plus rien à faire');
});

test('rappel — envoyé le jour de relevé, une seule fois, et seulement s’il reste à vérifier', async () => {
  const meter = await registeredMeter();
  await pool.query('UPDATE tenants SET utility_reading_day = :day WHERE id = :t', {
    day: Number(today.slice(8, 10)), t: fx.tenantId,
  });

  await runUtilityMeterCycleJob({ tenantIds: [fx.tenantId], today });
  let [rows] = await pool.query(
    "SELECT type FROM gl_notifications WHERE tenant_id = :t AND type = 'utility_check_day'",
    { t: fx.tenantId },
  );
  assert.equal(rows.length, 1, 'un cabinet qui n’a QUE des compteurs enregistrés reçoit quand même son rappel');

  await runUtilityMeterCycleJob({ tenantIds: [fx.tenantId], today });
  [rows] = await pool.query(
    "SELECT type FROM gl_notifications WHERE tenant_id = :t AND type = 'utility_check_day'",
    { t: fx.tenantId },
  );
  assert.equal(rows.length, 1, 'dédoublonné sur (entreprise, type, jour)');

  // Une fois vérifié, plus de rappel du tout.
  await pool.query('DELETE FROM gl_notifications WHERE tenant_id = :t', { t: fx.tenantId });
  await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, { periodMonth: month, status: 'a_jour' });
  await runUtilityMeterCycleJob({ tenantIds: [fx.tenantId], today });
  const [[count]] = await pool.query(
    "SELECT COUNT(*) AS n FROM gl_notifications WHERE tenant_id = :t AND type = 'utility_check_day'",
    { t: fx.tenantId },
  );
  assert.equal(Number(count.n), 0);
});

// ── Suppression ──────────────────────────────────────────────────────────

test('suppression — une vérification n’engage aucun argent, elle s’efface sans condition', async () => {
  const meter = await registeredMeter();
  const check = await checks.recordCheck(fx.tenantId, fx.dgId, null, meter.id, {
    periodMonth: month, status: 'impaye', amountDue: 12000,
  });
  await checks.deleteCheck(fx.tenantId, null, check.id);
  assert.equal((await checks.getMeterChecks(fx.tenantId, null, meter.id)).length, 0);
});
