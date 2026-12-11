'use strict';

/**
 * Une valeur avec une espace dans le `.env` cassait les sauvegardes.
 *
 * `deploy/backup-db.sh` et `deploy/restore-test.sh` chargeaient le `.env` avec
 * `set -a; . ./.env; set +a`, ce qui l'EXÉCUTE comme du code shell. Une valeur non entourée de
 * guillemets contenant une espace devient alors deux mots : une affectation, puis une commande.
 *
 *   PLATFORM_LEGAL_NAME=Africa Immo Management
 *   → ./.env: line 76: Immo: command not found   (la sauvegarde s'arrête là)
 *
 * Docker Compose lit ce même fichier avec ses propres règles et l'accepte : le `.env` était donc
 * valide pour l'application tout en rendant les sauvegardes impossibles. Et comme
 * `.env.prod.example` livrait la ligne telle quelle, chaque déploiement héritait du défaut.
 * Constaté en production le 2026-12-11, à la toute première sauvegarde.
 *
 * Les champs touchés sont ceux qui contiennent presque toujours une espace : le nom du cabinet,
 * son adresse postale. `deploy/load-env.sh` lit désormais le fichier sans l'exécuter.
 *
 * Trois tests : le chargeur résiste aux valeurs difficiles, les scripts ne sourcent plus le
 * fichier, et le modèle livré ne contient plus de valeur à espace sans guillemets.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const LOADER = path.join(ROOT, 'deploy', 'load-env.sh');

test('load_env accepte les valeurs que le shell refusait', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(
    envFile,
    [
      '# commentaire ignoré',
      '',
      'PLATFORM_LEGAL_NAME=Africa Immo Management',
      "PLATFORM_LEGAL_ADDRESS=Rue 12, Fidjrossè — Cotonou, Bénin",
      'CABINET=Cabinet M Conseils',
      'AVEC_APOSTROPHE=Gestion d’immeubles',
      'AVEC_DOLLAR=mot$depasse`echo nope`',
      'ENTRE_GUILLEMETS="valeur citée"',
      'BASE64_PASSPHRASE=aB3+cD/eF9gH=',
      'VIDE=',
      'pas_une_ligne_valide',
      'MAJUSCULE_APRES=ok',
    ].join('\n'),
    'utf8',
  );

  const script = `
    . '${LOADER}'
    load_env '${envFile}'
    printf '%s\\n' "$PLATFORM_LEGAL_NAME" "$PLATFORM_LEGAL_ADDRESS" "$CABINET" "$AVEC_APOSTROPHE" \
      "$AVEC_DOLLAR" "$ENTRE_GUILLEMETS" "$BASE64_PASSPHRASE" "[$VIDE]" "$MAJUSCULE_APRES"
  `;
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8' }).split('\n');

  assert.equal(out[0], 'Africa Immo Management');
  assert.equal(out[1], 'Rue 12, Fidjrossè — Cotonou, Bénin');
  assert.equal(out[2], 'Cabinet M Conseils');
  assert.equal(out[3], 'Gestion d’immeubles');
  // Ni substitution de variable, ni exécution de commande : la valeur arrive intacte.
  assert.equal(out[4], 'mot$depasse`echo nope`');
  assert.equal(out[5], 'valeur citée');
  assert.equal(out[6], 'aB3+cD/eF9gH=');
  assert.equal(out[7], '[]');
  assert.equal(out[8], 'ok');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('les scripts de sauvegarde n’exécutent plus le .env', () => {
  for (const name of ['backup-db.sh', 'restore-test.sh']) {
    const body = fs.readFileSync(path.join(ROOT, 'deploy', name), 'utf8');
    assert.ok(
      !/^\s*set -a;\s*\.\s+\.\/\.env/m.test(body),
      `${name} source encore le .env : une valeur avec une espace y casserait la sauvegarde`,
    );
    assert.ok(body.includes('load_env'), `${name} doit charger le .env via load_env`);
  }
});

test('le modèle .env livré ne contient aucune valeur à espace sans guillemets', () => {
  const example = fs.readFileSync(path.join(ROOT, '.env.prod.example'), 'utf8');
  const fautives = example
    .split('\n')
    .map((l, i) => ({ n: i + 1, l }))
    .filter(({ l }) => /^[A-Za-z_][A-Za-z0-9_]*=[^"'\n]*\s/.test(l));
  assert.deepEqual(
    fautives.map(({ n, l }) => `${n}: ${l}`),
    [],
    'Entourez la valeur de guillemets droits : Docker Compose l’accepte, et le shell aussi.',
  );
});
