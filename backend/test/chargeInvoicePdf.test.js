'use strict';

/**
 * La facture de charges remise au locataire (refonte du 2026-12-08) : un PDF émis dès le calcul de
 * la charge, avant tout règlement. Vérifie qu'elle se génère, qu'elle tient compte d'un règlement
 * partiel, et surtout qu'elle respecte le portefeuille de l'agent.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');

const { pool, closePool } = require('../src/config/db');
const { streamChargeInvoicePdf } = require('../src/services/pdf');
const charges = require('../src/services/utilityCharges');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;
const today = new Date().toISOString().slice(0, 10);

/** Collecte le PDF en mémoire : on ne vérifie pas le rendu, seulement qu'il se produit. */
function render(opts) {
  return new Promise((resolve, reject) => {
    const sink = new PassThrough();
    const chunks = [];
    sink.on('data', (c) => chunks.push(c));
    sink.on('end', () => resolve(Buffer.concat(chunks)));
    sink.on('error', reject);
    sink.setHeader = () => {};
    streamChargeInvoicePdf(sink, opts);
  });
}

async function makeCharge(amount = 20000) {
  const [r] = await pool.query(
    `INSERT INTO utility_charges
       (tenant_id, lease_id, utility_type, period_start, period_end, reading_start, reading_end,
        unit_price, amount, billed_at, status, recorded_by)
     VALUES (:t, :l, 'sbee', '2026-03-01', '2026-03-31', 100, 200, 200, :a, :d, 'impayee', :by)`,
    { t: fx.tenantId, l: fx.leaseId, a: amount, d: today, by: fx.dgId },
  );
  return charges.getChargeRow(fx.tenantId, r.insertId);
}

before(async () => { fx = await createBareFixture(); });
after(async () => {
  await pool.query('DELETE FROM utility_payments WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM utility_charges WHERE tenant_id = :t', { t: fx.tenantId });
  await teardown(fx.tenantId);
  await closePool();
});

test('la facture se génère et porte le repère du décompte', async () => {
  const charge = await makeCharge();
  const [[tenant]] = await pool.query('SELECT * FROM tenants WHERE id = :id', { id: fx.tenantId });
  const pdf = await render({
    tenant,
    renter: { first_name: 'Ada', last_name: 'Hounkpe' },
    charge,
    paid: 0,
    meter: { meter_number: 'SB-42', decompte_label: 'A' },
  });
  assert.ok(pdf.length > 1000, 'un PDF non vide est produit');
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});

test('un compteur sans numéro ne fait pas échouer la facture', async () => {
  const charge = await makeCharge(15000);
  const [[tenant]] = await pool.query('SELECT * FROM tenants WHERE id = :id', { id: fx.tenantId });
  // Beaucoup de compteurs repris n'ont pas de numéro : la facture doit sortir quand même.
  const pdf = await render({
    tenant, renter: { first_name: 'Ada', last_name: 'Hounkpe' }, charge, paid: 0, meter: null,
  });
  assert.ok(pdf.length > 1000);
});

test('un règlement partiel déjà reçu figure sur la facture', async () => {
  const charge = await makeCharge(20000);
  const [[tenant]] = await pool.query('SELECT * FROM tenants WHERE id = :id', { id: fx.tenantId });
  const sansReglement = await render({
    tenant, renter: { first_name: 'Ada', last_name: 'Hounkpe' }, charge, paid: 0, meter: null,
  });
  const avecReglement = await render({
    tenant, renter: { first_name: 'Ada', last_name: 'Hounkpe' }, charge, paid: 8000, meter: null,
  });
  // Le document gagne une section « Règlements déjà reçus » : sans elle, le locataire croirait
  // devoir une seconde fois ce qu'il a déjà payé.
  assert.ok(avecReglement.length > sansReglement.length, 'la facture porte la trace du règlement');
});

test('un agent hors portefeuille ne peut pas charger la facture', async () => {
  const charge = await makeCharge();
  // `loadCharge` est le garde-fou de la route : hors périmètre, 404 — jamais 403, pour ne pas
  // révéler qu'une facture existe sur un bien qu'on ne gère pas.
  await assert.rejects(
    charges.loadCharge(pool, fx.tenantId, charge.id, 999999),
    (err) => { assert.equal(err.status, 404); return true; },
  );
  // Et sans restriction de portefeuille, elle se charge normalement.
  const ok = await charges.loadCharge(pool, fx.tenantId, charge.id, null);
  assert.equal(ok.id, charge.id);
});

test('depuis son espace, un locataire n’obtient que les factures de son bail', async () => {
  const portal = require('../src/services/portal');
  const charge = await makeCharge();

  // Son propre bail : la facture se charge, avec le montant déjà réglé.
  const ok = await portal.getChargeInvoiceData(fx.tenantId, fx.renterId, charge.id);
  assert.equal(ok.row.id, charge.id);
  assert.equal(ok.paid, 0);

  // Une facture qui n'est pas la sienne : 404, et non le document de quelqu'un d'autre.
  await assert.rejects(
    portal.getChargeInvoiceData(fx.tenantId, fx.renterId, 999999),
    (err) => { assert.equal(err.status, 404); return true; },
  );
});
