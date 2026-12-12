'use strict';

/**
 * L'encaissement groupé (demande utilisateur du 2026-12-09) : un locataire passe à la caisse et
 * règle en une fois son loyer, ses charges, ses pénalités et des frais divers.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const collection = require('../src/services/leaseCollection');
const leasePayments = require('../src/services/leasePayments');
const utilityCharges = require('../src/services/utilityCharges');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
const today = new Date().toISOString().slice(0, 10);
const common = { paidAt: today, paymentMethod: 'especes' };

const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

async function makeCharge(amount = 20000) {
  const [r] = await pool.query(
    `INSERT INTO utility_charges
       (tenant_id, lease_id, utility_type, period_start, period_end, reading_start, reading_end,
        unit_price, amount, billed_at, status, recorded_by)
     VALUES (:t, :l, 'sbee', '2026-03-01', '2026-03-31', 0, 100, 200, :a, :d, 'impayee', :by)`,
    { t: fx.tenantId, l: fx.leaseId, a: amount, d: today, by: fx.dgId },
  );
  return r.insertId;
}

const due = () => collection.getDue(fx.tenantId, fx.leaseId, null);
const record = (lines, extra = {}) =>
  collection.record(fx.tenantId, fx.dgId, fx.leaseId, null, { ...common, lines, ...extra });

before(async () => { fx = await createBareFixture(); });

beforeEach(async () => {
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM late_fee_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM late_fees WHERE tenant_id = :t', { t: fx.tenantId });
});

after(async () => {
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM late_fee_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM late_fees WHERE tenant_id = :t', { t: fx.tenantId });
  await teardown(fx.tenantId);
  await closePool();
});

test('la liste des dus réunit charges et pénalités, avec leur reste dû', async () => {
  const chargeId = await makeCharge(20000);
  const lateFeeId = await leasePayments.createLateFee(fx.tenantId, fx.dgId, fx.leaseId, null, {
    amount: 5000, appliedAt: today, reason: 'Retard de novembre',
  });

  const d = await due();
  const charge = d.lines.find((l) => l.kind === 'charge' && l.refId === chargeId);
  assert.ok(charge, 'la charge impayée est listée');
  assert.equal(charge.remaining, 20000);
  assert.match(charge.label, /SBEE/);

  const penalite = d.lines.find((l) => l.kind === 'penalite' && l.refId === lateFeeId);
  assert.ok(penalite, 'la pénalité non réglée est listée');
  assert.equal(penalite.remaining, 5000);
});

test('un encaissement règle plusieurs pièces en une opération', async () => {
  const chargeId = await makeCharge(20000);
  const lateFeeId = await leasePayments.createLateFee(fx.tenantId, fx.dgId, fx.leaseId, null, {
    amount: 5000, appliedAt: today, reason: 'Retard',
  });

  const res = await record([
    { kind: 'charge', refId: chargeId, amount: 20000 },
    { kind: 'penalite', refId: lateFeeId, amount: 5000 },
    { kind: 'libre', label: 'Frais de poubelle', amount: 2000 },
  ]);

  assert.equal(res.failure, null, 'aucune ligne ne doit échouer');
  assert.equal(res.recorded.length, 3);
  assert.equal(res.total, 27000, 'le total encaissé est la somme des lignes');

  // La charge est soldée, la pénalité aussi, et la ligne libre a créé sa propre charge réglée.
  const d = await due();
  assert.ok(!d.lines.some((l) => l.kind === 'charge' && l.refId === chargeId), 'charge soldée');
  assert.ok(!d.lines.some((l) => l.kind === 'penalite'), 'pénalité soldée');

  const [[libre]] = await pool.query(
    "SELECT label, amount, status, utility_type FROM utility_charges WHERE tenant_id = :t AND utility_type = 'autre'",
    { t: fx.tenantId },
  );
  assert.equal(libre.label, 'Frais de poubelle', 'le libellé saisi est conservé : « Autre charge » ne dirait rien');
  assert.equal(Number(libre.amount), 2000);
  assert.equal(libre.status, 'payee', 'une ligne libre est créée ET réglée dans le même geste');
});

test('un montant inférieur au reste dû vaut règlement partiel', async () => {
  const chargeId = await makeCharge(20000);
  const res = await record([{ kind: 'charge', refId: chargeId, amount: 8000 }]);
  assert.equal(res.total, 8000);

  const d = await due();
  const reste = d.lines.find((l) => l.kind === 'charge' && l.refId === chargeId);
  assert.ok(reste, 'la charge reste due');
  assert.equal(reste.remaining, 12000, 'pour la différence, et non pour la totalité');
});

test('les lignes passées avant un échec restent enregistrées, et le résultat le dit', async () => {
  const chargeId = await makeCharge(20000);
  const res = await record([
    { kind: 'charge', refId: chargeId, amount: 5000 },
    // Une pénalité qui n'existe pas : la deuxième ligne échoue.
    { kind: 'penalite', refId: 999999, amount: 5000 },
    { kind: 'libre', label: 'Poubelle', amount: 2000 },
  ]);

  assert.equal(res.recorded.length, 1, 'seule la première ligne est passée');
  assert.equal(res.total, 5000, 'le total ne compte que ce qui est réellement encaissé');
  assert.ok(res.failure, 'l’échec est rapporté, pas avalé');
  assert.equal(res.failure.line.kind, 'penalite');
  // Et la troisième n'a pas été tentée : on s'arrête à la première qui échoue.
  const [[n]] = await pool.query(
    "SELECT COUNT(*) AS n FROM utility_charges WHERE tenant_id = :t AND utility_type = 'autre'",
    { t: fx.tenantId },
  );
  assert.equal(Number(n.n), 0);
});

test('une saisie fautive est refusée avant d’écrire quoi que ce soit', async () => {
  const chargeId = await makeCharge(20000);
  await rejectsWith(record([]), /au moins une ligne/, 400);
  await rejectsWith(record([{ kind: 'libre', amount: 2000 }]), /libellé/, 400);
  await rejectsWith(record([{ kind: 'charge', refId: chargeId, amount: 0 }]), /montant/, 400);
  await rejectsWith(record([{ kind: 'charge', amount: 5000 }]), /n’est pas désignée/, 400);
  // La même pièce deux fois enregistrerait deux règlements : le second passerait pour un trop-perçu.
  await rejectsWith(
    record([
      { kind: 'charge', refId: chargeId, amount: 5000 },
      { kind: 'charge', refId: chargeId, amount: 5000 },
    ]),
    /deux fois/, 400,
  );

  const [[n]] = await pool.query(
    'SELECT COUNT(*) AS n FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId },
  );
  assert.equal(Number(n.n), 0, 'aucun règlement ne doit survivre à une saisie refusée');
});

test('un agent hors portefeuille ne voit ni n’encaisse ce bail', async () => {
  await makeCharge(20000);
  await rejectsWith(collection.getDue(fx.tenantId, fx.leaseId, 999999), /introuvable/i, 404);
  await rejectsWith(
    collection.record(fx.tenantId, fx.dgId, fx.leaseId, 999999, {
      ...common, lines: [{ kind: 'libre', label: 'Poubelle', amount: 2000 }],
    }),
    /introuvable/i, 404,
  );
});

test('le reçu groupé se génère et ne porte que ce qui est encaissé', async () => {
  const { PassThrough } = require('node:stream');
  const { streamCollectionReceiptPdf } = require('../src/services/pdf');
  const parties = await collection.getReceiptParties(fx.tenantId, fx.leaseId, null);

  const render = (recorded, total) => new Promise((resolve, reject) => {
    const sink = new PassThrough();
    const chunks = [];
    sink.on('data', (c) => chunks.push(c));
    sink.on('end', () => resolve(Buffer.concat(chunks)));
    sink.on('error', reject);
    sink.setHeader = () => {};
    streamCollectionReceiptPdf(sink, {
      ...parties,
      collection: { paidAt: today, paymentMethod: 'especes', notes: null, total, recorded },
    });
  });

  const pdf = await render([
    { kind: 'loyer', label: 'Loyer en retard', amount: 60000 },
    { kind: 'libre', label: 'Frais de poubelle', amount: 2000 },
  ], 62000);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.ok(pdf.length > 1000);

  // Le portefeuille s'applique aussi au reçu : sinon un agent tirerait celui d'un bail qu'il ne gère pas.
  await rejectsWith(collection.getReceiptParties(fx.tenantId, fx.leaseId, 999999), /introuvable/i, 404);
});

test("rejouer le même envoi n'encaisse pas une deuxième fois", async () => {
  // Réseau perdu, bouton pressé deux fois : le navigateur renvoie le MÊME envoi. Chaque ligne porte
  // une clé dérivée de celle de l'envoi — aucune ne doit repasser.
  // Le règlement est PARTIEL à dessein : sur un solde entièrement réglé, c'est le garde-fou métier
  // (« facture déjà réglée ») qui refuserait le rejeu, et la clé ne serait jamais mise à l'épreuve.
  // Ici la facture reste ouverte : seule la clé peut empêcher le second passage.
  const chargeId = await makeCharge(20000);
  const feeId = await leasePayments.createLateFee(fx.tenantId, fx.dgId, fx.leaseId, null, {
    amount: 5000, reason: 'Retard', appliedAt: today,
  });
  const key = `col-rejeu-${Date.now()}`;
  const lines = [
    { kind: 'charge', refId: chargeId, label: 'SBEE', amount: 8000 },
    { kind: 'penalite', refId: feeId, label: 'Pénalité', amount: 2000 },
    { kind: 'libre', refId: null, label: 'Frais de poubelle', amount: 2000 },
  ];

  const first = await record(lines, { idempotencyKey: key });
  assert.equal(first.recorded.length, 3);
  assert.equal(first.total, 12000);

  // Le rejeu bute dès la première ligne : rien n'est encaissé, l'erreur d'origine remonte (409).
  await rejectsWith(record(lines, { idempotencyKey: key }), /déjà/i, 409);

  const [[{ encaisse }]] = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS encaisse FROM utility_payments WHERE tenant_id = :t`,
    { t: fx.tenantId },
  );
  // 8 000 (charge) + 2 000 (frais libre) — une seule fois chacun.
  assert.equal(Number(encaisse), 10000);

  const [[{ penalite }]] = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS penalite FROM late_fee_payments WHERE tenant_id = :t`,
    { t: fx.tenantId },
  );
  assert.equal(Number(penalite), 2000);
});

test("une clé d'envoi de longueur maximale ne fait pas déborder la colonne", async () => {
  // `request_idempotency_keys.idem_key` fait 64 caractères et le client a le droit de les remplir :
  // le suffixe de ligne doit rogner la base, pas casser l'encaissement au milieu.
  const chargeId = await makeCharge(9000);
  const key = `k${String(Date.now())}`.padEnd(64, 'x').slice(0, 64);
  assert.equal(key.length, 64);

  const res = await record(
    [{ kind: 'charge', refId: chargeId, label: 'SBEE', amount: 9000 }],
    { idempotencyKey: key },
  );
  assert.equal(res.failure, null);
  assert.equal(res.total, 9000);
});

test('un comptable sans droit sur les loyers ne voit ni n’encaisse que les charges', async () => {
  // `loyers_encaisser` et `charges_enregistrer` sont deux droits distincts (catalogue des
  // permissions) : réunir les encaissements dans un seul écran ne doit pas réunir les droits.
  const chargeId = await makeCharge(15000);
  const feeId = await leasePayments.createLateFee(fx.tenantId, fx.dgId, fx.leaseId, null, {
    amount: 4000, reason: 'Retard', appliedAt: today,
  });

  const [u] = await pool.query(
    "INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash) VALUES (:t, 'comptable', 'Compta', 'Test', :p, 'x')",
    { t: fx.tenantId, p: `09${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  await pool.query(
    "INSERT INTO user_permissions (user_id, permission_key) VALUES (:id, 'charges_enregistrer')",
    { id: u.insertId },
  );
  const comptable = { id: u.insertId, role: 'comptable' };

  const kinds = await collection.allowedKindsFor(comptable);
  assert.deepEqual([...kinds].sort(), ['charge', 'libre']);

  // Il voit la charge du bail, pas la pénalité ni le loyer en retard.
  const vue = await collection.getDue(fx.tenantId, fx.leaseId, null, kinds);
  assert.deepEqual([...new Set(vue.lines.map((l) => l.kind))], ['charge']);

  // Et une requête fabriquée à la main pour encaisser la pénalité est refusée AVANT toute écriture.
  await rejectsWith(
    collection.record(fx.tenantId, comptable.id, fx.leaseId, null, {
      ...common,
      lines: [
        { kind: 'charge', refId: chargeId, label: 'SBEE', amount: 5000 },
        { kind: 'penalite', refId: feeId, label: 'Pénalité', amount: 4000 },
      ],
    }, kinds),
    /pas le droit/i,
    403,
  );
  const [[{ n }]] = await pool.query(
    'SELECT COUNT(*) AS n FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId },
  );
  assert.equal(Number(n), 0, 'la charge ne doit pas être passée avant le refus');

  // Le DG, lui, a tout.
  assert.deepEqual(
    [...(await collection.allowedKindsFor({ id: fx.dgId, role: 'dg' }))].sort(),
    ['charge', 'dette', 'libre', 'loyer', 'penalite'],
  );
});

test('un bail à jour propose quand même le loyer, en avance', async () => {
  // Le registre permettait de régler plusieurs mois d'un coup, y compris sans retard. La caisse
  // unique doit garder ça : sinon un locataire qui paie trois mois d'avance n'a plus d'écran.
  await pool.query('DELETE FROM rent_payments WHERE lease_id = :l', { l: fx.leaseId });
  const [[lease]] = await pool.query('SELECT monthly_rent FROM leases WHERE id = :l', { l: fx.leaseId });
  const monthlyRent = Number(lease.monthly_rent);

  // On solde tout ce qui est dû, puis on regarde ce que la caisse propose.
  const avant = await due();
  const owed = avant.lines.find((l) => l.kind === 'loyer')?.remaining ?? 0;
  if (owed > 0) {
    await record([{ kind: 'loyer', refId: null, label: 'Loyer', amount: owed }]);
  }

  const apres = await due();
  const loyer = apres.lines.find((l) => l.kind === 'loyer');
  assert.ok(loyer, 'la ligne de loyer doit rester proposée même sans retard');
  assert.equal(loyer.remaining, 0, 'plus rien n’est dû');
  assert.equal(loyer.suggested, monthlyRent, 'le montant proposé est un mois de loyer');
  assert.equal(loyer.allowsExcess, true, 'le loyer est la seule ligne qui peut dépasser le dû');
  assert.match(loyer.label, /avance/i);

  // Et une avance de trois mois passe, sans plafond.
  const res = await record([{ kind: 'loyer', refId: null, label: 'Loyer', amount: monthlyRent * 3 }]);
  assert.equal(res.failure, null);
  assert.equal(res.recorded[0].monthsCovered, 3);
  assert.equal(res.recorded[0].paymentIds.length, 3, 'une quittance par mois');
  assert.ok(res.recorded[0].coversMonth, 'le mois couvert sert au message WhatsApp de quittance');
});

test('chaque ligne peut porter son propre moyen de règlement', async () => {
  // Le cas réel : le locataire vire son loyer depuis la banque et pose ses charges en espèces,
  // le même jour. Un seul moyen pour tout l'encaissement aurait menti sur une partie des sommes.
  const chargeId = await makeCharge(10000);
  const res = await record([
    { kind: 'charge', refId: chargeId, label: 'SBEE', amount: 10000, paymentMethod: 'especes' },
    { kind: 'libre', refId: null, label: 'Frais de poubelle', amount: 2000, paymentMethod: 'mobile_money' },
  ], { paymentMethod: 'virement' });

  assert.equal(res.failure, null);
  assert.deepEqual(res.recorded.map((l) => l.paymentMethod), ['especes', 'mobile_money']);

  const [rows] = await pool.query(
    `SELECT amount, payment_method FROM utility_payments WHERE tenant_id = :t ORDER BY amount DESC`,
    { t: fx.tenantId },
  );
  assert.deepEqual(
    rows.map((r) => [Number(r.amount), r.payment_method]),
    [[10000, 'especes'], [2000, 'mobile_money']],
    'le moyen de chaque ligne doit arriver jusqu’à la base',
  );
});

test('sans précision, la ligne prend le moyen de l’encaissement', async () => {
  // Un client ancien — ou une saisie où tout est réglé pareil — n'envoie rien par ligne.
  const chargeId = await makeCharge(7000);
  const res = await record([{ kind: 'charge', refId: chargeId, label: 'SBEE', amount: 7000 }], {
    paymentMethod: 'cheque',
  });
  assert.equal(res.recorded[0].paymentMethod, 'cheque');
});

test('le total « Impayés » de la fiche vaut exactement ce que la caisse propose', async () => {
  // Audit du 2026-12-09 : la fiche comptait le loyer, les charges et la dette, mais PAS les
  // pénalités — le locataire voyait moins que ce qu'on lui présentait à payer. Ce test verrouille
  // l'égalité entre les deux écrans.
  await makeCharge(13000);
  await leasePayments.createLateFee(fx.tenantId, fx.dgId, fx.leaseId, null, {
    amount: 6000, reason: 'Retard', appliedAt: today,
  });

  const vue = await due();
  const caisse = vue.lines.reduce((sum, l) => sum + l.remaining, 0);

  const charges = await utilityCharges.getUnpaidChargesForLease(fx.tenantId, fx.leaseId);
  const penalites = await leasePayments.getUnpaidLateFeesForLease(fx.tenantId, fx.leaseId);
  const [[lease]] = await pool.query(
    `SELECT opening_debt_amount - COALESCE((
        SELECT SUM(p.amount) FROM lease_opening_debt_payments p WHERE p.lease_id = l.id), 0) AS dette
       FROM leases l WHERE l.id = :l`, { l: fx.leaseId },
  );
  const loyer = vue.lines.find((l) => l.kind === 'loyer')?.remaining ?? 0;
  const fiche = loyer + Math.max(0, Number(lease.dette) || 0) + charges.totalDue + penalites;

  assert.equal(penalites, 6000);
  assert.equal(charges.totalDue, 13000);
  assert.equal(fiche, caisse, 'la fiche et la caisse doivent chiffrer la même dette');
});
