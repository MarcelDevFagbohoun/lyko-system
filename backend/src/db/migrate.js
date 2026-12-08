'use strict';

/**
 * Runner de migrations SQL minimal et sans dépendance.
 *
 *   node src/db/migrate.js up       → applique les migrations en attente
 *   node src/db/migrate.js status   → liste l'état des migrations
 *
 * Convention : un fichier .sql par migration dans src/db/migrations/,
 * nommé `NNN_description.sql` (ordre lexicographique = ordre d'exécution).
 * Les instructions sont séparées par des `;` en fin de ligne.
 *
 * ── Pourquoi ce runner n'enveloppe PAS tout le fichier dans une transaction ──────────────────────
 *
 * MySQL valide le DDL immédiatement : un `CREATE TABLE` ou un `ALTER TABLE` est écrit sur disque
 * avant même le COMMIT, et aucun ROLLBACK ne le défait. Enrouler tout un fichier dans une
 * transaction donnait donc une fausse sécurité, et un échec réel laissait la base dans un état
 * impossible à rattraper sans intervention manuelle :
 *
 *     le CREATE TABLE avait survécu, les INSERT avaient été annulés, et la migration n'était pas
 *     enregistrée — si bien qu'une relance butait sur « Table already exists » et refusait d'avancer.
 *
 * (Constaté le 2026-12-08 en production chez l'utilisateur, sur la migration 155.)
 *
 * Ce runner suit donc CHAQUE instruction franchie, dans `_migration_steps` :
 *
 *   - une instruction DDL s'exécute seule, hors transaction, et son franchissement est enregistré
 *     aussitôt — on ne fait qu'acter ce que MySQL a déjà rendu irréversible ;
 *   - les instructions DML qui se suivent s'exécutent ensemble dans une transaction, et ne sont
 *     enregistrées qu'une fois celle-ci validée — annulées, elles seront rejouées telles quelles.
 *
 * Une relance reprend exactement là où la précédente s'est arrêtée. L'ordre du fichier est
 * respecté : rien n'est réordonné, une migration peut mêler DDL et DML comme elle l'entend.
 *
 * Ce que cela demande aux fichiers de migration : qu'une suite de DML soit REJOUABLE (gardée par un
 * `NOT EXISTS`, un `INSERT IGNORE` ou équivalent), puisqu'une suite annulée sera réexécutée entière.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool, closePool } = require('../config/db');
const logger = require('../utils/logger');

// `MIGRATIONS_DIR` n'est là que pour les tests du runner : ils ont besoin de migrations
// volontairement cassées, et les écrire dans le vrai dossier empoisonnerait tout `db:migrate`
// suivant si le test était interrompu avant son nettoyage.
const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR
  ? path.resolve(process.env.MIGRATIONS_DIR)
  : path.join(__dirname, 'migrations');

async function ensureMigrationsTable(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      filename VARCHAR(255) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_migrations_filename (filename)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // Les instructions déjà franchies d'une migration interrompue. `statement_hash` protège contre le
  // piège de la reprise : si le fichier .sql a changé entre deux tentatives, les positions ne
  // désignent plus les mêmes instructions, et reprendre à l'aveugle en sauterait de mauvaises.
  await conn.query(`
    CREATE TABLE IF NOT EXISTS _migration_steps (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      filename VARCHAR(255) NOT NULL,
      statement_index INT UNSIGNED NOT NULL,
      statement_hash CHAR(40) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_migration_steps (filename, statement_index)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

function listMigrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

function splitStatements(sql) {
  // Retire les lignes 100% commentaire AVANT de découper, sinon un commentaire
  // d'en-tête ferait passer toute la première instruction pour un commentaire.
  const withoutCommentLines = sql
    .split('\n')
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');
  return withoutCommentLines
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const hashOf = (statement) => crypto.createHash('sha1').update(statement).digest('hex');

/**
 * Une instruction est-elle du DDL ? MySQL l'auto-valide : inutile de l'enrouler dans une
 * transaction, et son effet survit de toute façon à un ROLLBACK.
 */
