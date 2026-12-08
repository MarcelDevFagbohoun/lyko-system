'use strict';

/**
 * Le runner de migrations, éprouvé sur la panne qu'il est censé rendre impossible.
 *
 * Le 2026-12-08, la migration 155 a échoué en production APRÈS son `CREATE TABLE`. MySQL valide le
 * DDL immédiatement : le ROLLBACK a défait les INSERT mais pas la table, et la migration n'a pas été
 * enregistrée. La relance butait alors sur « Table already exists » et refusait d'avancer — base à
 * moitié migrée, application cassée, déblocage manuel en base obligatoire.
 *
 * Ces tests rejouent ce scénario exact : une migration qui échoue au milieu, puis sa relance.
 *
 * Le runner tourne en SOUS-PROCESSUS, comme en vrai : il appelle `main()` à l'import et ferme le
 * pool en sortant, donc l'importer ici le lancerait au chargement du fichier de test.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const { pool, closePool } = require('../src/config/db');

// Un dossier à nous : ces migrations sont volontairement cassées, elles n'ont rien à faire dans le
// vrai dossier — un test interrompu y laisserait des fichiers qui bloqueraient tout `db:migrate`.
const MIGRATIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lyko-migrations-'));
const RUNNER = path.join(__dirname, '../src/db/migrate.js');
const PREFIX = '999_test_runner';
const TABLE = '_runner_probe';

const written = [];

/** Écrit une migration jetable et renvoie son nom de fichier. */
function writeMigration(suffix, sql) {
  const filename = `${PREFIX}_${suffix}.sql`;
  fs.writeFileSync(path.join(MIGRATIONS_DIR, filename), sql);
  written.push(filename);
  return filename;
}

