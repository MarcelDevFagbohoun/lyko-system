'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { pool, closePool } = require('../src/config/db');
const { createFixture, teardown } = require('./gl/fixtures');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');

let fx; let server; let base;
const hdr = () => ({ Authorization: `Bearer ${signAccessToken({ sub: fx.dgId, tenantId: fx.tenantId, role: 'dg' })}`, 'Content-Type': 'application/json' });

before(async () => {
  fx = await createFixture();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.close();
  await pool.query('DELETE FROM entity_notes WHERE tenant_id = :t', { t: fx.tenantId });
  await pool.query('DELETE FROM note_sheets WHERE tenant_id = :t', { t: fx.tenantId });
  await teardown(fx.tenantId);
  await closePool();
});

test('fil de notes : ajout, plus récente en premier, auteur et date', async () => {
  for (const body of ['Première note', 'Deuxième note']) {
    const r = await fetch(`${base}/api/notes`, { method: 'POST', headers: hdr(), body: JSON.stringify({ entityType: 'property', entityId: fx.propertyId, body }) });
    assert.equal(r.status, 201);
  }
  const res = await fetch(`${base}/api/notes?entityType=property&entityId=${fx.propertyId}`, { headers: hdr() });
  const { notes } = await res.json();
  assert.equal(notes.length, 2);
  assert.equal(notes[0].body, 'Deuxième note');
  assert.ok(notes[0].createdAt);
  assert.equal(notes[0].author.role, 'dg');
});

test('note vide ou élément inconnu refusés', async () => {
  const bad = await fetch(`${base}/api/notes`, { method: 'POST', headers: hdr(), body: JSON.stringify({ entityType: 'property', entityId: fx.propertyId, body: '  ' }) });
  assert.equal(bad.status, 400);
  const nf = await fetch(`${base}/api/notes?entityType=renter&entityId=999999999`, { headers: hdr() });
  assert.equal(nf.status, 404);
});

const sheetGet = (type, id) => fetch(`${base}/api/notes/sheet?entityType=${type}&entityId=${id}`, { headers: hdr() });
const sheetPut = (body) => fetch(`${base}/api/notes/sheet`, { method: 'PUT', headers: hdr(), body: JSON.stringify(body) });

test('fiche de notes : vide au départ, enregistrement, version, auteur', async () => {
  let r = await sheetGet('renter', fx.renterId);
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.sheet.content, '');
  assert.equal(j.sheet.version, 0);

  r = await sheetPut({ entityType: 'renter', entityId: fx.renterId, content: '## Paiement\n- Paie toujours avant le 5\n\n**À surveiller** : bruit', version: 0 });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.sheet.version, 1);
  assert.match(j.sheet.content, /Paie toujours/);
  assert.equal(j.sheet.updatedBy.role, 'dg');

  r = await sheetPut({ entityType: 'renter', entityId: fx.renterId, content: 'Version deux', version: 1 });
  assert.equal((await r.json()).sheet.version, 2);
  assert.equal((await (await sheetGet('renter', fx.renterId)).json()).sheet.content, 'Version deux');
});

test('fiche de notes : une modification simultanée est refusée sans rien écraser', async () => {
  const r = await sheetPut({ entityType: 'renter', entityId: fx.renterId, content: 'Écrasement obsolète', version: 1 }); // la version courante est 2
  assert.equal(r.status, 409);
  const j = await r.json();
  assert.equal(j.details.sheet.content, 'Version deux');
  assert.equal(j.details.sheet.version, 2);
  // deux créations simultanées de la fiche d'un propriétaire : la seconde est refusée
  assert.equal((await sheetPut({ entityType: 'owner', entityId: fx.ownerId, content: 'A', version: 0 })).status, 200);
  assert.equal((await sheetPut({ entityType: 'owner', entityId: fx.ownerId, content: 'B', version: 0 })).status, 409);
});

test('fiche de notes : validation, élément inconnu, bien non géré', async () => {
  assert.equal((await sheetPut({ entityType: 'property', entityId: fx.propertyId, content: 'x', version: 0 })).status, 400);
  assert.equal((await sheetPut({ entityType: 'renter', entityId: fx.renterId, content: 'x'.repeat(20001), version: 2 })).status, 400);
  assert.equal((await sheetGet('renter', 999999999)).status, 404);
});

// Depuis le 2026-12-09, le locataire a un carnet de notes distinctes : la création lui est de
// nouveau ouverte. Le propriétaire garde sa fiche unique tant que sa page n'a pas été revue.
test('carnet : une note se crée pour un locataire, pas pour un propriétaire', async () => {
  const pour = (entityType, entityId, extra = {}) => fetch(`${base}/api/notes`, {
    method: 'POST', headers: hdr(),
    body: JSON.stringify({ entityType, entityId, body: 'nouvelle note', ...extra }),
  });

  const locataire = await pour('renter', fx.renterId, { title: 'Visite', category: 'visite' });
  assert.equal(locataire.status, 201);
  const [note] = (await locataire.json()).notes;
  assert.equal(note.title, 'Visite');
  assert.equal(note.category, 'visite');

  const proprietaire = await pour('owner', fx.ownerId);
  assert.equal(proprietaire.status, 400, 'le propriétaire écrit encore dans sa fiche');
});

