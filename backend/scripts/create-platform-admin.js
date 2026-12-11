'use strict';

/**
 * Crée ou met à jour un administrateur de la plateforme (back-office).
 *
 *   node scripts/create-platform-admin.js "Marcel Fagbohoun" info@exemple.com
 *       → demande le mot de passe deux fois, saisie masquée
 *
 *   printf '%s' "$MDP" | node scripts/create-platform-admin.js "Nom" email
 *       → lit le mot de passe sur l'entrée standard (automatisation)
 *
 * Le mot de passe n'est JAMAIS un argument : `argv` est lisible par tous les utilisateurs de la
 * machine via `ps`. La variable d'environnement PLATFORM_ADMIN_PASSWORD reste acceptée pour ne
 * pas casser l'existant, mais elle n'est plus la seule voie — c'est elle qui poussait à écrire
 * le secret sur la ligne de commande.
 *
 * Sur un e-mail déjà présent, le mot de passe est remplacé et le compte réactivé : c'est la
 * procédure de réinitialisation quand on a perdu l'accès au back-office.
 */

const { pool, closePool } = require('../src/config/db');
const { hashPassword } = require('../src/utils/password');
const { readSecret } = require('../src/utils/readSecret');

const MIN_LENGTH = 12;

function usage(message) {
  console.error(`✖ ${message}`);
  console.error('');
  console.error('Usage : node scripts/create-platform-admin.js "Nom Prénom" adresse@exemple.com');
  console.error('        Le mot de passe est demandé (saisie masquée) ou lu sur l’entrée standard.');
  process.exit(1);
}

async function obtainPassword() {
  if (process.env.PLATFORM_ADMIN_PASSWORD) return process.env.PLATFORM_ADMIN_PASSWORD;

  const password = await readSecret(`Mot de passe (${MIN_LENGTH} caractères minimum) : `);
  // Sans terminal, le mot de passe arrive par un tuyau : il n'y a personne pour le confirmer.
  if (!process.stdin.isTTY) return password;

  const confirmation = await readSecret('Confirmez le mot de passe : ');
  if (password !== confirmation) usage('Les deux saisies diffèrent — rien n’a été modifié.');
  return password;
}

(async () => {
  const [name, email] = process.argv.slice(2);
  if (!name) usage('Nom manquant.');
  if (!email || !email.includes('@')) usage('Adresse e-mail manquante ou invalide.');

  const password = await obtainPassword();
  if (!password || password.length < MIN_LENGTH) {
    usage(`Mot de passe trop court : ${password ? password.length : 0} caractère(s), ${MIN_LENGTH} minimum.`);
  }

  const hash = await hashPassword(password);
  const [result] = await pool.query(
    "INSERT INTO platform_admins (email, name, password_hash) VALUES (:email, :name, :hash)"
    + " ON DUPLICATE KEY UPDATE name = VALUES(name), password_hash = VALUES(password_hash), status = 'active'",
    { email: email.toLowerCase(), name, hash },
  );

  // MySQL renvoie 1 ligne affectée pour une création, 2 pour une mise à jour.
  const action = result.affectedRows > 1 ? 'Mot de passe remplacé pour' : 'Administrateur créé :';
  console.log(`✔ ${action} ${email.toLowerCase()}`);
  console.log('  Activez la double authentification dès votre première connexion au back-office.');
  await closePool();
})().catch((e) => { console.error(`✖ ${e.message}`); process.exit(1); });