/** Lance le runner comme le ferait `npm run db:migrate`, et renvoie sa sortie et son code. */
function runMigrate(command = 'up') {
  // `spawnSync` et non `execFileSync` : le logger écrit sur la sortie d'erreur, qu'il faut lire
  // aussi quand le runner RÉUSSIT (un avertissement de reprise sort là).
  const res = spawnSync('node', [RUNNER, command], {
    encoding: 'utf8',
    env: { ...process.env, MIGRATIONS_DIR },
  });
  return { ok: res.status === 0, output: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

const tableExists = async (name) => {
  const [rows] = await pool.query(
    'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1',
    [name],
  );
  return rows.length > 0;
};

const probeRows = async () => {
  const [rows] = await pool.query(`SELECT label FROM ${TABLE} ORDER BY label`);
  return rows.map((r) => r.label);
};

const cleanup = async () => {
  for (const file of written) {
    const full = path.join(MIGRATIONS_DIR, file);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  }
  written.length = 0;
  await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  await pool.query("DELETE FROM _migrations WHERE filename LIKE '999_test_runner%'");
  await pool.query("DELETE FROM _migration_steps WHERE filename LIKE '999_test_runner%'").catch(() => {});
};

before(cleanup);
beforeEach(cleanup);
after(async () => {
  await cleanup();
  fs.rmSync(MIGRATIONS_DIR, { recursive: true, force: true });
  await closePool();
});

test('une migration qui échoue après son CREATE TABLE reprend là où elle s’est arrêtée', async () => {
  // Exactement la forme de la migration 155 : du DDL, puis des INSERT — et une erreur au milieu.
  const file = writeMigration(
    'resume',
    `CREATE TABLE ${TABLE} (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  label VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_label (label)
) ENGINE=InnoDB;

INSERT INTO ${TABLE} (label) SELECT 'premier' FROM dual
  WHERE NOT EXISTS (SELECT 1 FROM (SELECT label FROM ${TABLE}) x WHERE x.label = 'premier');

INSERT INTO ${TABLE} (label) VALUES (SELECT_COLONNE_QUI_NEXISTE_PAS);
`,
  );

  const first = runMigrate();
  assert.equal(first.ok, false, 'la migration doit échouer');
  assert.match(first.output, /Échec de la migration/);

  // L'état après l'échec : la table survit (MySQL a validé le DDL), la migration n'est pas
  // enregistrée, mais les instructions franchies le sont.
  assert.equal(await tableExists(TABLE), true, 'MySQL ne défait pas un CREATE TABLE');
  const [applied] = await pool.query('SELECT 1 FROM _migrations WHERE filename = ?', [file]);
  assert.equal(applied.length, 0, 'la migration ne compte pas comme appliquée');
  const [steps] = await pool.query('SELECT statement_index FROM _migration_steps WHERE filename = ?', [file]);
  assert.deepEqual(
    steps.map((s) => Number(s.statement_index)),
    [0],
    'seul le CREATE est acquis : les deux INSERT se suivent, donc ils partagent une transaction et tombent ensemble',
  );
  assert.deepEqual(await probeRows(), [], 'le premier INSERT a bien été annulé avec le second');

  // On corrige la cause, exactement comme on le ferait en vrai, et on relance.
  fs.writeFileSync(
    path.join(MIGRATIONS_DIR, file),
    fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8').replace('SELECT_COLONNE_QUI_NEXISTE_PAS', "'second'"),
  );

  const second = runMigrate();
  assert.equal(second.ok, true, `la relance doit passer : ${second.output}`);
  assert.match(second.output, /Reprise de 999_test_runner_resume\.sql : 1 instruction\(s\)/);
  assert.match(second.output, /✔ 999_test_runner_resume\.sql/);

  // C'est tout l'enjeu : le CREATE TABLE n'est PAS rejoué — il échouerait sur « Table already
  // exists », ce qui est très exactement la panne du 2026-12-08. Les INSERT, eux, sont rejoués
  // entièrement : d'où la règle qu'ils doivent être rejouables (celui-ci est gardé par NOT EXISTS).
  assert.deepEqual(await probeRows(), ['premier', 'second']);
  const [after] = await pool.query('SELECT 1 FROM _migrations WHERE filename = ?', [file]);
  assert.equal(after.length, 1);
  const [leftovers] = await pool.query('SELECT 1 FROM _migration_steps WHERE filename = ?', [file]);
  assert.equal(leftovers.length, 0, 'le détail est effacé une fois le fichier entier appliqué');
});

test('une suite de DML annulée est rejouée en entier, jamais à moitié', async () => {
  const file = writeMigration(
    'dml',
    `CREATE TABLE ${TABLE} (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  label VARCHAR(40) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_label (label)
) ENGINE=InnoDB;

INSERT INTO ${TABLE} (label) VALUES ('a');
INSERT INTO ${TABLE} (label) VALUES ('b');
INSERT INTO ${TABLE} (label) VALUES (COLONNE_INVALIDE);
`,
  );

  assert.equal(runMigrate().ok, false);
  assert.deepEqual(await probeRows(), [], 'les trois INSERT forment un bloc : aucun ne reste');
  const [steps] = await pool.query('SELECT statement_index FROM _migration_steps WHERE filename = ?', [file]);
  assert.deepEqual(
    steps.map((s) => Number(s.statement_index)),
    [0],
    'seul le DDL est acquis ; la suite de DML annulée n’est pas marquée',
  );

  fs.writeFileSync(
    path.join(MIGRATIONS_DIR, file),
    fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8').replace('COLONNE_INVALIDE', "'c'"),
  );
  assert.equal(runMigrate().ok, true);
  assert.deepEqual(await probeRows(), ['a', 'b', 'c'], 'rejouée en entier, sans doublon ni manque');
});

test('un fichier modifié entre deux tentatives ne reprend pas à l’aveugle', async () => {
  const file = writeMigration(
    'changed',
    `CREATE TABLE ${TABLE} (id INT UNSIGNED NOT NULL AUTO_INCREMENT, label VARCHAR(40) NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB;

INSERT INTO ${TABLE} (label) VALUES (ERREUR_VOLONTAIRE);
`,
  );
  assert.equal(runMigrate().ok, false);

  // Le fichier est réécrit DIFFÉREMMENT : la position 0 ne désigne plus la même instruction.
  // Reprendre sur les positions enregistrées sauterait une instruction qui n'est plus la bonne.
  fs.writeFileSync(
    path.join(MIGRATIONS_DIR, file),
    `DROP TABLE IF EXISTS ${TABLE};

CREATE TABLE ${TABLE} (id INT UNSIGNED NOT NULL AUTO_INCREMENT, label VARCHAR(40) NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB;

INSERT INTO ${TABLE} (label) VALUES ('refait');
`,
  );
  const second = runMigrate();
  assert.equal(second.ok, true, second.output);
  assert.match(second.output, /le fichier a changé depuis la tentative précédente/);
  assert.deepEqual(await probeRows(), ['refait']);
});

test('status signale une migration interrompue au lieu de la dire simplement en attente', async () => {
  const file = writeMigration(
    'status',
    `CREATE TABLE ${TABLE} (id INT UNSIGNED NOT NULL AUTO_INCREMENT, PRIMARY KEY (id)) ENGINE=InnoDB;

INSERT INTO ${TABLE} (id) VALUES (ERREUR);
`,
  );
  assert.equal(runMigrate().ok, false);
  const out = runMigrate('status').output;
  assert.match(out, new RegExp(`\\[~\\] ${file.replace('.', '\\.')}\\s+\\(interrompue : 1 instruction`));
});

test('une migration saine passe du premier coup et ne laisse aucune trace de reprise', async () => {
  const file = writeMigration(
    'ok',
    `CREATE TABLE ${TABLE} (id INT UNSIGNED NOT NULL AUTO_INCREMENT, label VARCHAR(40) NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB;

INSERT INTO ${TABLE} (label) VALUES ('x');
`,
  );
  const result = runMigrate();
  assert.equal(result.ok, true, result.output);
  assert.doesNotMatch(result.output, /Reprise de/);
  assert.deepEqual(await probeRows(), ['x']);
  const [steps] = await pool.query('SELECT 1 FROM _migration_steps WHERE filename = ?', [file]);
  assert.equal(steps.length, 0);
});