const DDL_RE = /^\s*(CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i;
const isDdl = (statement) => DDL_RE.test(statement);

async function getApplied(conn) {
  const [rows] = await conn.query('SELECT filename FROM _migrations ORDER BY filename');
  return new Set(rows.map((r) => r.filename));
}

/**
 * Les instructions déjà franchies d'un fichier, par position. Une position dont le hash ne
 * correspond plus au fichier actuel est ignorée : le fichier a changé depuis, mieux vaut tout
 * rejouer et échouer bruyamment que sauter une instruction qui n'est plus la même.
 */
async function getDoneSteps(conn, file, statements) {
  const [rows] = await conn.query(
    'SELECT statement_index, statement_hash FROM _migration_steps WHERE filename = ?',
    [file],
  );
  const done = new Set();
  for (const row of rows) {
    const index = Number(row.statement_index);
    if (statements[index] && hashOf(statements[index]) === row.statement_hash) done.add(index);
  }
  if (rows.length > done.size) {
    logger.warn(
      `${file} : reprise partielle ignorée — le fichier a changé depuis la tentative précédente`,
      { enregistrees: rows.length, reutilisables: done.size },
    );
  }
  return done;
}

const markStep = (conn, file, index, statement) =>
  conn.query(
    'INSERT IGNORE INTO _migration_steps (filename, statement_index, statement_hash) VALUES (?, ?, ?)',
    [file, index, hashOf(statement)],
  );

/**
 * Applique un fichier, en reprenant là où une tentative précédente s'était arrêtée.
 * Les instructions DML consécutives sont regroupées : elles partagent une transaction, donc elles
 * réussissent ou échouent ensemble.
 */
async function applyFile(conn, file, statements, done) {
  let index = 0;
  while (index < statements.length) {
    if (done.has(index)) {
      index += 1;
      continue;
    }

    if (isDdl(statements[index])) {
      await conn.query(statements[index]);
      // Enregistré HORS transaction, juste après : MySQL a déjà tout validé, on ne fait que
      // l'acter pour qu'une relance ne rejoue pas ce `CREATE TABLE`.
      await markStep(conn, file, index, statements[index]);
      index += 1;
      continue;
    }

    // Suite d'instructions DML : tout ou rien.
    const start = index;
    while (index < statements.length && !isDdl(statements[index]) && !done.has(index)) index += 1;
    await conn.beginTransaction();
    try {
      for (let i = start; i < index; i += 1) await conn.query(statements[i]);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    }
    // Après le COMMIT seulement : une suite annulée n'est pas marquée, elle sera rejouée entière.
    for (let i = start; i < index; i += 1) await markStep(conn, file, i, statements[i]);
  }
}

async function up() {
  const conn = await pool.getConnection();
  try {
    await ensureMigrationsTable(conn);
    const applied = await getApplied(conn);
    const pending = listMigrationFiles().filter((f) => !applied.has(f));

    if (pending.length === 0) {
      logger.info('Aucune migration en attente.');
      return;
    }

    for (const file of pending) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const statements = splitStatements(sql);
      const done = await getDoneSteps(conn, file, statements);
      if (done.size > 0) {
        logger.info(
          `Reprise de ${file} : ${done.size} instruction(s) déjà franchie(s) lors d'une tentative précédente`,
        );
      }
      logger.info(`Application de ${file} (${statements.length} instruction(s))`);
      try {
        await applyFile(conn, file, statements, done);
      } catch (err) {
        throw new Error(
          `Échec de la migration ${file} : ${err.message}\n`
            + '  Les instructions déjà franchies sont enregistrées : relancer `npm run db:migrate` '
            + 'reprendra à celle qui a échoué, une fois la cause corrigée.',
        );
      }
      await conn.query('INSERT INTO _migrations (filename) VALUES (?)', [file]);
      // Le détail ne sert plus une fois le fichier entier appliqué : `_migrations` suffit.
      await conn.query('DELETE FROM _migration_steps WHERE filename = ?', [file]);
      logger.info(`✔ ${file}`);
    }
  } finally {
    conn.release();
  }
}

async function status() {
  const conn = await pool.getConnection();
  try {
    await ensureMigrationsTable(conn);
    const applied = await getApplied(conn);
    const files = listMigrationFiles();
    if (files.length === 0) {
      logger.info('Aucun fichier de migration.');
      return;
    }
    const [steps] = await conn.query(
      'SELECT filename, COUNT(*) AS n FROM _migration_steps GROUP BY filename',
    );
    const partial = new Map(steps.map((r) => [r.filename, Number(r.n)]));
    for (const file of files) {
      const mark = applied.has(file) ? '[x]' : partial.has(file) ? '[~]' : '[ ]';
      const note = partial.has(file) && !applied.has(file)
        ? `  (interrompue : ${partial.get(file)} instruction(s) déjà franchie(s))`
        : '';
      process.stdout.write(`${mark} ${file}${note}\n`);
    }
  } finally {
    conn.release();
  }
}

async function main() {
  const cmd = process.argv[2] || 'up';
  try {
    if (cmd === 'up') await up();
    else if (cmd === 'status') await status();
    else {
      process.stderr.write(`Commande inconnue : ${cmd}\nUsage : node src/db/migrate.js [up|status]\n`);
      process.exitCode = 2;
    }
  } catch (err) {
    logger.error('Migration interrompue', { error: err.message });
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}

main();
