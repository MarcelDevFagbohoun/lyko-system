'use strict';

/**
 * Le mot de passe MySQL ne doit pas passer par la ligne de commande.
 *
 * Les scripts de sauvegarde appelaient `mysqldump -u root -p"$DB_ROOT_PASSWORD"`. Or `argv` est
 * lisible par tout utilisateur de la machine via `ps`, contrairement à l'environnement d'un
 * processus, lisible seulement par son propriétaire. MySQL le signalait d'ailleurs à chaque
 * appel :
 *
 *   mysqldump: [Warning] Using a password on the command line interface can be insecure.
 *
 * Une fois par sauvegarde, une dizaine de fois par test de restauration — assez pour qu'on cesse
 * de le lire, ce qui est le pire sort pour un avertissement. L'exposition restait confinée au
 * conteneur `db`, donc modérée, mais la correction est simple.
 *
 * `db_exec` écrit le mot de passe dans un fichier temporaire en 600 avec `printf`, une primitive
 * interne du shell qui ne crée aucun processus : la valeur ne passe par aucun `argv`. Le
 * conteneur possède déjà MYSQL_ROOT_PASSWORD dans son environnement, rien ne traverse depuis
 * l'hôte.
 *
 * Le premier test exécute réellement `db_exec` en simulant le conteneur par une fonction shell,
 * avec un faux client qui rapporte ses arguments. Le second interdit la récidive.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const SECRET = 'SuperSecret Passw0rd!';

test('db_exec ne met jamais le mot de passe dans les arguments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbexec-'));
  const fake = path.join(dir, 'fakeclient');
  fs.writeFileSync(
    fake,
    ['#!/bin/sh', 'echo "ARGV: $*"', 'for a in "$@"; do',
      '  case "$a" in --defaults-extra-file=*) f="${a#--defaults-extra-file=}";; esac',
      'done',
      'echo "CNF_MODE: $(stat -c %a "$f")"',
      'echo "CNF_PATH: $f"',
      'echo "CNF_PASSWORD: $(sed -n "s/^password=//p" "$f")"'].join('\n'),
    { mode: 0o755 },
  );

  // `fakecompose` remplace `docker compose exec -T db` : il retire ces trois arguments et exécute
  // la suite localement. Le corps du `sh -c` de db_exec est donc réellement joué.
  const script = `
    . ./deploy/db-exec.sh
    fakecompose() { shift 3; "$@"; }
    COMPOSE=fakecompose
    db_exec fakeclient --single-transaction "ma_base"
  `;
  const out = execFileSync('bash', ['-c', script], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, MYSQL_ROOT_PASSWORD: SECRET },
  });

  const line = (prefix) => (out.split('\n').find((l) => l.startsWith(prefix)) || '').slice(prefix.length);

  // Le point central : rien du secret dans argv.
  assert.ok(!line('ARGV: ').includes(SECRET), `mot de passe présent dans argv : ${line('ARGV: ')}`);
  assert.ok(!line('ARGV: ').includes('-p'), 'aucune option -p ne doit être passée');

  // Mais il doit bien parvenir au client, sinon on a juste cassé la sauvegarde.
  assert.equal(line('CNF_PASSWORD: '), SECRET);
  assert.equal(line('CNF_MODE: '), '600', 'le fichier de configuration doit être illisible par les autres');

  // Et ne pas rester derrière.
  assert.ok(!fs.existsSync(line('CNF_PATH: ')), 'le fichier temporaire doit être supprimé');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('plus aucun mot de passe MySQL en ligne de commande', () => {
  const fichiers = ['deploy/backup-db.sh', 'deploy/restore-test.sh', 'compose.prod.yml'];
  const fautifs = [];

  for (const f of fichiers) {
    fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').forEach((l, i) => {
      // `-p` collé à une variable ou à des guillemets : la forme qui expose le mot de passe.
      if (/-p["'$]/.test(l)) fautifs.push(`${f}:${i + 1}: ${l.trim()}`);
    });
  }

  assert.deepEqual(
    fautifs,
    [],
    'Utilisez db_exec (ou MYSQL_PWD) : `-p<mot de passe>` est lisible par `ps` pour tous les utilisateurs.',
  );
});
