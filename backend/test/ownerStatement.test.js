'use strict';

/**
 * Relevé mensuel du propriétaire.
 *
 * La fiche propriétaire n'affichait que des cumuls depuis toujours. À la question « et en
 * novembre, il est sorti combien ? », l'application n'avait pas de réponse : il fallait
 * reconstituer à la main depuis l'historique des versements. Demande du 2026-12-11.
 *
 * Le risque d'un tel écran est de produire un second calcul qui diverge de celui du séquestre :
 * deux chiffres contradictoires sur la même page valent moins que pas de chiffre du tout. D'où le
 * test central ici — le solde cumulé de la dernière ligne DOIT être, au franc près, le « Détenu
 * actuellement » de `getEscrowBalances`.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { pool } = require('../src/config/db');
const { createBareFixture, setCommissionRate, teardown } = require('./gl/fixtures');
const { getOwnerMonthlyStatement, monthLabel } = require('../src/services/ownerStatement');
const { getEscrowBalances } = require('../src/services/commission');

// Sans ce crochet, la connexion MySQL reste ouverte et le lanceur de tests ne rend jamais la main :
// la suite paraît se bloquer alors que tout est passé.
after(async () => {
  const { closePool } = require('../src/config/db');
  await closePool();
});

/** Scénario sur trois mois, avec de quoi faire bouger chaque colonne. */
async function seedThreeMonths(f) {
  await setCommissionRate(f.tenantId, f.ownerId, f.dgId, 10);

  const rent = (paidAt, amount, month) => pool.query(
    `INSERT INTO rent_payments (tenant_id, lease_id, amount, paid_at, covers_month, covers_period_start, payment_method, recorded_by)
     VALUES (:tenantId, :leaseId, :amount, :paidAt, :month, :periodStart, 'especes', :by)`,
    { tenantId: f.tenantId, leaseId: f.leaseId, amount, paidAt, month, periodStart: `${month}-01`, by: f.dgId },
  );
  const payout = (paidAt, amount) => pool.query(
    `INSERT INTO owner_payouts (tenant_id, owner_id, amount, paid_at, period_label, payment_method, recorded_by)
     VALUES (:tenantId, :ownerId, :amount, :paidAt, :label, 'especes', :by)`,
    { tenantId: f.tenantId, ownerId: f.ownerId, amount, paidAt, label: paidAt.slice(0, 7), by: f.dgId },
  );
  const expense = (paidAt, amount) => pool.query(
    `INSERT INTO expenses (tenant_id, property_id, label, amount, expense_date, paid_at, payment_status, payment_method, recorded_by)
     VALUES (:tenantId, :propertyId, 'Réparation', :amount, :paidAt, :paidAt, 'paid', 'especes', :by)`,
    { tenantId: f.tenantId, propertyId: f.propertyId, amount, paidAt, by: f.dgId },
  );

  // Septembre : un loyer, rien versé.
  await rent('2026-09-05', 50000, '2026-09');
  // Octobre : un loyer, une dépense, et un versement.
  await rent('2026-10-05', 50000, '2026-10');
  await expense('2026-10-12', 10000);
  await payout('2026-10-28', 30000);
  // Novembre : un loyer seulement.
  await rent('2026-11-05', 50000, '2026-11');
}

