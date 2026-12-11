'use strict';

/**
 * Un mot de passe ne doit jamais passer par la ligne de commande.
 *
 * `scripts/create-platform-admin.js` n'acceptait le mot de passe que par la variable
 * d'environnement PLATFORM_ADMIN_PASSWORD, ce qui pousse à écrire :
 *
 *     PLATFORM_ADMIN_PASSWORD='...' node scripts/create-platform-admin.js "Nom" email
 *
 * Les arguments d'un processus (`argv`) sont lisibles par TOUS les utilisateurs de la machine via
 * `ps` ; les variables d'environnement ne le sont que par le propriétaire du processus. Écrire le
 * secret ainsi le laisse aussi dans l'historique du shell.
 *
 * Constaté le 2026-12-11 à la création du premier administrateur de plateforme : contourner le
 * problème a demandé une gymnastique de tuyaux, puis la connexion a échoué sur une faute de
 * frappe invisible — saisie masquée, aucune confirmation demandée.
 *
 * `readSecret` lit sur l'entrée standard quand elle est branchée sur un tuyau, et demande une
 * saisie masquée avec confirmation sur un terminal.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { readSecret, firstLine } = require('../src/utils/readSecret');

function piped(content) {
  const stream = new PassThrough();
  stream.isTTY = false;
  stream.end(content);
  return stream;
}

test('un secret envoyé par un tuyau arrive intact', async () => {
  assert.equal(await readSecret('ignoré : ', { input: piped('MonMotDePasse2026') }), 'MonMotDePasse2026');

  // Saut de ligne final (le cas d'un `echo`) : retiré.
  assert.equal(await readSecret('x', { input: piped('MonMotDePasse2026\n') }), 'MonMotDePasse2026');

  // Fichier édité sous Windows.
  assert.equal(await readSecret('x', { input: piped('MonMotDePasse2026\r\n') }), 'MonMotDePasse2026');

  // Seule la première ligne compte.
  assert.equal(await readSecret('x', { input: piped('premier\nsecond\n') }), 'premier');

  // Caractères que le shell aurait interprétés : rien n'est évalué ici.
  assert.equal(await readSecret('x', { input: piped('a$b`c`d e"f\n') }), 'a$b`c`d e"f');

  // Espaces internes et finaux conservés : ils font partie du mot de passe.
  assert.equal(await readSecret('x', { input: piped('deux mots  \n') }), 'deux mots  ');
});

test('firstLine isole la première ligne', () => {
  assert.equal(firstLine('abc'), 'abc');
  assert.equal(firstLine('abc\n'), 'abc');
  assert.equal(firstLine('abc\r\n'), 'abc');
  assert.equal(firstLine('abc\ndef'), 'abc');
  assert.equal(firstLine(''), '');
});

test('le script de création n’accepte plus le mot de passe en argument', () => {
  const body = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'create-platform-admin.js'), 'utf8');

  // Le mot de passe ne doit jamais être lu depuis argv.
  const argvLine = body.split('\n').find((l) => l.includes('process.argv'));
  assert.ok(argvLine, 'le script doit lire son nom et son e-mail depuis argv');
  assert.ok(
    !/password/i.test(argvLine),
    'le mot de passe ne doit pas venir de argv : il serait visible par `ps` pour tous les utilisateurs',
  );

  assert.ok(body.includes('readSecret'), 'le script doit demander le mot de passe sans l’afficher');
  assert.ok(body.includes('Confirmez'), 'une confirmation évite la faute de frappe invisible');
});
