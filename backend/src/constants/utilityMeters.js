'use strict';

/**
 * Charges locatives, étape 1/5 (spécification utilisateur du 2026-12-07) — vocabulaire partagé par
 * le serveur et les écrans, pour que les deux parlent exactement des mêmes choses.
 */

// L'énergie fixe l'unité de mesure : c'est le premier choix du formulaire, et il décide du reste.
const UTILITY_TYPES = [
  { key: 'sbee', label: 'Électricité (SBEE)', unit: 'kWh' },
  { key: 'soneb', label: 'Eau (SONEB)', unit: 'm³' },
];

const METER_KINDS = [
  { key: 'compteur', label: 'Compteur' },
  { key: 'decompteur', label: 'Décompteur' },
];

const PAYMENT_MODES = [
  { key: 'carte', label: 'À carte (prépayé)' },
  { key: 'postpaye', label: 'Postpayé (facture)' },
];

/**
 * Qui paie la facture décide de tout le suivi :
 * - `entreprise` → compteur « géré » : l'entreprise avance la facture puis récupère chez les
 *   locataires. Ce sont les compteurs PRIORITAIRES (accueil, tableau de bord, onglet À faire).
 * - `locataire` → compteur « enregistré » : l'entreprise n'a ni facture à payer ni relevé à faire,
 *   seulement une vérification mensuelle pour voir qui ne paie pas.
 */
const BILLING_OWNERS = [
  { key: 'entreprise', label: "L'entreprise (compteur géré)" },
  { key: 'locataire', label: 'Le locataire (compteur enregistré)' },
];

// Qui supporte l'écart entre la facture du compteur et le total facturé aux locataires.
const VARIANCE_BEARERS = [
  { key: 'proprietaire', label: 'Le propriétaire' },
  { key: 'locataires', label: 'Les locataires' },
];

const VARIANCE_SPLITS = [
  { key: 'prorata', label: 'Au prorata de la consommation' },
  { key: 'parts_egales', label: 'En parts égales' },
];

/**
 * Charges locatives, étape 4 : les trois seuls états qu'un agent peut constater en passant devant un
 * compteur enregistré. Volontairement trois et pas plus — un état qu'on ne peut pas vérifier à l'œil
 * ne serait jamais saisi honnêtement.
 */
const CHECK_STATUSES = [
  { key: 'a_jour', label: 'À jour' },
  { key: 'impaye', label: 'Facture impayée' },
  { key: 'coupe', label: 'Compteur coupé' },
];

const keys = (list) => list.map((item) => item.key);
const labelOf = (list, key) => list.find((item) => item.key === key)?.label ?? key;

module.exports = {
  UTILITY_TYPES,
  METER_KINDS,
  PAYMENT_MODES,
  BILLING_OWNERS,
  VARIANCE_BEARERS,
  VARIANCE_SPLITS,
  CHECK_STATUSES,
  UTILITY_TYPE_KEYS: keys(UTILITY_TYPES),
  METER_KIND_KEYS: keys(METER_KINDS),
  PAYMENT_MODE_KEYS: keys(PAYMENT_MODES),
  BILLING_OWNER_KEYS: keys(BILLING_OWNERS),
  VARIANCE_BEARER_KEYS: keys(VARIANCE_BEARERS),
  VARIANCE_SPLIT_KEYS: keys(VARIANCE_SPLITS),
  CHECK_STATUS_KEYS: keys(CHECK_STATUSES),
  checkStatusLabel: (key) => labelOf(CHECK_STATUSES, key),
  unitOf: (utilityType) => UTILITY_TYPES.find((t) => t.key === utilityType)?.unit ?? '',
  utilityLabel: (key) => labelOf(UTILITY_TYPES, key),
};
