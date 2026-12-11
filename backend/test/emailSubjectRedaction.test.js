'use strict';

/**
 * Le code de vérification s'écrivait en clair dans les journaux.
 *
 * Deux sujets d'e-mail portent un secret : « 59773825 est votre code de vérification » et son
 * équivalent pour la réinitialisation de mot de passe. `sendViaResend` journalisait le sujet tel
 * quel à chaque échec d'envoi.
 *
 * Constaté le 2026-12-10 en production : le domaine n'était pas encore vérifié chez Resend, les
 * envois échouaient en 403, et le code d'activation se lisait dans `docker compose logs api`.
 * Ça a dépanné ce jour-là — mais ça veut dire que quiconque accède aux journaux pouvait activer
 * un compte, ou prendre la main sur n'importe quel mot de passe via le code de réinitialisation,
 * sans jamais toucher à la boîte du destinataire. Les journaux d'un serveur sont lus par
 * beaucoup plus de monde qu'une boîte e-mail : exploitant, prestataire, outil de supervision,
 * et quiconque a obtenu un accès même partiel à la machine.
 *
 * Deux tests : le masquage lui-même, et l'absence de récidive — aucun appel de journalisation de
 * ce fichier ne doit repasser un sujet brut.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { redactSubject } = require('../src/services/email/sendEmail');

test('un sujet qui porte un code ne laisse rien lire', () => {
  assert.equal(
    redactSubject('59773825 est votre code de vérification'),
    '[masqué] est votre code de vérification',
  );
  assert.equal(
    redactSubject('62079845 est votre code de réinitialisation'),
    '[masqué] est votre code de réinitialisation',
  );

  // Le sujet reste reconnaissable : on sait quel e-mail a échoué.
  assert.match(redactSubject('59773825 est votre code de vérification'), /code de vérification/);

  // Pas de chiffre, rien à masquer.
  assert.equal(
    redactSubject('Bienvenue sur Africa Immo Management 🎉'),
    'Bienvenue sur Africa Immo Management 🎉',
  );

  // Les suites courtes (un nombre de jours) restent lisibles, elles ne sont pas des secrets.
  assert.equal(
    redactSubject('Votre abonnement se termine dans 3 jours'),
    'Votre abonnement se termine dans 3 jours',
  );

  // Valeurs non textuelles : rendues telles quelles, sans lever d'erreur.
  assert.equal(redactSubject(undefined), undefined);
  assert.equal(redactSubject(null), null);
});

test('aucun appel de journalisation ne repasse un sujet brut', () => {
  const file = path.join(__dirname, '..', 'src', 'services', 'email', 'sendEmail.js');
  const body = fs.readFileSync(file, 'utf8');

  const fautifs = body
    .split('\n')
    .map((l, i) => ({ n: i + 1, l }))
    .filter(({ l }) => /logger\.(info|warn|error|debug)\(/.test(l))
    .filter(({ l }) => /[{,]\s*subject\s*[,}]/.test(l));

  assert.deepEqual(
    fautifs.map(({ n, l }) => `${n}: ${l.trim()}`),
    [],
    'Journalisez « subject: redactSubject(subject) » : un sujet brut peut contenir un code à usage unique.',
  );
});
