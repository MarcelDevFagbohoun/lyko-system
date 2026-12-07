'use strict';

/**
 * Double encaissement du même loyer (bug signalé par l'utilisateur le 2026-11-13).
 *
 * Un ancien locataire enregistré aujourd'hui voit son suivi normal des loyers démarrer AU MOIS EN
 * COURS. Le sélecteur d'impayés à l'entrée proposait pourtant ce même mois : le loyer était alors
 * réclamé deux fois — une fois dans le registre des paiements, une fois dans « Impayés existants à
 * l'entrée » — et pouvait être encaissé deux fois (144 000 FCFA réclamés 288 000).
 *
 * Couvre : le refus à la création (`rentTracking.js` `assertOpeningDebtMonthsNotBilledTwice`, branché
 * dans `prepareLeaseTerms`), le refus de règlement pour les baux créés AVANT le correctif
 * (`leasePayments.js` `payOpeningDebtItem`), et le nettoyage des doublons déjà en base
 * (migration 154).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { pool, closePool } = require('../src/config/db');
const { createRenter } = require('../src/services/renters');
const { payOpeningDebtItem } = require('../src/services/leasePayments');
const { firstRentCycleMonth } = require('../src/services/rentTracking');
const { createBareFixture, teardown } = require('./gl/fixtures');

const RENT = 144000;
const monthOffset = (n) => {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};
const THIS_MONTH = monthOffset(0);
const LAST_MONTH = monthOffset(-1);
const TWO_MONTHS_AGO = monthOffset(-2);

let fx;
let unitSeq = 0;

/** Une unité libre neuve (la fixture en occupe déjà une avec son propre bail). */
async function freeUnit() {
  unitSeq += 1;
  const [u] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, status, monthly_rent, created_by)
     VALUES (:t, :p, :code, 'studio', 'libre', :rent, :by)`,
    { t: fx.tenantId, p: fx.propertyId, code: `U-DBL-${unitSeq}`, rent: RENT, by: fx.dgId },
  );
  return u.insertId;
}

/** Ancien locataire (entré en 2024), enregistré aujourd'hui — le cas du bug. */
async function createOldTenant(openingDebtItems) {
  return createRenter(fx.tenantId, fx.dgId, null, {
    firstName: 'Dagla', lastName: `TEST${unitSeq}`, phone: `0191${String(Date.now()).slice(-6)}`,
    unitId: await freeUnit(), startDate: '2024-01-15', monthlyRent: RENT, rentDueDay: 5,
    depositAmount: 0, entryFeeAmount: 0, entryProration: 'aucun', upToDateAtOnboarding: false,
    additionalDeposits: {}, openingDebtItems,
  });
}

const leaseIdOf = (created) => created.lease?.id ?? created.leaseId ?? created.id;

before(async () => { fx = await createBareFixture(); });
after(async () => { await teardown(fx.tenantId); await closePool(); });

test('un ancien locataire enregistré aujourd’hui voit son suivi de loyer démarrer au mois en cours', () => {
  const firstBilled = firstRentCycleMonth({
    startDate: '2024-01-15', createdAt: new Date(), upToDateAtOnboarding: false,
    entryProration: 'aucun', rentDueDay: 5,
  });
  assert.equal(firstBilled, THIS_MONTH, 'c’est ce mois-là que le registre des paiements réclame déjà');
});

test('création — un loyer impayé déclaré sur un mois déjà facturé par le suivi normal est refusé', async () => {
  await assert.rejects(
    () => createOldTenant([{ debtType: 'loyer', periodMonth: THIS_MONTH, amount: RENT }]),
    (err) => {
      assert.equal(err.status, 400);
      assert.match(err.message, /déjà réclamé par le suivi normal/);
      assert.match(err.message, /encaissé deux fois/);
      return true;
    },
  );
  const [[{ n }]] = await pool.query(
    "SELECT COUNT(*) AS n FROM lease_opening_debt_items WHERE tenant_id = :t AND period_month = :m AND debt_type = 'loyer'",
    { t: fx.tenantId, m: THIS_MONTH },
  );
  assert.equal(Number(n), 0, 'rien ne doit avoir été créé');
});

test('création — les mois ANTÉRIEURS restent acceptés : c’est la raison d’être des impayés à l’entrée', async () => {
  const created = await createOldTenant([
    { debtType: 'loyer', periodMonth: TWO_MONTHS_AGO, amount: RENT },
    { debtType: 'loyer', periodMonth: LAST_MONTH, amount: RENT },
  ]);
  const leaseId = leaseIdOf(created);
  const [[lease]] = await pool.query('SELECT opening_debt_amount FROM leases WHERE id = :id', { id: leaseId });
  assert.equal(Number(lease.opening_debt_amount), RENT * 2);
});

test('création — les autres types (SBEE, SONEB, poubelle, autre) gardent le mois en cours : jamais facturés par le suivi des loyers', async () => {
  const created = await createOldTenant([
    { debtType: 'sbee', periodMonth: THIS_MONTH, amount: 12500 },
    { debtType: 'poubelle', periodMonth: THIS_MONTH, amount: 2000 },
  ]);
  const [items] = await pool.query(
    'SELECT debt_type FROM lease_opening_debt_items WHERE lease_id = :id',
    { id: leaseIdOf(created) },
  );
  assert.deepEqual(items.map((i) => i.debt_type).sort(), ['poubelle', 'sbee']);
});

test('règlement — un poste loyer en doublon hérité d’avant le correctif ne peut plus être encaissé', async () => {
  // Bail créé AVANT le correctif : le poste est inséré directement, comme il l'aurait été à l'époque.
  const created = await createOldTenant([{ debtType: 'loyer', periodMonth: LAST_MONTH, amount: RENT }]);
  const leaseId = leaseIdOf(created);
  const [stale] = await pool.query(
    `INSERT INTO lease_opening_debt_items (tenant_id, lease_id, debt_type, period_month, amount, created_by)
     VALUES (:t, :l, 'loyer', :m, :amount, :by)`,
    { t: fx.tenantId, l: leaseId, m: THIS_MONTH, amount: RENT, by: fx.dgId },
  );
  await pool.query('UPDATE leases SET opening_debt_amount = opening_debt_amount + :a WHERE id = :id', { a: RENT, id: leaseId });

  const payload = { amount: RENT, paymentMethod: 'mobile_money', paidAt: new Date().toISOString().slice(0, 10) };
  await assert.rejects(
    () => payOpeningDebtItem(fx.tenantId, fx.dgId, leaseId, stale.insertId, null, payload),
    (err) => {
      assert.equal(err.status, 409, `erreur inattendue : ${err.message}`);
      assert.match(err.message, /Enregistrer un paiement/);
      return true;
    },
  );
  const [[{ n }]] = await pool.query(
    'SELECT COUNT(*) AS n FROM lease_opening_debt_item_payments WHERE item_id = :id', { id: stale.insertId },
  );
  assert.equal(Number(n), 0, 'aucun encaissement ne doit avoir eu lieu');

  // Le poste légitime du mois précédent, lui, reste réglable normalement.
  const [[legit]] = await pool.query(
    "SELECT id FROM lease_opening_debt_items WHERE lease_id = :l AND period_month = :m AND debt_type = 'loyer'",
    { l: leaseId, m: LAST_MONTH },
  );
  const ok = await payOpeningDebtItem(fx.tenantId, fx.dgId, leaseId, legit.id, null, payload);
  assert.ok(ok.paymentId, 'un impayé à l’entrée d’un mois antérieur s’encaisse toujours');
  assert.equal(ok.itemRemaining, 0);
});

test('migration 154 — supprime les doublons non réglés, garde les postes légitimes et ceux déjà encaissés', async () => {
  const created = await createOldTenant([{ debtType: 'loyer', periodMonth: LAST_MONTH, amount: RENT }]);
  const leaseId = leaseIdOf(created);
  const add = async (debtType, periodMonth, amount) => {
    const [r] = await pool.query(
      `INSERT INTO lease_opening_debt_items (tenant_id, lease_id, debt_type, period_month, amount, created_by)
       VALUES (:t, :l, :type, :m, :amount, :by)`,
      { t: fx.tenantId, l: leaseId, type: debtType, m: periodMonth, amount, by: fx.dgId },
    );
    return r.insertId;
  };
  const doublonNonRegle = await add('loyer', THIS_MONTH, RENT);
  const doublonDejaRegle = await add('loyer', THIS_MONTH, RENT);
  const chargeDuMois = await add('sbee', THIS_MONTH, 12500);
  await pool.query('UPDATE leases SET opening_debt_amount = :a WHERE id = :id', { a: RENT * 3 + 12500, id: leaseId });

  // Le doublon déjà encaissé porte une écriture comptable réelle : il doit survivre intact.
  const [payment] = await pool.query(
    `INSERT INTO lease_opening_debt_payments (tenant_id, lease_id, amount, payment_method, paid_at, recorded_by)
     VALUES (:t, :l, :a, 'especes', CURDATE(), :by)`,
    { t: fx.tenantId, l: leaseId, a: RENT, by: fx.dgId },
  );
  await pool.query(
    `INSERT INTO lease_opening_debt_item_payments (tenant_id, item_id, lease_payment_id, amount, recorded_by)
     VALUES (:t, :item, :p, :a, :by)`,
    { t: fx.tenantId, item: doublonDejaRegle, p: payment.insertId, a: RENT, by: fx.dgId },
  );

  // Rejoue la migration telle qu'elle est écrite (même découpage que `migrate.js`).
  const sql = fs.readFileSync(path.join(__dirname, '../src/db/migrations/154_fix_rent_billed_twice.sql'), 'utf8');
  for (const statement of sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n').split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) {
    await pool.query(statement);
  }

  const [remaining] = await pool.query(
    'SELECT id, debt_type, period_month FROM lease_opening_debt_items WHERE lease_id = :l ORDER BY id', { l: leaseId },
  );
  const ids = remaining.map((r) => r.id);
  assert.ok(!ids.includes(doublonNonRegle), 'le doublon non réglé est supprimé');
  assert.ok(ids.includes(doublonDejaRegle), 'le doublon déjà encaissé est conservé (écriture comptable réelle)');
  assert.ok(ids.includes(chargeDuMois), 'une charge SBEE du mois en cours n’est pas un doublon');
  assert.ok(remaining.some((r) => r.period_month === LAST_MONTH), 'le poste légitime du mois précédent est conservé');

  const [[lease]] = await pool.query('SELECT opening_debt_amount FROM leases WHERE id = :id', { id: leaseId });
  assert.equal(
    Number(lease.opening_debt_amount), RENT * 2 + 12500,
    'le total est recalculé sans le doublon supprimé, et jamais sous ce qui a déjà été encaissé',
  );
});
