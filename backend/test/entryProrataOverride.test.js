'use strict';

/**
 * Prorata d'entrée saisi à la main (demande utilisateur du 2026-12-12).
 *
 * Le serveur calculait TOUJOURS le prorata lui-même — loyer × jours ÷ 30 — et refusait toute valeur
 * venue de l'interface. Or la règle des 30 jours ne traduit pas toujours ce qui a été convenu avec
 * le locataire : décompte sur les jours réels du mois, arrangement à l'amiable, geste commercial.
 * Le gestionnaire n'avait alors aucun moyen d'enregistrer le bon montant, et devait choisir entre
 * un chiffre faux dans le logiciel et un accord non respecté.
 *
 * Trois garde-fous valent d'être tenus, et c'est ce que ces tests vérifient :
 *
 * - le montant calculé est CONSERVÉ à côté du montant retenu, pour qu'on puisse toujours dire d'où
 *   vient l'écart six mois plus tard ;
 * - un montant saisi alors que le bail est sans prorata est REFUSÉ, pas ignoré : escamoter
 *   silencieusement une somme d'argent serait le pire des deux comportements ;
 * - un montant absurde est refusé, parce qu'un zéro de trop gonflerait la recette du propriétaire
 *   et l'assiette de commission sans que rien ne le signale.
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const { createBareFixture, teardown } = require('./gl/fixtures');
const renters = require('../src/services/renters');

after(async () => {
  await closePool();
});

/** L'unité de la fixture porte déjà un bail actif ; il en faut une libre pour en créer un autre. */
async function freeUnit(f) {
  const [u] = await pool.query(
    `INSERT INTO property_units (tenant_id, property_id, code, designation, monthly_rent, status, created_by)
     VALUES (:tenantId, :propertyId, :code, 'studio', 50000, 'libre', :by)`,
    { tenantId: f.tenantId, propertyId: f.propertyId, code: `U-${Math.floor(Math.random() * 100000)}`, by: f.dgId },
  );
  return u.insertId;
}

/** Bail entrant le 20 novembre, échéance le 5 : 15 jours, soit 50 000 × 15 ÷ 30 = 25 000 F. */
function baseLease(unitId, extra = {}) {
  return {
    unitId,
    monthlyRent: 50000,
    depositAmount: 0,
    rentDueDay: 5,
    startDate: '2026-11-20',
    entryFeeAmount: 0,
    openingDebtAmount: 0,
    entryProration: 'prorata',
    ...extra,
  };
}

async function leaseRow(leaseId) {
  const [[row]] = await pool.query(
    `SELECT entry_prorata_amount, entry_prorata_computed_amount, entry_prorata_overridden, entry_prorata_days
     FROM leases WHERE id = :id`,
    { id: leaseId },
  );
  return row;
}

test('sans saisie, le montant calculé par le serveur est retenu', async () => {
  const f = await createBareFixture();
  try {
    const { leaseId } = await renters.createLease(
      f.tenantId, f.dgId, f.renterId, null, baseLease(await freeUnit(f)),
    );
    const row = await leaseRow(leaseId);

    assert.equal(Number(row.entry_prorata_days), 15);
    assert.equal(Number(row.entry_prorata_computed_amount), 25000);
    assert.equal(Number(row.entry_prorata_amount), 25000, 'le montant retenu est celui du calcul');
    assert.equal(Number(row.entry_prorata_overridden), 0, 'rien n’a été remplacé');
  } finally {
    await teardown(f.tenantId);
  }
});

test('un montant saisi remplace le calcul, qui reste consultable', async () => {
  const f = await createBareFixture();
  try {
    const { leaseId } = await renters.createLease(
      f.tenantId, f.dgId, f.renterId, null, baseLease(await freeUnit(f), { entryProrataAmount: 15000 }),
    );
    const row = await leaseRow(leaseId);

    assert.equal(Number(row.entry_prorata_amount), 15000, 'c’est le montant convenu qui est facturé');
    assert.equal(Number(row.entry_prorata_computed_amount), 25000, 'le calcul d’origine est conservé');
    assert.equal(Number(row.entry_prorata_overridden), 1);
    // Les jours restent ceux du calendrier : ils décrivent l'occupation, pas l'accord financier.
    assert.equal(Number(row.entry_prorata_days), 15);
  } finally {
    await teardown(f.tenantId);
  }
});

test('saisir exactement le montant calculé ne compte pas comme une modification', async () => {
  const f = await createBareFixture();
  try {
    const { leaseId } = await renters.createLease(
      f.tenantId, f.dgId, f.renterId, null, baseLease(await freeUnit(f), { entryProrataAmount: 25000 }),
    );
    const row = await leaseRow(leaseId);

    assert.equal(Number(row.entry_prorata_amount), 25000);
    assert.equal(
      Number(row.entry_prorata_overridden), 0,
      'la fiche ne doit pas annoncer une modification là où il n’y en a pas',
    );
  } finally {
    await teardown(f.tenantId);
  }
});

test('zéro est une valeur légitime : le prorata peut être offert', async () => {
  const f = await createBareFixture();
  try {
    const { leaseId } = await renters.createLease(
      f.tenantId, f.dgId, f.renterId, null, baseLease(await freeUnit(f), { entryProrataAmount: 0 }),
    );
    const row = await leaseRow(leaseId);

    assert.equal(Number(row.entry_prorata_amount), 0);
    assert.equal(Number(row.entry_prorata_computed_amount), 25000);
    assert.equal(Number(row.entry_prorata_overridden), 1, 'offrir le prorata est bien une décision, pas l’absence de prorata');
  } finally {
    await teardown(f.tenantId);
  }
});

test('un montant saisi sur un bail sans prorata est refusé, pas ignoré', async () => {
  const f = await createBareFixture();
  try {
    await assert.rejects(
      async () => renters.createLease(
        f.tenantId, f.dgId, f.renterId, null,
        baseLease(await freeUnit(f), { entryProration: 'aucun', entryProrataAmount: 15000 }),
      ),
      (err) => {
        assert.equal(err.status, 400);
        assert.match(err.message, /prorata/i);
        return true;
      },
    );
  } finally {
    await teardown(f.tenantId);
  }
});

test('un montant absurde est arrêté avant d’atteindre la recette du propriétaire', async () => {
  const f = await createBareFixture();
  try {
    // 150 000 au lieu de 15 000 : le zéro de trop, la faute de frappe la plus banale.
    await assert.rejects(
      async () => renters.createLease(
        f.tenantId, f.dgId, f.renterId, null, baseLease(await freeUnit(f), { entryProrataAmount: 150000 }),
      ),
      (err) => {
        assert.equal(err.status, 400);
        assert.match(err.message, /dépasse le double du loyer/i);
        return true;
      },
    );

    // Mais le double du loyer passe : un mois de 31 jours doit rester possible.
    const { leaseId } = await renters.createLease(
      f.tenantId, f.dgId, f.renterId, null, baseLease(await freeUnit(f), { entryProrataAmount: 51667 }),
    );
    assert.equal(Number((await leaseRow(leaseId)).entry_prorata_amount), 51667);
  } finally {
    await teardown(f.tenantId);
  }
});
