'use strict';

/**
 * Une apostrophe droite dans un commentaire SQL casse la requête, en silence.
 *
 * `named-placeholders`, qui remplace nos `:paramètres`, lit le SQL caractère par caractère et prend
 * toute apostrophe pour le début d'une chaîne — y compris à l'intérieur d'un commentaire `--`. Avec
 * un nombre impair d'apostrophes, tout ce qui suit est considéré comme du texte : les paramètres ne
 * sont plus remplacés et la requête compilée est tronquée.
 *
 * Découvert le 2026-12-10 en parcourant l'application avec le compte d'un agent : la liste des
 * locataires répondait 500 avec une erreur de syntaxe MySQL, mais UNIQUEMENT pour un agent au
 * portefeuille restreint — son `:scopeAgentId` était placé après un commentaire français contenant
 * « n'apparaît » et « jusqu'à l'archivage ». Pour un DG, la même requête passait sans rien dire.
 *
 * Deux tests : le mécanisme lui-même, et l'absence de récidive dans tout le code.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');

test('le tokeniseur avale la requête après une apostrophe de commentaire', () => {
  const compile = require('named-placeholders')();
  const [compiled, values] = compile(
    `SELECT 1 FROM t WHERE a = :un
       -- un commentaire qui n'est pas anodin
       AND b = :deux`,
    { un: 1, deux: 2 },
  );
  // La preuve du problème : le second paramètre a disparu, et la requête est coupée.
  assert.equal(values.length, 1, 'le second paramètre devrait être perdu — c’est le bug');
  assert.ok(!compiled.includes('AND b'), 'tout ce qui suit l’apostrophe est avalé');
});

test('aucune requête du code ne porte d’apostrophe droite en commentaire', () => {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  })(SRC);

  const fautes = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/`([^`]*)`/gs)) {
      const body = match[1];
      if (!/\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(body)) continue;
      const startLine = text.slice(0, match.index).split('\n').length;
      body.split('\n').forEach((line, i) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('--') && trimmed.includes("'")) {
          fautes.push(`${path.relative(SRC, file)}:${startLine + i} → ${trimmed.slice(0, 80)}`);
        }
      });
    }
  }

  assert.deepEqual(
    fautes, [],
    'Apostrophe droite dans un commentaire SQL : utilisez l’apostrophe typographique (’).\n'
    + fautes.join('\n'),
  );
});

test('le garde de la couche base refuse la requête avant MySQL', async () => {
  const { pool, closePool } = require('../src/config/db');
  await assert.rejects(
    pool.query(`SELECT 1
       -- ce commentaire n'est pas acceptable
       WHERE 1 = :un`, { un: 1 }),
    (err) => {
      assert.match(err.message, /Apostrophe droite dans un commentaire SQL/);
      return true;
    },
  );
  await closePool();
});
