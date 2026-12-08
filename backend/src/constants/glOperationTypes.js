'use strict';

/**
 * Catalogue des types d'opération métier reconnus par le moteur comptable —
 * DOIT rester synchronisé avec `gl_posting_rules.operation_type` (une règle
 * par type, voir `db/seedGeneralLedger.js`). Le moteur (`glPostingService`)
 * refuse tout type absent de cette liste : jamais de règle inventée à la
 * volée depuis une route.
 */
const GL_OPERATION_TYPES = [
  'loyer_encaisse',
  'dette_initiale_encaissee',
  'prorata_entree_encaisse',
  'frais_agence_encaisse',
  'vente_bien_commission_encaissee',
  'produit_service_encaisse',
  'produit_financier_encaisse',
  'produit_divers_encaisse',
  'charge_locative_encaissee',
  'charge_locative_reglee_par_caution',
  'caution_recue',
  'caution_restituee',
  'caution_restituee_avec_retenue',
  'complement_sortie_encaisse_proprietaire',
  'frais_reparation_preleve_proprietaire',
  'caution_supplementaire_recue',
  'caution_supplementaire_restituee',
  'charge_ajoutee_solde_proprietaire',
  'caution_reversee_proprietaire',
  'caution_recuperee_proprietaire',
  'reversement_proprietaire',
  'reglement_irf',
  'reglement_tva',
  'salaire_paye',
  'salaire_paye_detaille',
  'reglement_cnss',
  'reglement_its',
  'penalite_retard',
  'penalite_retard_encaissee',
  'reglement_fournisseur',
  'reglement_fournisseur_investissement',
  'depense_loyer_bureau',
  'depense_fournitures',
  'depense_entretien',
  'depense_transport',
  'depense_communication',
  'depense_marketing',
  'depense_taxes',
  'depense_autre',
  'depense_bien_proprietaire',
  'depense_charges_locatives',
  'ecart_charges_proprietaire',
  'immobilisation_informatique_acquise',
  'immobilisation_mobilier_acquise',
  'immobilisation_transport_acquise',
  'amortissement_informatique',
  'amortissement_mobilier',
  'amortissement_transport',
  'sortie_informatique',
  'sortie_mobilier',
  'sortie_transport',
  'cession_informatique',
  'cession_mobilier',
  'cession_transport',
];

// Catégorie de `fixed_assets.category` → type d'opération d'ACQUISITION.
const FIXED_ASSET_CATEGORY_TO_ACQUISITION_TYPE = {
  informatique: 'immobilisation_informatique_acquise',
  mobilier: 'immobilisation_mobilier_acquise',
  transport: 'immobilisation_transport_acquise',
};

// Catégorie de `fixed_assets.category` → type d'opération d'AMORTISSEMENT.
const FIXED_ASSET_CATEGORY_TO_DEPRECIATION_TYPE = {
  informatique: 'amortissement_informatique',
  mobilier: 'amortissement_mobilier',
  transport: 'amortissement_transport',
};

// Catégorie de `fixed_assets.category` → type d'opération de SORTIE du
// patrimoine (vente, rebut, perte — étape « audit comptable » du 30/09/2026).
// Variante AVEC prix de vente (option gl_asset_sale_proceeds).
const FIXED_ASSET_CATEGORY_TO_SALE_TYPE = {
  informatique: 'cession_informatique',
  mobilier: 'cession_mobilier',
  transport: 'cession_transport',
};

const FIXED_ASSET_CATEGORY_TO_DISPOSAL_TYPE = {
  informatique: 'sortie_informatique',
  mobilier: 'sortie_mobilier',
  transport: 'sortie_transport',
};

// Catégories de `expenses.category` (existant) → type d'opération comptable.
// `salaires` pointe vers la règle DÉDIÉE `salaire_paye` (pas une règle de
// dépense générique) — décision validée avec l'utilisateur.
const EXPENSE_CATEGORY_TO_OPERATION_TYPE = {
  loyer_bureau: 'depense_loyer_bureau',
  salaires: 'salaire_paye',
  fournitures: 'depense_fournitures',
  entretien: 'depense_entretien',
  transport: 'depense_transport',
  communication: 'depense_communication',
  marketing: 'depense_marketing',
  taxes: 'depense_taxes',
  // Avance récupérable sur un compteur géré (charges locatives, étape 2) — voir le compte 4674.
  charges_locatives: 'depense_charges_locatives',
  autre: 'depense_autre',
};

// Catégorie de `other_incomes.category` → type d'opération comptable (compte de produit 706 / 771 / 7588).
const INCOME_CATEGORY_TO_OPERATION_TYPE = {
  prestation: 'produit_service_encaisse',
  commission: 'produit_service_encaisse',
  interets: 'produit_financier_encaisse',
  remboursement: 'produit_divers_encaisse',
  subvention_don: 'produit_divers_encaisse',
  autre: 'produit_divers_encaisse',
};

// Types réellement appelés par une route métier existante (leases.js,
// charges.js, accounting.js via EXPENSE_CATEGORY_TO_OPERATION_TYPE,
// owners.js, renters.js pour la caution) — désactiver une de ces règles
// ferait échouer l'opération MÉTIER elle-même (paiement, dépense,
// versement, création de bail, pénalité, règlement fournisseur), pas
// seulement son écriture comptable, puisque `genererEcriture` s'exécute
// dans la même transaction SQL (exigence explicite du cahier des charges).
// Toutes les règles sont désormais réellement branchées — aucune exclusion.
const GL_CORE_HOOKED_OPERATION_TYPES = [...GL_OPERATION_TYPES];

module.exports = {
  GL_OPERATION_TYPES,
  EXPENSE_CATEGORY_TO_OPERATION_TYPE,
  INCOME_CATEGORY_TO_OPERATION_TYPE,
  FIXED_ASSET_CATEGORY_TO_ACQUISITION_TYPE,
  FIXED_ASSET_CATEGORY_TO_DEPRECIATION_TYPE,
  FIXED_ASSET_CATEGORY_TO_DISPOSAL_TYPE,
  FIXED_ASSET_CATEGORY_TO_SALE_TYPE,
  GL_CORE_HOOKED_OPERATION_TYPES,
};