test('carnet : une note se corrige et se retire, et garde sa trace', async () => {
  const created = await fetch(`${base}/api/notes`, {
    method: 'POST', headers: hdr(),
    body: JSON.stringify({ entityType: 'renter', entityId: fx.renterId, body: 'à corriger', category: 'rappel' }),
  });
  const [note] = (await created.json()).notes;

  const patched = await fetch(`${base}/api/notes/${note.id}`, {
    method: 'PATCH', headers: hdr(), body: JSON.stringify({ body: 'corrigée' }),
  });
  assert.equal(patched.status, 200);
  const corrigee = (await patched.json()).notes.find((n) => n.id === note.id);
  assert.equal(corrigee.body, 'corrigée');
  assert.ok(corrigee.updatedBy, 'la correction dit qui l’a faite');

  const removed = await fetch(`${base}/api/notes/${note.id}`, { method: 'DELETE', headers: hdr() });
  assert.equal(removed.status, 200);
  assert.ok(!(await removed.json()).notes.some((n) => n.id === note.id), 'elle quitte le carnet');

  const [[row]] = await pool.query('SELECT deleted_at FROM entity_notes WHERE id = :id', { id: note.id });
  assert.ok(row.deleted_at, 'mais pas la base : un litige doit pouvoir la retrouver');
});

test('le carnet suit la permission de la fiche qu’il accompagne', async () => {
  // Demande utilisateur (2026-12-10) : le carnet porte les incidents, les relances et les rapports
  // de visite d'un locataire. Il était ouvert à tout employé connecté, alors que la fiche exige
  // `locataires` — un employé sans ce droit lisait et écrivait ce qu'il ne pouvait pas consulter.
  const [u] = await pool.query(
    `INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash)
     VALUES (:t, 'agent', 'Agent', 'SansDroit', :p, 'x')`,
    { t: fx.tenantId, p: `07${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  const agentId = u.insertId;
  const agentHdr = () => ({
    Authorization: `Bearer ${signAccessToken({ sub: agentId, tenantId: fx.tenantId, role: 'agent' })}`,
    'Content-Type': 'application/json',
  });

  // Sans permission : ni lecture ni écriture. 404 et non 403 — dire « interdit » révélerait que la
  // fiche existe.
  const lecture = await fetch(`${base}/api/notes?entityType=renter&entityId=${fx.renterId}`, { headers: agentHdr() });
  assert.equal(lecture.status, 404);
  const ecriture = await fetch(`${base}/api/notes`, {
    method: 'POST', headers: agentHdr(),
    body: JSON.stringify({ entityType: 'renter', entityId: fx.renterId, body: 'Ne doit pas passer' }),
  });
  assert.equal(ecriture.status, 404);

  // Avec la permission de la fiche, le carnet s'ouvre.
  await pool.query(
    "INSERT INTO user_permissions (user_id, permission_key) VALUES (:id, 'locataires')",
    { id: agentId },
  );
  const apres = await fetch(`${base}/api/notes?entityType=renter&entityId=${fx.renterId}`, { headers: agentHdr() });
  assert.equal(apres.status, 200);

  // Mais le droit sur les locataires n'ouvre pas le carnet d'un propriétaire.
  const proprio = await fetch(`${base}/api/notes?entityType=owner&entityId=${fx.ownerId}`, { headers: agentHdr() });
  assert.equal(proprio.status, 404);
});

test('une note appartient à qui l’a écrite : un collègue ne la corrige ni ne la retire', async () => {
  // Règle de l'utilisateur (2026-12-10) : « personne ne doit avoir le droit de supprimer quelque
  // chose de l'autre ». Le carnet est un registre daté et signé — en cas de litige, ce qu'un
  // collègue a constaté doit rester tel qu'il l'a écrit. Le planning applique déjà cette règle.
  const [u] = await pool.query(
    `INSERT INTO users (tenant_id, role, first_name, last_name, phone, password_hash)
     VALUES (:t, 'agent', 'Collègue', 'Autre', :p, 'x')`,
    { t: fx.tenantId, p: `06${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}` },
  );
  await pool.query(
    "INSERT INTO user_permissions (user_id, permission_key) VALUES (:id, 'locataires')",
    { id: u.insertId },
  );
  const collegue = () => ({
    Authorization: `Bearer ${signAccessToken({ sub: u.insertId, tenantId: fx.tenantId, role: 'agent' })}`,
    'Content-Type': 'application/json',
  });

  // Le DG écrit une note.
  const creee = await fetch(`${base}/api/notes`, {
    method: 'POST', headers: hdr(),
    body: JSON.stringify({ entityType: 'renter', entityId: fx.renterId, title: 'Constat', body: 'Fuite constatée le 10.' }),
  });
  assert.equal(creee.status, 201);
  const { notes: apresCreation } = await creee.json();
  const note = apresCreation[0];
  assert.equal(note.isMine, true, 'son auteur la reconnaît comme sienne');

  // Le collègue la voit, mais elle n'est pas à lui.
  const vue = await fetch(`${base}/api/notes?entityType=renter&entityId=${fx.renterId}`, { headers: collegue() });
  const { notes: vues } = await vue.json();
  assert.equal(vues.find((n) => n.id === note.id).isMine, false);

  // Il ne peut ni la corriger ni la retirer.
  const correction = await fetch(`${base}/api/notes/${note.id}`, {
    method: 'PATCH', headers: collegue(), body: JSON.stringify({ body: 'Rien vu du tout.' }),
  });
  assert.equal(correction.status, 403);
  const retrait = await fetch(`${base}/api/notes/${note.id}`, { method: 'DELETE', headers: collegue() });
  assert.equal(retrait.status, 403);

  // Et la note est intacte.
  const [[row]] = await pool.query('SELECT body, deleted_at FROM entity_notes WHERE id = :id', { id: note.id });
  assert.equal(row.body, 'Fuite constatée le 10.');
  assert.equal(row.deleted_at, null);

  // Son auteur, lui, la retire sans difficulté.
  const parAuteur = await fetch(`${base}/api/notes/${note.id}`, { method: 'DELETE', headers: hdr() });
  assert.equal(parAuteur.status, 200);
});
