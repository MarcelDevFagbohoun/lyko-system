'use strict';

/**
 * Les numéros de téléphone tirés au hasard dans les tests doivent TOUJOURS être valides.
 *
 * Les tests fabriquaient leurs numéros ainsi :
 *
 *     phone: `07${Math.floor(Math.random() * 100000000)}`
 *
 * `Math.random() * 100000000` rend un entier de 1 à 8 chiffres. Avec le préfixe, le numéro
 * n'atteint les 10 chiffres exigés par `PHONE_LOCAL_RE` (/^0\d{9}$/) que si le tirage sort 8
 * chiffres — c'est-à-dire **9 fois sur 10**. Une fois sur dix, le numéro est trop court et la
 * création du locataire est refusée en 400.
 *
 * Constaté le 2026-12-12 : la CI a échoué sur `openingDebtItems.test.js` (400 au lieu de 201, puis
 * quatre dominos), et la MÊME exécution relancée sans toucher au code est passée. Un test qui
 * échoue une fois sur dix est pire qu'un test qui échoue toujours : on finit par relancer sans
 * regarder, et le jour où l'échec est réel, on relance aussi.
 *
 * `test/auth.test.js` connaissait déjà le remède (`padStart(8, '0')`) dans son helper local ; il
 * n'avait simplement jamais été étendu aux 50 autres occurrences.
 *
 * Ce test verrouille les deux bouts : la forme corrigée produit bien des numéros valides, et plus
 * aucun fichier n'utilise la forme nue.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { normalizeBeninPhone } = require('../src/validators/auth');

const TEST_DIR = __dirname;
const FORME_NUE = 'Math.floor(Math.random() * 100000000)';
const FORME_SURE = `String(${FORME_NUE}).padStart(8, '0')`;

test('la forme corrigée ne produit que des numéros béninois valides', () => {
  for (const prefixe of ['01', '03', '07', '09']) {
    for (let i = 0; i < 5000; i++) {
      const numéro = `${prefixe}${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`;
      assert.ok(
        normalizeBeninPhone(numéro),
        `numéro rejeté par la validation : ${numéro} (${numéro.length} caractères)`,
      );
    }
  }
});

test('la forme nue produisait bien un numéro invalide une fois sur dix', () => {
  // On vérifie que le problème était réel, pas supposé : sans ce contrôle, le test ci-dessus
  // passerait tout aussi bien si le correctif était inutile.
  let invalides = 0;
  const tirages = 20000;
  for (let i = 0; i < tirages; i++) {
    if (!normalizeBeninPhone(`07${Math.floor(Math.random() * 100000000)}`)) invalides++;
  }
  const taux = invalides / tirages;
  assert.ok(taux > 0.08 && taux < 0.12, `taux d'invalidité attendu autour de 10 %, mesuré ${(taux * 100).toFixed(1)} %`);
});

test('aucun fichier de test n’utilise plus la forme nue', () => {
  const fautifs = [];

  const parcourir = (dir) => {
    for (const entrée of fs.readdirSync(dir, { withFileTypes: true })) {
      const complet = path.join(dir, entrée.name);
      if (entrée.isDirectory()) { parcourir(complet); continue; }
      if (!entrée.name.endsWith('.js')) continue;
      if (complet === __filename) continue; // ce fichier cite la forme nue pour la démontrer
      const contenu = fs.readFileSync(complet, 'utf8');
      const nues = contenu.split(FORME_NUE).length - 1;
      const sûres = contenu.split(FORME_SURE).length - 1;
      if (nues > sûres) fautifs.push(path.relative(TEST_DIR, complet));
    }
  };
  parcourir(TEST_DIR);

  assert.deepEqual(
    fautifs,
    [],
    `Entourez le tirage de String(...).padStart(8, '0') : sans cela, un numéro sur dix est trop court et le test échoue au hasard.`,
  );
});
