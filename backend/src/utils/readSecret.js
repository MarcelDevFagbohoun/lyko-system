'use strict';

const readline = require('node:readline');

/**
 * Lit un secret sans jamais le faire passer par la ligne de commande.
 *
 * Les arguments d'un processus (`argv`) sont lisibles par TOUS les utilisateurs de la machine via
 * `ps`. Les variables d'environnement, elles, ne sont lisibles que par le propriétaire du
 * processus. Un script qui n'accepte un mot de passe que par variable d'environnement pousse donc
 * l'utilisateur à écrire :
 *
 *     PLATFORM_ADMIN_PASSWORD='...' node scripts/create-platform-admin.js "Nom" email
 *
 * — où le secret se retrouve dans l'historique du shell, et visible dans `ps` le temps de
 * l'exécution. Constaté le 2026-12-11 : la mise en place du premier administrateur de plateforme
 * a exigé une gymnastique de tuyaux pour contourner le problème, puis a échoué sur une faute de
 * frappe invisible (saisie masquée, aucune confirmation).
 *
 * Deux modes, selon d'où vient l'entrée :
 *
 * - **Terminal** : saisie masquée à l'écran, rien dans l'historique du shell.
 * - **Tuyau ou fichier** (`printf '%s' "$P" | node script.js`) : première ligne lue telle quelle,
 *   ce qui permet l'automatisation sans jamais exposer le secret.
 *
 * L'invite est écrite sur la sortie d'erreur, pour que la sortie standard reste utilisable dans
 * un tuyau.
 */
function readSecret(prompt, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY) return readFirstLine(input);

  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input, output, terminal: true });
    let muted = false;
    rl._writeToOutput = (str) => { if (!muted) output.write(str); };
    rl.on('error', reject);
    rl.question(prompt, (answer) => {
      rl.close();
      output.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

function readFirstLine(input) {
  return new Promise((resolve, reject) => {
    let data = '';
    input.setEncoding('utf8');
    input.on('data', (chunk) => { data += chunk; });
    input.on('end', () => resolve(firstLine(data)));
    input.on('error', reject);
  });
}

/** Première ligne, sans le saut de ligne ni un éventuel retour chariot Windows. */
function firstLine(data) {
  const end = data.indexOf('\n');
  const line = end === -1 ? data : data.slice(0, end);
  return line.replace(/\r$/, '');
}

module.exports = { readSecret, firstLine };
