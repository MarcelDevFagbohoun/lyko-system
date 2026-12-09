'use strict';

/**
 * Le carnet du locataire (demande utilisateur du 2026-12-09) : des notes distinctes, datées,
 * signées, classées par nature — corrigeables et retirables, mais qui gardent leur trace.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { pool, closePool } = require('../src/config/db');
const notes = require('../src/services/entityNotes');
const { createBareFixture, teardown } = require('./gl/fixtures');

let fx;

const rejectsWith = async (promise, pattern, status) => {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status, `message reçu : ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

const add = (over = {}) =>
  notes.create(fx.tenantId, fx.dgId, 'renter', fx.renterId, {
    title: 'Visite de contrôle', category: 'visite', body: 'Fuite sous l’évier, plombier prévenu.', ...over,
  });

before(async () => { fx = await createBareFixture(); });
beforeEach(() => pool.query('DELETE FROM entity_notes WHERE tenant_id = :t', { t: fx.tenantId }));
after(async () => {
  await pool.query('DELETE FROM entity_notes WHERE tenant_id = :t', { t: fx.tenantId });
  await teardown(fx.tenantId);
  await closePool();
});

test('une note porte son titre, sa nature, son auteur et sa date', async () => {
  const list = await add();
  assert.equal(list.length, 1);
  const n = list[0];
  assert.equal(n.title, 'Visite de contrôle');
  assert.equal(n.category, 'visite');
  assert.match(n.body, /plombier/);
  assert.ok(n.author, 'l’auteur est nommé : une note anonyme ne vaut rien dans un litige');
  assert.ok(n.createdAt);
  assert.equal(n.updatedAt, null, 'une note jamais corrigée ne porte pas de trace de correction');
});

test('la plus récente est en tête, et chaque nature garde la sienne', async () => {
  await add({ title: 'Première', category: 'rappel' });
  await new Promise((r) => setTimeout(r, 1100)); // l'ordre se joue à la seconde près
  await add({ title: 'Seconde', category: 'incident' });

  const list = await notes.list(fx.tenantId, 'renter', fx.renterId);
  assert.deepEqual(list.map((n) => n.title), ['Seconde', 'Première']);
  assert.deepEqual(list.map((n) => n.category), ['incident', 'rappel']);
});

test('une note sans titre ni nature reste valable', async () => {
  const list = await add({ title: '', category: undefined });
  assert.equal(list[0].title, null, 'le titre est facultatif : on note parfois trois mots');
  assert.equal(list[0].category, 'autre');
});

test('une note vide est refusée, une nature inventée aussi', async () => {
  await rejectsWith(add({ body: '   ' }), /Écrivez votre note/, 400);
  await rejectsWith(add({ category: 'urgence' }), /Nature de note inconnue/, 400);
});

test('une correction garde la trace de son auteur', async () => {
  const [created] = await add();
  const list = await notes.update(fx.tenantId, fx.dgId, created.id, { body: 'Plombier passé, réparé.' });
  const n = list[0];
  assert.match(n.body, /réparé/);
  assert.ok(n.updatedAt, 'la correction se voit');
  assert.ok(n.updatedBy, 'et on sait qui l’a faite');
  // Le titre et la nature survivent à une correction qui ne porte que sur le texte.
  assert.equal(n.title, 'Visite de contrôle');
  assert.equal(n.category, 'visite');
});

test('une note retirée quitte le carnet mais pas la base', async () => {
  const [created] = await add();
  const list = await notes.remove(fx.tenantId, fx.dgId, created.id);
  assert.equal(list.length, 0, 'elle ne s’affiche plus');

  const [[row]] = await pool.query(
    'SELECT body, deleted_at, deleted_by FROM entity_notes WHERE id = :id', { id: created.id },
  );
  assert.ok(row, 'la ligne existe toujours : un litige doit pouvoir la retrouver');
  assert.ok(row.deleted_at);
  assert.equal(row.deleted_by, fx.dgId);

  // Et elle n'est plus modifiable une fois retirée.
  await rejectsWith(notes.update(fx.tenantId, fx.dgId, created.id, { body: 'x' }), /introuvable/i, 404);
});

test('le carnet d’une entreprise ne fuit pas vers une autre', async () => {
  await add();
  const autre = await createBareFixture();
  try {
    const list = await notes.list(autre.tenantId, 'renter', fx.renterId);
    assert.equal(list.length, 0, 'même identifiant de locataire, autre entreprise : rien');
    await rejectsWith(
      notes.update(autre.tenantId, autre.dgId, (await notes.list(fx.tenantId, 'renter', fx.renterId))[0].id, { body: 'x' }),
      /introuvable/i, 404,
    );
  } finally {
    await pool.query('DELETE FROM entity_notes WHERE tenant_id = :t', { t: autre.tenantId });
    await teardown(autre.tenantId);
  }
});