test('le relevé mensuel détaille chaque mois et se raccorde au séquestre', async () => {
  const f = await createBareFixture();
  try {
    await seedThreeMonths(f);

    const relevé = await getOwnerMonthlyStatement(f.tenantId, f.ownerId);
    const parMois = new Map(relevé.months.map((m) => [m.ym, m]));

    // Du plus récent au plus ancien : c'est l'ordre de lecture attendu à l'écran.
    assert.deepEqual(relevé.months.map((m) => m.ym), ['2026-11', '2026-10', '2026-09']);
    assert.equal(relevé.months[0].label, 'Novembre 2026');

    // Septembre : 50 000 encaissés, 10 % de commission, rien versé.
    const sept = parMois.get('2026-09');
    assert.equal(sept.rent, 50000);
    assert.equal(sept.expenses, 0);
    assert.equal(sept.commission, 5000);
    assert.equal(sept.ownerShare, 45000);
    assert.equal(sept.paidOut, 0);
    assert.equal(sept.monthRemaining, 45000);
    assert.equal(sept.balance, 45000);

    // Octobre : la dépense réduit la base de commission (40 000 × 10 % = 4 000).
    const oct = parMois.get('2026-10');
    assert.equal(oct.expenses, 10000);
    assert.equal(oct.commission, 4000);
    assert.equal(oct.ownerShare, 36000);
    assert.equal(oct.paidOut, 30000);
    assert.equal(oct.monthRemaining, 6000, 'ce mois-là, il reste 6 000 à lui verser');
    assert.equal(oct.balance, 51000, 'cumulé : les 45 000 de septembre plus les 6 000 d’octobre');

    // Novembre.
    const nov = parMois.get('2026-11');
    assert.equal(nov.ownerShare, 45000);
    assert.equal(nov.paidOut, 0);
    assert.equal(nov.balance, 96000);

    // L'invariant qui compte : la dernière ligne du relevé est le solde du séquestre.
    const escrow = (await getEscrowBalances(f.tenantId)).get(f.ownerId);
    assert.equal(relevé.balance, escrow.balance, 'le relevé et le séquestre doivent dire la même chose');
    assert.equal(relevé.months[0].balance, escrow.balance);

    // Les totaux de bas de tableau doivent être la somme des lignes.
    assert.equal(relevé.totals.rent, 150000);
    assert.equal(relevé.totals.expenses, 10000);
    assert.equal(relevé.totals.paidOut, 30000);
    assert.equal(relevé.totals.ownerShare, 126000);
  } finally {
    await teardown(f.tenantId);
  }
});

test('un propriétaire sans aucun mouvement rend un relevé vide, pas une erreur', async () => {
  const f = await createBareFixture();
  try {
    const relevé = await getOwnerMonthlyStatement(f.tenantId, f.ownerId);
    assert.deepEqual(relevé.months, []);
    assert.equal(relevé.balance, 0);
    assert.equal(relevé.totals.rent, 0);
  } finally {
    await teardown(f.tenantId);
  }
});

test('un mois sans encaissement mais avec versement apparaît quand même', async () => {
  const f = await createBareFixture();
  try {
    await setCommissionRate(f.tenantId, f.ownerId, f.dgId, 10);
    await pool.query(
      `INSERT INTO rent_payments (tenant_id, lease_id, amount, paid_at, covers_month, covers_period_start, payment_method, recorded_by)
       VALUES (:tenantId, :leaseId, 50000, '2026-09-05', '2026-09', '2026-09-01', 'especes', :by)`,
      { tenantId: f.tenantId, leaseId: f.leaseId, by: f.dgId },
    );
    // Versement en octobre d'un loyer encaissé en septembre : le mois d'octobre ne doit pas
    // disparaître du relevé sous prétexte qu'il n'a rien encaissé.
    await pool.query(
      `INSERT INTO owner_payouts (tenant_id, owner_id, amount, paid_at, period_label, payment_method, recorded_by)
       VALUES (:tenantId, :ownerId, 45000, '2026-10-03', '2026-09', 'especes', :by)`,
      { tenantId: f.tenantId, ownerId: f.ownerId, by: f.dgId },
    );

    const relevé = await getOwnerMonthlyStatement(f.tenantId, f.ownerId);
    const oct = relevé.months.find((m) => m.ym === '2026-10');
    assert.ok(oct, 'le mois du versement doit être présent');
    assert.equal(oct.collected, 0);
    assert.equal(oct.paidOut, 45000);
    assert.equal(oct.monthRemaining, -45000, 'ce mois-là on a versé plus qu’encaissé : normal, c’est un arriéré');
    assert.equal(oct.balance, 0, 'cumulé, tout est soldé');

    const escrow = (await getEscrowBalances(f.tenantId)).get(f.ownerId);
    assert.equal(relevé.balance, escrow.balance);
  } finally {
    await teardown(f.tenantId);
  }
});

test('monthLabel écrit le mois en français', () => {
  assert.equal(monthLabel('2026-01'), 'Janvier 2026');
  assert.equal(monthLabel('2026-08'), 'Août 2026');
  assert.equal(monthLabel('2026-12'), 'Décembre 2026');
});
