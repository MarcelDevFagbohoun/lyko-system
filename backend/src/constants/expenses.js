'use strict';

/** Catégorie d'une dépense de fonctionnement du cabinet (section 8). */
const EXPENSE_CATEGORIES = [
  { key: 'loyer_bureau', label: 'Loyer du bureau' },
  { key: 'salaires', label: 'Salaires & charges sociales' },
  { key: 'fournitures', label: 'Fournitures & équipement' },
  { key: 'entretien', label: 'Entretien & réparations' },
  { key: 'transport', label: 'Transport & déplacements' },
  { key: 'communication', label: 'Communication (téléphone, internet)' },
  { key: 'marketing', label: 'Marketing & publicité' },
  { key: 'taxes', label: 'Taxes & redevances' },
  // Charges locatives, étape 2 : facture SBEE/SONEB ou recharge d'un compteur GÉRÉ, avancée par
  // l'entreprise pour un bien puis récupérée chez les locataires. Jamais une charge du cabinet.
  { key: 'charges_locatives', label: 'Charges locatives (eau/électricité d’un bien)' },
  { key: 'autre', label: 'Autre' },
];
const EXPENSE_CATEGORY_KEYS = EXPENSE_CATEGORIES.map((c) => c.key);

/**
 * Catégories qui restent sur LEUR propre règle comptable même imputées à un bien, au lieu de
 * basculer sur l'avance au propriétaire (`depense_bien_proprietaire`) — voir gl/glExpensePosting.js.
 */
const EXPENSE_CATEGORIES_NEVER_OWNER_ADVANCE = ['charges_locatives'];

const EXPENSE_PAYMENT_METHODS = ['especes', 'mobile_money', 'virement', 'cheque'];

module.exports = {
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_KEYS,
  EXPENSE_CATEGORIES_NEVER_OWNER_ADVANCE,
  EXPENSE_PAYMENT_METHODS,
};
