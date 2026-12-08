'use strict';

/**
 * Seed du plan comptable SYSCOHADA + journaux + règles comptables de départ,
 * POUR UNE ENTREPRISE (tenant) donnée. Idempotent (peut être rejoué sans
 * dupliquer) — utile aussi bien à l'activation initiale d'un tenant existant
 * qu'à la création d'un nouveau.
 *
 *   node src/db/seedGeneralLedger.js <tenantId>
 *
 * ⚠️ Plan comptable RÉDUIT au strict nécessaire pour un cabinet de gestion
 * immobilière en mandat (pas les ~400 comptes SYSCOHADA exhaustifs) — classe
 * 3 (stocks) volontairement absente (aucune pertinence pour ce métier).
 * PLUSIEURS choix ci-dessous sont des hypothèses de jugement comptable,
 * marquées `// À VALIDER` — voir aussi le document d'hypothèses livré à
 * part. `is_validated_by_accountant` démarre à 0 sur TOUTES les règles :
 * rien n'est présenté comme validé tant qu'un comptable ne l'a pas
 * explicitement fait depuis l'espace Comptabilité avancée.
 *
 * ⚠️ Exécuté uniquement sur des tenants jetables de test jusqu'ici — les
 * choix marqués `// À VALIDER` restent en attente d'un expert-comptable
 * avant tout seed sur KIko Store (production).
 */

const { pool, closePool } = require('../config/db');
const logger = require('../utils/logger');

// ────────────────────────────────────────────────────────────────────────
// 1. Plan comptable
// ────────────────────────────────────────────────────────────────────────
const ACCOUNTS = [
  // Classe 1 — Ressources durables
  { code: '101', label: 'Capital social', class: 1, type: 'passif' },
  { code: '121', label: "Résultat de l'exercice (bénéfice)", class: 1, type: 'passif' },
  { code: '129', label: "Résultat de l'exercice (perte)", class: 1, type: 'actif' },
  {
    code: '165',
    label: 'Dépôts et cautionnements reçus',
    class: 1,
    type: 'passif',
    control: true,
    note: 'Cautions locataires — compte de tiers (dette à restituer), jamais un produit.',
  },

  // Classe 2 — Immobilisations (matériel du cabinet lui-même — jamais les
  // biens gérés pour le compte des propriétaires, qui n'appartiennent pas au
  // cabinet). Réduit aux catégories plausibles pour une agence de gestion
  // locative (pas les ~40 comptes 2X exhaustifs) : informatique, mobilier,
  // véhicule. Chaque compte d'actif (24XX) est accompagné de son compte
  // d'amortissement miroir (284XX, classe 2 également — un compte
  // SOUSTRACTIF de l'actif, jamais une charge ni un passif).
  { code: '2442', label: 'Matériel informatique', class: 2, type: 'actif' },
  { code: '2444', label: 'Mobilier de bureau', class: 2, type: 'actif' },
  { code: '2451', label: 'Matériel de transport', class: 2, type: 'actif' },
  {
    code: '28442',
    label: 'Amortissements — Matériel informatique',
    class: 2,
    type: 'actif',
    note: 'Compte SOUSTRACTIF (vient en déduction de 2442 au bilan) — un solde créditeur, jamais une charge.',
  },
  {
    code: '28444',
    label: 'Amortissements — Mobilier de bureau',
    class: 2,
    type: 'actif',
    note: 'Compte SOUSTRACTIF (vient en déduction de 2444 au bilan) — un solde créditeur, jamais une charge.',
  },
  {
    code: '28451',
    label: 'Amortissements — Matériel de transport',
    class: 2,
    type: 'actif',
    note: 'Compte SOUSTRACTIF (vient en déduction de 2451 au bilan) — un solde créditeur, jamais une charge.',
  },

  // Classe 4 — Tiers
  { code: '401', label: 'Fournisseurs, dettes en compte', class: 4, type: 'passif', control: true },
  { code: '411', label: 'Clients (locataires)', class: 4, type: 'actif', control: true },
  { code: '421', label: 'Personnel, avances et acomptes', class: 4, type: 'actif', control: true },
  { code: '422', label: 'Personnel, rémunérations dues', class: 4, type: 'passif', control: true },
  { code: '431', label: 'Sécurité sociale (CNSS)', class: 4, type: 'passif' },
  {
    code: '447',
    label: 'État, impôts retenus à la source (ITS)',
    class: 4,
    type: 'passif',
    note: "ITS retenu sur les salaires (option « Paie » niveau complet), en attente de reversement au fisc — soldé par `reglement_its`.",
  },
  {
    code: '442',
    label: 'État, impôts et taxes recouvrables sur des tiers',
    class: 4,
    type: 'passif',
    note: "IRF (Impôt sur le Revenu Foncier) retenu à la source sur le loyer avant reversement au propriétaire, en attente de reversement au fisc — voir `reversement_proprietaire` et `reglement_irf`. Compte mouvementé uniquement si `tenants.gl_irf_enabled` est activé (désactivé par défaut). Un seul débiteur (l'État), jamais de sous-compte par tiers, contrairement à 401/411/4671.",
  },
  {
    code: '443',
    label: 'État, TVA facturée',
    class: 4,
    type: 'passif',
    note: "TVA collectée sur les commissions du cabinet (option « TVA sur mes commissions », `tenants.gl_vat_enabled`). Le taux de commission est considéré TTC : la TVA est extraite du montant, rien ne change pour le propriétaire ni pour la trésorerie. Soldée par `reglement_tva`. Compte mouvementé uniquement si l'option est activée.",
  },
  {
    code: '4671',
    systemKey: 'owner_control_account',
    label: 'Propriétaires mandants — comptes courants',
    class: 4,
    type: 'passif',
    control: true,
    note: 'Numéro renommable par le DG (Comptabilité avancée → Réglages) une fois l\'avis de son expert-comptable obtenu — SYSCOHADA ne prévoit pas de compte officiel dédié au mandat de gestion locative (certains cabinets utilisent 4671, d\'autres un compte 46 "Associés").',
  },
  {
    code: '4672',
    label: 'Propriétaires — charges locatives encaissées',
    class: 4,
    type: 'passif',
    note: "Charges SONEB/SBEE encaissées chez les locataires pour le compte du propriétaire, en attente d'être créditées à son solde (option « Charges sur un compte propriétaire »). Auxiliaire par propriétaire. Fonds de tiers : inclus dans le contrôle de séparation des fonds.",
  },
  {
    code: '4673',
    label: 'Propriétaires — cautions détenues pour le compte des locataires',
    class: 4,
    type: 'actif',
    note: "Créance sur le propriétaire : caution reçue d'un locataire (dette inscrite au 165) dont une partie a été remise au propriétaire. Elle se solde quand le propriétaire la rend, ou à la sortie du locataire. À VALIDER par l'expert-comptable.",
  },
  {
    code: '4674',
    label: 'Charges locatives avancées par le cabinet (à récupérer)',
    class: 4,
    type: 'actif',
    note:
      "Charges locatives, étape 2 : facture SBEE/SONEB ou recharge d'un compteur GÉRÉ, payée par le cabinet puis "
      + "récupérée chez les locataires d'après les relevés des décompteurs. Ni une charge du cabinet (ce n'est pas sa "
      + "consommation), ni une avance au propriétaire (4671, qui réduirait son reversement du montant total). "
      + "À VALIDER par l'expert-comptable, en même temps que la question de savoir si la récupération chez les "
      + "locataires doit venir solder ce compte — réglage de règle, pas de code.",
  },
  { code: '481', label: "Fournisseurs d'investissements", class: 4, type: 'passif', control: true },
  {
    code: '491',
    label: 'Dépréciations des comptes clients',
    class: 4,
    type: 'actif',
    note: "Audit comptabilité avancée, point 7 (16/10/2026) : absent jusqu'ici — un cabinet qui suit déjà les impayés locataires de près n'avait pourtant aucun compte pour provisionner une créance jugée douteuse en fin d'exercice. Compte SOUSTRACTIF (vient en déduction de 411 au bilan) — un solde créditeur, jamais une charge, même principe que 284XX pour les immobilisations. À VALIDER — provision GLOBALE en V1 (pas de sous-compte par locataire, contrairement à 411/165/4671) : le montant et le moment restent un jugement comptable, à poser via une écriture manuelle (Comptabilité avancée → Journal) — même logique que l'absence volontaire d'automatisation du report à nouveau (121/129).",
  },

  // Classe 5 — Trésorerie
  { code: '521', label: 'Banques locales', class: 5, type: 'actif' },
  { code: '571', label: 'Caisse siège social', class: 5, type: 'actif' },
  {
    code: '552',
    systemKey: 'mobile_money_account',
    label: 'Mobile Money',
    class: 5,
    type: 'actif',
    note: 'À VALIDER — compte divisionnaire créé par extension (SYSCOHADA ne distingue pas le mobile money, norme antérieure à sa généralisation). Générique pour l\'instant (MTN/Moov/Celtiis non distingués car `payment_method` dans les tables existantes ne capture pas l\'opérateur) — voir hypothèse dédiée.',
  },

  // Classe 6 — Charges
  { code: '604', label: 'Achats de fournitures', class: 6, type: 'charge' },
  { code: '622', label: 'Locations et charges locatives (bureau)', class: 6, type: 'charge' },
  { code: '624', label: 'Entretien, réparations', class: 6, type: 'charge' },
  // Numérotation SYSCOHADA corrigée (audit du 24/10/2026, migration 121) : transports = classe 61, télécoms = 628, publicité = 627.
  { code: '618', label: 'Autres frais de transport', class: 6, type: 'charge' },
  { code: '627', label: 'Publicité, publications, relations publiques', class: 6, type: 'charge' },
  { code: '628', label: 'Frais de télécommunications (téléphone, internet)', class: 6, type: 'charge' },
  { code: '641', label: 'Impôts et taxes directs', class: 6, type: 'charge' },
  { code: '658', label: 'Charges diverses de gestion courante', class: 6, type: 'charge' },
  { code: '664', label: 'Charges sociales (part patronale CNSS)', class: 6, type: 'charge' },
  {
    code: '661',
    label: 'Rémunérations directes versées au personnel',
    class: 6,
    type: 'charge',
    note: 'À VALIDER — paie "nette simple" en V1, sans ventilation retenues CNSS/ITS (421/422/431 créés mais non mouvementés automatiquement).',
  },
  { code: '671', label: 'Intérêts des emprunts', class: 6, type: 'charge' },
  { code: '681', label: 'Dotations aux amortissements', class: 6, type: 'charge' },
  {
    code: '6594',
    label: 'Charges provisionnées — dépréciation des créances',
    class: 6,
    type: 'charge',
    note: "Contrepartie de la provision pour créance douteuse (491, audit comptabilité avancée, point 7). Même principe que 681 : une saisie manuelle, jamais une règle automatique.",
  },
  {
    code: '651',
    label: 'Pertes sur créances irrécouvrables',
    class: 6,
    type: 'charge',
    note: "Distinct de 6594 (provision — la créance reste douteuse mais pas encore abandonnée) : ici la créance est définitivement perdue (locataire introuvable, insolvable). Si une provision avait déjà été posée pour ce locataire, sa reprise (7594) l'annule EN MÊME TEMPS que ce constat de perte — deux écritures manuelles distinctes, jamais automatisées (même principe que 491/6594/7594).",
  },
  {
    code: '654',
    label: "Valeurs comptables des cessions d'immobilisations",
    class: 6,
    type: 'charge',
    note:
      "Sortie d'immobilisation (vente, rebut, perte — étape « audit comptable » du 30/09/2026) : valeur nette comptable résiduelle (coût − amortissements déjà pratiqués) passée en charge lors de la sortie du bien. Pas de suivi d'un éventuel prix de cession dans ce module (V1) — toujours traité comme une sortie sans contrepartie financière.",
  },

  // Classe 7 — Produits
  {
    code: '706',
    label: 'Services vendus (honoraires de gérance)',
    class: 7,
    type: 'produit',
    note: 'Compte-clé : commission du cabinet sur les loyers encaissés pour le compte des propriétaires.',
  },
  {
    code: '707',
    systemKey: 'late_fee_income_account',
    label: 'Produits accessoires (pénalités de retard)',
    class: 7,
    type: 'produit',
    note: 'Numéro renommable par le DG (Comptabilité avancée → Réglages) une fois l\'avis de son expert-comptable obtenu — 758 "Produits divers" est une alternative courante.',
  },
  { code: '771', label: 'Intérêts et produits financiers', class: 7, type: 'produit' },
  { code: '754', label: "Produits des cessions courantes d'immobilisations", class: 7, type: 'produit' },
  { code: '7588', label: 'Autres produits divers de gestion courante', class: 7, type: 'produit' },
  {
    code: '7594',
    label: 'Reprises de charges provisionnées — dépréciation des créances',
    class: 7,
    type: 'produit',
    note: "Reprise d'une provision 491 devenue sans objet (créance finalement recouvrée ou définitivement irrécouvrable, voir 651). Saisie manuelle, comme sa contrepartie (6594).",
  },
];

// ────────────────────────────────────────────────────────────────────────
// 2. Journaux
// ────────────────────────────────────────────────────────────────────────
const JOURNALS = [
  { code: 'CA', label: 'Journal de caisse' },
  { code: 'BQ', label: 'Journal de banque' },
  { code: 'MM', label: 'Journal mobile money' },
  { code: 'OD', label: 'Journal des opérations diverses' },
  { code: 'AN', label: 'Journal des à-nouveaux' },
];

// Résout le journal ET le compte de trésorerie à partir du `payment_method`
// déjà utilisé partout dans les tables EXISTANTES (rent_payments, expenses,
// owner_payouts, utility_payments) — jamais un nouveau champ à saisir.
const TREASURY_BY_PAYMENT_METHOD = {
  especes: { journal: 'CA', account: '571' },
  virement: { journal: 'BQ', account: '521' },
  cheque: { journal: 'BQ', account: '521' },
  mobile_money: { journal: 'MM', account: '552' },
};

// ────────────────────────────────────────────────────────────────────────
// 3. Règles comptables de départ (10 à 15 opérations types)
// ────────────────────────────────────────────────────────────────────────
// `journal` ci-dessous est le journal PAR DÉFAUT de la règle (OD pour la
// plupart, car le vrai journal de trésorerie est déterminé dynamiquement
// via TREASURY_BY_PAYMENT_METHOD au moment de l'exécution — voir
// account_role: 'tresorerie_mode_paiement' dans les lignes).
const RULES = [
  {
    operation_type: 'loyer_encaisse',
    label: 'Encaisser un loyer',
    journal: 'OD',
    narration_template: 'Loyer {mois} — {locataire}',
    note:
      "HYPOTHÈSE MAJEURE À VALIDER : comptabilité de TRÉSORERIE (constatation au moment de l'encaissement effectif, pas à l'échéance) — cohérent avec le fonctionnement actuel de rent_payments (aucune notion de créance loyer avant paiement). Le MOMENT où la commission du cabinet est comptabilisée en produit (dès cet encaissement, ou seulement au reversement au propriétaire) est configurable par entreprise (tenants.gl_commission_timing, Comptabilité avancée → Règles comptables) — défaut 'encaissement', comportement historique inchangé. Voir aussi la règle `reversement_proprietaire`, symétrique.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'pourcentage_variable', param: 'taux_commission_encaissement' },
      { side: 'credit', role: 'tiers_proprietaire', formula: 'montant_moins_pourcentage', param: 'taux_commission_encaissement' },
    ],
  },
  {
    operation_type: 'dette_initiale_encaissee',
    label: "Encaisser une dette locataire antérieure",
    journal: 'OD',
    narration_template: 'Dette initiale — {locataire}',
    note:
      "Règlement (total ou partiel) d'une dette locataire déjà due à la création du bail (onboarding d'une entreprise avec des locataires déjà en place — voir leases.opening_debt_amount). DÉCISION EXPLICITE DE L'UTILISATEUR : traitée exactement comme un encaissement de loyer normal, mêmes lignes que `loyer_encaisse` (même répartition commission/propriétaire, mêmes réglages gl_commission_timing) — une règle distincte seulement pour garder une narration/un journal d'audit séparés, jamais mélangés aux vrais loyers du mois.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'pourcentage_variable', param: 'taux_commission_encaissement' },
      { side: 'credit', role: 'tiers_proprietaire', formula: 'montant_moins_pourcentage', param: 'taux_commission_encaissement' },
    ],
  },
  {
    operation_type: 'prorata_entree_encaisse',
    label: "Encaisser un prorata d'entrée",
    journal: 'OD',
    narration_template: "Prorata d'entrée — {locataire}",
    note:
      "Jours occupés avant la première échéance normale d'un bail qui démarre en cours de mois (étape 42, demande explicite de l'utilisateur, diviseur forfaitaire 30 jours — voir `services/rentTracking.js` computeEntryProrata). DÉCISION EXPLICITE DE L'UTILISATEUR : le montant appartient au propriétaire, mêmes lignes que `loyer_encaisse`/`dette_initiale_encaissee` (même répartition commission/propriétaire) — une règle distincte seulement pour garder une narration/un journal d'audit séparés d'un vrai loyer mensuel.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'pourcentage_variable', param: 'taux_commission_encaissement' },
      { side: 'credit', role: 'tiers_proprietaire', formula: 'montant_moins_pourcentage', param: 'taux_commission_encaissement' },
    ],
  },
  {
    operation_type: 'frais_agence_encaisse',
    label: "Encaisser des frais d'agence à l'entrée",
    journal: 'OD',
    narration_template: "Frais d'agence à l'entrée — {locataire}",
    note:
      "Frais pris DIRECTEMENT au locataire à la signature du bail (décision explicite de l'utilisateur) — 100 % produit du CABINET, jamais reversé et jamais compté dans la recette du propriétaire : contrairement à `loyer_encaisse`/`dette_initiale_encaissee`, aucune ligne `tiers_proprietaire` ici, tout part en 706 dès l'encaissement. Compte 706 réutilisé (déjà 'Services vendus — honoraires de gérance') plutôt qu'un nouveau compte dédié — à revoir avec l'expert-comptable si une distinction séparée s'avère utile au reporting.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'produit_service_encaisse',
    label: 'Autre entrée — prestation / commission (706)',
    journal: 'OD',
    narration_template: 'Autre entrée — {libelle}',
    note: "Entrée d'argent enregistrée par le cabinet (Comptabilité → Autres entrées) : honoraires, prestations ou commissions hors gérance. 100 % produit du cabinet, jamais reversé.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'produit_financier_encaisse',
    label: 'Autre entrée — intérêts (771)',
    journal: 'OD',
    narration_template: 'Autre entrée — {libelle}',
    note: "Intérêts / produits financiers encaissés (Comptabilité → Autres entrées).",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '771', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'produit_divers_encaisse',
    label: 'Autre entrée — produit divers (7588)',
    journal: 'OD',
    narration_template: 'Autre entrée — {libelle}',
    note: "Remboursements, subventions, dons et autres produits (Comptabilité → Autres entrées). À valider par l'expert-comptable selon la nature réelle de l'entrée.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '7588', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'vente_bien_commission_encaissee',
    label: 'Encaisser la commission sur une vente de bien',
    journal: 'OD',
    narration_template: 'Commission sur vente — {bien}',
    note:
      "Commission du cabinet sur la vente d'un bien à vendre (catalogue « Biens à vendre », demande "
      + "utilisateur 2026-10-18) — même principe que `frais_agence_encaisse` ci-dessus : 100 % produit "
      + "du CABINET, jamais reversé au propriétaire éventuellement lié à ce bien, donc aucune ligne "
      + "`tiers_proprietaire`. Montant = prix FINAL de vente × pourcentage perçu (calculé côté serveur, "
      + "jamais transmis par le client — voir routes/saleProperties.js). Compte 706 réutilisé (même "
      + "réserve qu'au-dessus : à revoir avec l'expert-comptable si une distinction séparée s'avère "
      + "utile au reporting).",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'charge_locative_encaissee',
    label: 'Encaisser une charge SONEB/SBEE',
    journal: 'OD',
    narration_template: 'Charge {fluide} {periode} — {locataire}',
    note:
      "À VALIDER : même logique de trésorerie que le loyer (une seule écriture à l'encaissement effectif, pas de créance constatée à la facturation). Le % répercuté au 411 (comportement historique : 100 %, rien gardé) est configurable par entreprise (tenants.gl_utility_passthrough_percent, Comptabilité avancée → Règles comptables) — le reste part en 706 comme frais de gestion du cabinet.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', role: 'tiers_locataire', formula: 'pourcentage_variable', param: 'taux_repercussion_charge' },
      { side: 'credit', account: '706', formula: 'montant_moins_pourcentage', param: 'taux_repercussion_charge' },
    ],
  },
  {
    operation_type: 'charge_locative_reglee_par_caution',
    label: 'Régler une charge SONEB/SBEE via la caution retenue',
    journal: 'OD',
    narration_template: 'Charge {fluide} {periode} réglée par la caution — {locataire}',
    note:
      "Variante de `charge_locative_encaissee` pour la part d'une caution SBEE/SONEB retenue à la sortie du locataire (`services/leaseDeposits.js settleUnpaidUtilityCharges`) : AUCUN nouvel encaissement de trésorerie (l'argent a déjà été reçu à la signature du bail, voir `caution_supplementaire_recue`) — seul le compte 165 (dette envers le locataire) est soldé à due concurrence ; la répercussion propriétaire/frais de gestion reste identique à `charge_locative_encaissee`.",
    lines: [
      { side: 'debit', account: '165', role: 'tiers_locataire_caution', formula: 'montant_total' },
      { side: 'credit', role: 'tiers_locataire', formula: 'pourcentage_variable', param: 'taux_repercussion_charge' },
      { side: 'credit', account: '706', formula: 'montant_moins_pourcentage', param: 'taux_repercussion_charge' },
    ],
  },
  {
    operation_type: 'caution_recue',
    label: 'Encaisser une caution (dépôt de garantie)',
    journal: 'OD',
    narration_template: 'Caution reçue — {locataire}',
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      // `account` fixe (165) ET `role` en même temps : le compte est connu à
      // l'avance, mais un TIERS (sous-compte par locataire) doit tout de
      // même être attaché — voir glAccountResolver.resolveLineAccount et le
      // cas TIERS_LOCATAIRE_CAUTION, distinct de TIERS_LOCATAIRE (qui, lui,
      // pointerait vers le compte 411 habituel, pas 165).
      { side: 'credit', account: '165', role: 'tiers_locataire_caution', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'caution_restituee',
    label: 'Restituer une caution',
    journal: 'OD',
    narration_template: 'Caution restituée — {locataire}',
    note:
      'Version SIMPLE (restitution intégrale, AUCUNE retenue) — postée automatiquement à la finalisation du PV de sortie, comportement historique inchangé. Voir `caution_restituee_avec_retenue` pour le cas avec dégâts, posté lui au moment du paiement réel (bouton « Payer le locataire »), pas à la finalisation.',
    lines: [
      { side: 'debit', account: '165', role: 'tiers_locataire_caution', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'caution_restituee_avec_retenue',
    label: 'Restituer une caution avec retenue (dégâts à la sortie)',
    journal: 'OD',
    narration_template: 'Caution restituée avec retenue — {locataire}',
    note:
      "DÉCISION EXPLICITE DE L'UTILISATEUR (2026-11-03) : la retenue (dégâts constatés à l'état des lieux de sortie) n'est PAS un produit du cabinet — elle reste au PROPRIÉTAIRE du bien (compensation pour la remise en état), créditée sur son compte courant (4671), EXACTEMENT comme `charge_ajoutee_solde_proprietaire` (même rôle `tiers_proprietaire`), jamais notifiée au propriétaire (action strictement interne, demande explicite) — voir `frais_reparation_preleve_proprietaire` pour le prélèvement ultérieur des frais de gestion du cabinet sur ce même solde. `montant_total` = plein montant de la caution ABSORBÉ par cette restitution (= net restitué au locataire + retenue, jamais plus que le dépôt initial — un éventuel dépassement est réglé séparément par `complement_sortie_encaisse_proprietaire`). Posté au moment du PAIEMENT RÉEL (bouton « Payer le locataire »), jamais à la seule finalisation du PV — voir services/moveOutReport.js `recordTenantPayout`.",
    lines: [
      { side: 'debit', account: '165', role: 'tiers_locataire_caution', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_moins_pourcentage', param: 'retenue_sortie' },
      { side: 'credit', role: 'tiers_proprietaire', formula: 'pourcentage_variable', param: 'retenue_sortie' },
    ],
  },
  {
    operation_type: 'complement_sortie_encaisse_proprietaire',
    label: 'Encaisser le complément dû par un locataire sortant',
    journal: 'OD',
    narration_template: 'Complément de sortie encaissé — {locataire}',
    note:
      "Quand les dégâts dépassent la caution, le locataire règle lui-même la différence (bouton « Encaisser le complément »). Même traitement que la retenue (`caution_restituee_avec_retenue`) : cette somme sert à la remise en état, donc créditée au propriétaire (4671), jamais au cabinet — voir `frais_reparation_preleve_proprietaire` pour les frais de gestion prélevés ensuite.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', role: 'tiers_proprietaire', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'frais_reparation_preleve_proprietaire',
    label: 'Prélever des frais de gestion de réparation (solde propriétaire)',
    journal: 'OD',
    narration_template: 'Frais de gestion réparation — {locataire}',
    note:
      "Le cabinet peut prélever, sur le solde qu'il vient de créditer au propriétaire pour une réparation (`caution_restituee_avec_retenue`/`complement_sortie_encaisse_proprietaire`), des frais de service pour avoir géré cette réparation — montant saisi librement par le DG à chaque fois (pas un taux fixe), devient un vrai produit du cabinet. Compte 706 réutilisé (même réserve que `frais_agence_encaisse` : à revoir avec l'expert-comptable si une distinction séparée s'avère utile au reporting).",
    lines: [
      { side: 'debit', role: 'tiers_proprietaire', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'caution_supplementaire_recue',
    label: 'Encaisser une caution supplémentaire (SBEE/SONEB/peinture)',
    journal: 'OD',
    narration_template: '{type} reçue — {locataire}',
    note:
      "Cautions optionnelles distinctes de la caution de loyer (`caution_recue` ci-dessus, jamais touchée) — SBEE/SONEB (garantie contre les impayés de charges) ou peinture (étape 43, demande explicite de l'utilisateur). DÉCISION EXPLICITE : MÊME compte que la caution de loyer (165) — le type se lit dans le libellé de l'écriture (`{type}`), pas dans un sous-compte séparé.",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '165', role: 'tiers_locataire_caution', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'caution_supplementaire_restituee',
    label: 'Restituer une caution supplémentaire (SBEE/SONEB/peinture)',
    journal: 'OD',
    narration_template: '{type} restituée — {locataire}',
    note: 'Symétrique de `caution_supplementaire_recue` — la part retenue (impayés de charges réglés, ou retenue peinture) ne génère PAS cette écriture, seule la part réellement rendue au locataire.',
    lines: [
      { side: 'debit', account: '165', role: 'tiers_locataire_caution', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'charge_ajoutee_solde_proprietaire',
    label: 'Ajouter les charges encaissées au solde du propriétaire',
    journal: 'OD',
    narration_template: 'Charges SONEB/SBEE ajoutées au solde — {proprietaire}',
    note:
      "Transfert interne, sans mouvement de trésorerie : les charges encaissées auprès des locataires (créditées au 411 par `charge_locative_encaissee`) deviennent une dette envers le propriétaire (4671), versée ensuite avec son solde par `reversement_proprietaire`. Le 411 est débité globalement (non ventilé par locataire). À VALIDER par l'expert-comptable.",
    lines: [
      { side: 'debit', account: '411', formula: 'montant_total' },
      { side: 'credit', role: 'tiers_proprietaire', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'caution_reversee_proprietaire',
    label: 'Reverser une caution au propriétaire',
    journal: 'OD',
    narration_template: '{type} reversée au propriétaire — {proprietaire}',
    note:
      "Le cabinet remet au propriétaire une partie d'une caution reçue d'un locataire. La dette envers le locataire (165) reste inchangée : elle est compensée par une créance sur le propriétaire (4673) jusqu'à sa récupération. Aucun effet sur le compte courant du propriétaire (4671), ni commission, ni IRF. À VALIDER par l'expert-comptable.",
    lines: [
      { side: 'debit', account: '4673', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'caution_recuperee_proprietaire',
    label: 'Récupérer une caution auprès du propriétaire',
    journal: 'OD',
    narration_template: '{type} rendue par le propriétaire — {proprietaire}',
    note: 'Symétrique de `caution_reversee_proprietaire` : le propriétaire rend tout ou partie de la caution reçue.',
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', account: '4673', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'reversement_proprietaire',
    label: 'Reverser à un propriétaire',
    journal: 'OD',
    narration_template: 'Reversement — {proprietaire}',
    note:
      "Symétrique de `loyer_encaisse` : si tenants.gl_commission_timing = 'reversement', la commission (706) est prélevée ICI plutôt qu'à l'encaissement. La retenue IRF (442, hypothèse #10 — À VALIDER) est TOUJOURS prélevée ici si `tenants.gl_irf_enabled` (jamais à l'encaissement : c'est le versement effectif au propriétaire qui déclenche la retenue à la source, pas la simple collecte du loyer par le cabinet). Avec les réglages par défaut (commission à l'encaissement, IRF désactivé), les lignes 706/442 valent 0 et sont omises : comportement historique inchangé (montant intégral versé).",
    lines: [
      { side: 'debit', role: 'tiers_proprietaire', formula: 'montant_total' },
      { side: 'credit', account: '706', formula: 'pourcentage_variable', param: 'taux_commission_reversement' },
      { side: 'credit', account: '442', formula: 'pourcentage_variable', param: 'taux_irf' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_moins_pourcentage', param: 'retenues_reversement' },
    ],
  },
  {
    operation_type: 'reglement_irf',
    label: "Reverser l'IRF retenu au fisc",
    journal: 'OD',
    narration_template: 'Règlement IRF — {periode}',
    note:
      "Solde tout ou partie du compte 442 (IRF retenu, en attente de reversement au fisc) — jamais une nouvelle charge, juste l'extinction d'une dette déjà constatée à chaque reversement propriétaire. À VALIDER : périodicité réelle de versement au fisc (mensuelle ? trimestrielle ?) laissée au choix du cabinet — cette écriture peut être saisie à tout rythme.",
    lines: [
      { side: 'debit', account: '442', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'salaire_paye_detaille',
    label: 'Payer un salaire (avec CNSS / ITS)',
    journal: 'OD',
    narration_template: 'Salaire {mois} — {employe}',
    note:
      "Paie détaillée (option « Paie » niveaux CNSS / complet) : charge de salaire (661), part patronale CNSS (664), dettes envers la CNSS (431) et le fisc (447), net versé en trésorerie. Taux et barème saisis par l'entreprise — À VALIDER par le comptable.",
    lines: [
      { side: 'debit', account: '661', formula: 'pourcentage_variable', param: 'paie_charge_salaire' },
      { side: 'debit', account: '664', formula: 'pourcentage_variable', param: 'paie_cnss_patronale' },
      { side: 'credit', account: '431', formula: 'pourcentage_variable', param: 'paie_cnss_totale' },
      { side: 'credit', account: '447', formula: 'pourcentage_variable', param: 'paie_its' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'reglement_cnss',
    label: 'Reverser les cotisations à la CNSS',
    journal: 'OD',
    narration_template: 'Règlement CNSS — {periode}',
    note: 'Solde tout ou partie du compte 431 (cotisations salariales et patronales dues à la CNSS).',
    lines: [
      { side: 'debit', account: '431', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'reglement_its',
    label: "Reverser l'ITS retenu au fisc",
    journal: 'OD',
    narration_template: 'Règlement ITS — {periode}',
    note: 'Solde tout ou partie du compte 447 (ITS retenu sur les salaires).',
    lines: [
      { side: 'debit', account: '447', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'reglement_tva',
    label: 'Reverser la TVA collectée au fisc',
    journal: 'OD',
    narration_template: 'Règlement TVA — {periode}',
    note:
      "Solde tout ou partie du compte 443 (TVA collectée sur les commissions) — extinction d'une dette déjà constatée à chaque encaissement de commission, jamais une nouvelle charge. Périodicité (mensuelle) à confirmer avec votre comptable.",
    lines: [
      { side: 'debit', account: '443', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'salaire_paye',
    label: 'Payer un salaire',
    journal: 'OD',
    narration_template: 'Salaire {mois} — {employe}',
    note: 'À VALIDER — paie nette simple (pas de ventilation retenues CNSS/ITS en V1).',
    lines: [
      { side: 'debit', account: '661', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'penalite_retard',
    label: 'Appliquer une pénalité de retard',
    journal: 'OD',
    narration_template: 'Pénalité de retard — {locataire}',
    note: 'Optionnelle/paramétrable comme demandé — désactivable via is_active sans supprimer la règle.',
    lines: [
      { side: 'debit', role: 'tiers_locataire', formula: 'montant_total' },
      { side: 'credit', account: '707', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'penalite_retard_encaissee',
    label: "Encaisser le règlement d'une pénalité de retard",
    journal: 'OD',
    narration_template: 'Pénalité de retard réglée — {locataire}',
    note:
      "Étape 44bis, demande directe de l'utilisateur (« revenons sur les pénalités ») — jusqu'ici (`penalite_retard` ci-dessus) la créance restait indéfiniment en compte 411, sans aucun suivi de règlement. Symétrique : SOLDE la créance (411) déjà comptabilisée à l'application, ne recrée JAMAIS le produit 707 (déjà reconnu). Voir `late_fee_payments` (migration 069).",
    lines: [
      { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
      { side: 'credit', role: 'tiers_locataire', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'reglement_fournisseur',
    label: 'Régler un fournisseur',
    journal: 'OD',
    narration_template: 'Règlement fournisseur — {fournisseur}',
    note:
      "Solde une dette fournisseur déjà engagée (une dépense enregistrée \"à crédit\", voir tresorerie_ou_fournisseur ci-dessous) — jamais une nouvelle charge, seulement un mouvement de trésorerie.",
    lines: [
      { side: 'debit', role: 'tiers_fournisseur', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  {
    operation_type: 'reglement_fournisseur_investissement',
    label: 'Régler un fournisseur d\'investissement',
    journal: 'OD',
    narration_template: 'Règlement fournisseur (investissement) — {fournisseur}',
    note: 'Variante de reglement_fournisseur pour une immobilisation achetée "à crédit" (compte 481, pas 401).',
    lines: [
      { side: 'debit', role: 'tiers_fournisseur_investissement', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_mode_paiement', formula: 'montant_total' },
    ],
  },
  // Immobilisations du cabinet (matériel propre, jamais les biens gérés
  // pour compte de tiers) — une paire acquisition/amortissement par
  // catégorie, même principe que les dépenses par catégorie ci-dessous.
  // L'acquisition réutilise la même dynamique "trésorerie ou fournisseur"
  // que les dépenses à crédit, mais vers 481 (fournisseurs d'investissements)
  // plutôt que 401 — SYSCOHADA distingue les deux, jamais le même sous-compte.
  ...[
    { category: 'informatique', label: 'Matériel informatique', assetAccount: '2442', depreciationAccount: '28442' },
    { category: 'mobilier', label: 'Mobilier de bureau', assetAccount: '2444', depreciationAccount: '28444' },
    { category: 'transport', label: 'Matériel de transport', assetAccount: '2451', depreciationAccount: '28451' },
  ].flatMap((c) => [
    {
      operation_type: `immobilisation_${c.category}_acquise`,
      label: `Acquérir — ${c.label}`,
      journal: 'OD',
      narration_template: `Acquisition — ${c.label} — {libelle}`,
      lines: [
        { side: 'debit', account: c.assetAccount, formula: 'montant_total' },
        { side: 'credit', role: 'tresorerie_ou_fournisseur_investissement', formula: 'montant_total' },
      ],
    },
    {
      operation_type: `amortissement_${c.category}`,
      label: `Amortir — ${c.label}`,
      journal: 'OD',
      narration_template: `Dotation aux amortissements — ${c.label} — {libelle}`,
      note:
        "Amortissement LINÉAIRE simple (coût / durée de vie / 12). Le prorata temporis du mois d'acquisition est configurable par entreprise (désactivé par défaut, mois plein — voir tenants.gl_depreciation_prorata_temporis et glDepreciationService.js). Toujours une saisie MANUELLE (un clic par mois par immobilisation, jamais automatique) : le rythme réel de comptabilisation des amortissements est un choix du cabinet/de son comptable.",
      lines: [
        { side: 'debit', account: '681', formula: 'montant_total' },
        { side: 'credit', account: c.depreciationAccount, formula: 'montant_total' },
      ],
    },
    {
      operation_type: `sortie_${c.category}`,
      label: `Sortir du patrimoine — ${c.label}`,
      journal: 'OD',
      narration_template: `Sortie d'immobilisation — ${c.label} — {libelle}`,
      note:
        "Sortie du bien (vente, rebut, perte — étape « audit comptable » du 30/09/2026, jusqu'ici IMPOSSIBLE : aucune route ne permettait jamais de sortir une immobilisation du patrimoine, qui restait donc active indéfiniment). `montant_total` porte le coût d'ACQUISITION brut : le compte 2xxx repasse à zéro pour ce bien (crédité en totalité), l'amortissement déjà pratiqué solde le 28xxx correspondant, la valeur nette comptable résiduelle part en charge (654). Pas de suivi d'un éventuel prix de cession en V1 (aucune colonne dédiée) — toujours traité comme une sortie sans contrepartie financière.",
      lines: [
        { side: 'debit', account: c.depreciationAccount, formula: 'pourcentage_variable', param: 'amortissement_cumule' },
        { side: 'debit', account: '654', formula: 'montant_moins_pourcentage', param: 'amortissement_cumule' },
        { side: 'credit', account: c.assetAccount, formula: 'montant_total' },
      ],
    },
    {
      operation_type: `cession_${c.category}`,
      label: `Vendre une immobilisation — ${c.label}`,
      journal: 'OD',
      narration_template: `Cession d'immobilisation — ${c.label} — {libelle}`,
      note:
        "Cession AVEC prix de vente (option « Vente d'immobilisations avec prix » des réglages comptables). Même traitement que la sortie (28xxx amortissement cumulé, 654 valeur nette comptable, 2xxx coût d'acquisition) PLUS l'encaissement du prix en trésorerie et son produit en 754. Plus-value ou moins-value = 754 − 654, visible au compte de résultat. À VALIDER par le comptable.",
      lines: [
        { side: 'debit', account: c.depreciationAccount, formula: 'pourcentage_variable', param: 'amortissement_cumule' },
        { side: 'debit', account: '654', formula: 'montant_moins_pourcentage', param: 'amortissement_cumule' },
        { side: 'debit', role: 'tresorerie_mode_paiement', formula: 'pourcentage_variable', param: 'prix_cession' },
        { side: 'credit', account: c.assetAccount, formula: 'montant_total' },
        { side: 'credit', account: '754', formula: 'pourcentage_variable', param: 'prix_cession' },
      ],
    },
  ]),
  // Dépenses de fonctionnement — une règle par catégorie EXISTANTE
  // (expenses.category), pour que chaque catégorie ait sa propre
  // correspondance modifiable indépendamment (jamais de compte en dur).
  {
    // Dépense (réparation, entretien…) imputée à un BIEN : c'est une AVANCE faite pour le compte du
    // propriétaire, pas une charge du cabinet (alignement du 21/10/2026 sur la comptabilité simple, où la
    // dépense réduit la recette nette du Bien : recette − dépense, puis commission sur le net). Miroir exact
    // de `loyer_encaisse` : le compte du propriétaire (4671) est débité de la dépense moins la part de
    // commission que le cabinet ne perçoit plus (706 débité), la trésorerie ou le fournisseur est crédité du
    // total. En mode `gl_commission_timing = 'reversement'`, 4671 est débité du total et la commission est
    // ajustée au reversement. À VALIDER par un expert-comptable (compte d'avances aux mandants).
    operation_type: 'depense_bien_proprietaire',
    label: 'Dépense sur un Bien (avance pour le propriétaire)',
    journal: 'OD',
    narration_template: 'Dépense Bien — {libelle}',
    note:
      "Alignement comptabilité simple / avancée : la dépense d'un Bien réduit la recette du propriétaire (compte 4671), jamais le résultat du cabinet, sauf la part de commission correspondante. Dépense encore impayée : 4671 est débité à l'engagement et le fournisseur crédité, alors que la comptabilité simple ne la compte qu'à son paiement réel (écart temporaire, résorbé au règlement).",
    lines: [
      { side: 'debit', account: '706', formula: 'pourcentage_variable', param: 'taux_commission_encaissement' },
      { side: 'debit', role: 'tiers_proprietaire', formula: 'montant_moins_pourcentage', param: 'taux_commission_encaissement' },
      { side: 'credit', role: 'tresorerie_ou_fournisseur', formula: 'montant_total' },
    ],
  },
  {
    // Charges locatives, étape 2 : le cabinet AVANCE la facture de la régie (ou la recharge) sur un compteur
    // géré, puis la récupère chez les locataires. Volontairement une règle à part des catégories de dépense
    // ci-dessous (qui débitent une charge 6X) ET de `depense_bien_proprietaire` (qui débite le propriétaire) :
    // c'est une créance récupérable, pas une charge. Voir le compte 4674 et la migration 156.
    operation_type: 'depense_charges_locatives',
    label: "Facture régie / recharge d'un compteur géré (avance à récupérer)",
    journal: 'OD',
    narration_template: 'Charges locatives — {libelle}',
    note:
      "À VALIDER : la récupération chez les locataires passe par `charge_locative_encaissee` (inchangée), qui "
      + "crédite le compte locataire. Un expert-comptable peut préférer qu'elle solde le 4674 — réglable depuis "
      + 'Comptabilité avancée → Règles comptables.',
    lines: [
      { side: 'debit', account: '4674', formula: 'montant_total' },
      { side: 'credit', role: 'tresorerie_ou_fournisseur', formula: 'montant_total' },
    ],
  },
  {
    // Charges locatives, étape 3 : la clôture du mois dit qui supporte l'écart. Quand c'est le
    // PROPRIÉTAIRE, sa part quitte l'avance (4674) pour son compte (4671) — son reversement baisse
    // d'exactement ce montant. Quand ce sont les locataires, leurs parts passent par leurs factures
    // (`utility_charges.loss_share_amount`) et rien n'est posté ici. Voir la migration 157.
    operation_type: 'ecart_charges_proprietaire',
    label: 'Écart de charges laissé au propriétaire',
    journal: 'OD',
    narration_template: 'Écart charges — {libelle}',
    note:
      "À VALIDER : contrairement à `depense_bien_proprietaire`, aucune commission n'est prélevée sur cet "
      + "écart — ce n'est pas une prestation du cabinet, seulement une perte de fluide (ligne, parties "
      + 'communes, unité vide) que le propriétaire assume.',
    lines: [
      { side: 'debit', role: 'tiers_proprietaire', formula: 'montant_total' },
      { side: 'credit', account: '4674', formula: 'montant_total' },
    ],
  },
  { operation_type: 'depense_loyer_bureau', label: 'Dépense — Loyer du bureau', account: '622' },
  { operation_type: 'depense_fournitures', label: 'Dépense — Fournitures', account: '604' },
  { operation_type: 'depense_entretien', label: 'Dépense — Entretien', account: '624' },
  { operation_type: 'depense_transport', label: 'Dépense — Transport', account: '618' },
  { operation_type: 'depense_communication', label: 'Dépense — Communication', account: '628' },
  { operation_type: 'depense_marketing', label: 'Dépense — Marketing', account: '627' },
  { operation_type: 'depense_taxes', label: 'Dépense — Taxes', account: '641' },
  { operation_type: 'depense_autre', label: 'Dépense — Autre', account: '658' },
].map((r) =>
  r.lines
    ? r
    : {
        // Génère les 2 lignes standard (débit charge / crédit trésorerie OU
        // fournisseur — voir TRESORERIE_OU_FOURNISSEUR, glAccountRoles.js)
        // pour chaque règle de dépense par catégorie ci-dessus. Une SEULE
        // règle couvre "réglée immédiatement" ET "à crédit" : le rôle
        // dynamique choisit selon que `context.paymentMethod` est fourni.
        ...r,
        journal: 'OD',
        narration_template: `${r.label} — {libelle}`,
        lines: [
          { side: 'debit', account: r.account, formula: 'montant_total' },
          { side: 'credit', role: 'tresorerie_ou_fournisseur', formula: 'montant_total' },
        ],
      },
);

// ────────────────────────────────────────────────────────────────────────
// Exécution
// ────────────────────────────────────────────────────────────────────────
async function seed(tenantId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // 1. Comptes — idempotent (INSERT ... ON DUPLICATE KEY UPDATE sur le libellé
    // uniquement, ne touche jamais is_system/is_active d'un compte déjà là).
    const accountIdByCode = new Map();
    for (const a of ACCOUNTS) {
      // `system_key` (ex. 'owner_control_account') identifie de façon STABLE
      // un compte dont le NUMÉRO fait débat entre cabinets comptables —
      // jamais réattribué même si le DG renomme `code` ensuite (voir
      // migration 050 et routes/gl/glAccounts.js `PATCH /renameable/:key`).
      const [result] = await conn.query(
        `INSERT INTO gl_accounts (tenant_id, code, system_key, label, class, account_type, is_control_account, is_system)
         VALUES (:tenantId, :code, :systemKey, :label, :class, :type, :control, 1)
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        {
          tenantId,
          code: a.code,
          systemKey: a.systemKey ?? null,
          label: a.label,
          class: a.class,
          type: a.type,
          control: a.control ? 1 : 0,
        },
      );
      accountIdByCode.set(a.code, result.insertId);
    }

    // 2. Journaux
    const journalIdByCode = new Map();
    for (const j of JOURNALS) {
      const [result] = await conn.query(
        `INSERT INTO gl_journals (tenant_id, code, label, is_system)
         VALUES (:tenantId, :code, :label, 1)
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        { tenantId, code: j.code, label: j.label },
      );
      journalIdByCode.set(j.code, result.insertId);
    }

    // 3. Règles + lignes — on repart de zéro pour les lignes à chaque seed
    // (les règles du seed ne sont jamais modifiées manuellement tant que
    // is_validated_by_accountant = 0 ; une fois validées, ce script ne doit
    // plus être rejoué sur ce tenant sans précaution — à documenter).
    for (const r of RULES) {
      const [ruleResult] = await conn.query(
        `INSERT INTO gl_posting_rules (tenant_id, operation_type, label, journal_id, narration_template, is_validated_by_accountant)
         VALUES (:tenantId, :operationType, :label, :journalId, :narration, 0)
         ON DUPLICATE KEY UPDATE label = VALUES(label), id = LAST_INSERT_ID(id)`,
        {
          tenantId,
          operationType: r.operation_type,
          label: r.label,
          journalId: journalIdByCode.get(r.journal),
          narration: r.narration_template,
        },
      );
      const ruleId = ruleResult.insertId;
      await conn.query('DELETE FROM gl_posting_rule_lines WHERE rule_id = :ruleId', { ruleId });
      for (const [i, line] of r.lines.entries()) {
        await conn.query(
          `INSERT INTO gl_posting_rule_lines (rule_id, line_order, side, account_id, account_role, amount_formula, formula_param)
           VALUES (:ruleId, :order, :side, :accountId, :role, :formula, :param)`,
          {
            ruleId,
            order: i + 1,
            side: line.side,
            accountId: line.account ? accountIdByCode.get(line.account) : null,
            role: line.role ?? null,
            formula: line.formula,
            param: line.param ?? null,
          },
        );
      }
    }

    await conn.commit();
    logger.info('Plan comptable + journaux + règles initialisés', {
      tenantId,
      accounts: ACCOUNTS.length,
      journals: JOURNALS.length,
      rules: RULES.length,
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Ajoute UNIQUEMENT les types d'opération du catalogue actuel qui n'ont
 * encore AUCUNE règle pour ce tenant — contrairement à `seed()` (qui
 * réécrit les lignes de TOUTES les règles à chaque appel, y compris celles
 * déjà là), celle-ci ne touche JAMAIS une règle existante, même si elle
 * n'est pas encore validée par un comptable. C'est le mécanisme sûr à
 * rejouer sur un tenant déjà actif en continu (ex. depuis un bouton
 * « Resynchroniser les règles », voir routes/gl/glPostingRules.js) — le
 * cas que ni `seed()` (risqué une fois des règles validées) ni la
 * réactivation après suspension (qui ne re-seed jamais, voir
 * `glActivationService.js`) ne couvrent : un module resté actif en continu
 * alors que de nouveaux types d'opération sont apparus depuis.
 *
 * Suppose que `seed()` a déjà tourné au moins une fois pour ce tenant
 * (comptes/journaux déjà en place) — lève une erreur explicite sinon.
 */
/**
 * Ajoute au plan comptable les comptes du catalogue actuel qui n'existent
 * encore PAS pour ce tenant (ex. le compte 654, introduit avec la sortie
 * d'immobilisation — étape « audit comptable » du 30/09/2026) — jamais un
 * compte déjà là (jamais de UPDATE sur son libellé/sa classe). À appeler
 * AVANT `syncMissingPostingRules` ci-dessous : une règle qui référence un
 * compte encore absent échouerait sinon à résoudre son `account_id`.
 */
async function syncMissingAccounts(tenantId) {
  const conn = await pool.getConnection();
  try {
    const [existingRows] = await conn.query('SELECT code, system_key FROM gl_accounts WHERE tenant_id = :tenantId', { tenantId });
    const existingCodes = new Set(existingRows.map((r) => r.code));
    // Un compte renommable dont le numéro a été changé existe toujours (par sa clé) : ne pas le recréer.
    const existingKeys = new Set(existingRows.map((r) => r.system_key).filter(Boolean));
    const missing = ACCOUNTS.filter((a) => !existingCodes.has(a.code) && !(a.systemKey && existingKeys.has(a.systemKey)));
    if (missing.length === 0) return { added: [] };

    for (const a of missing) {
      await conn.query(
        `INSERT INTO gl_accounts (tenant_id, code, system_key, label, class, account_type, is_control_account, is_system)
         VALUES (:tenantId, :code, :systemKey, :label, :class, :type, :control, 1)`,
        { tenantId, code: a.code, systemKey: a.systemKey ?? null, label: a.label, class: a.class, type: a.type, control: a.control ? 1 : 0 },
      );
    }
    logger.info('Comptes manquants ajoutés au plan comptable', { tenantId, added: missing.map((a) => a.code) });
    return { added: missing.map((a) => a.code) };
  } finally {
    conn.release();
  }
}

async function syncMissingPostingRules(tenantId) {
  const conn = await pool.getConnection();
  try {
    const [accountRows] = await conn.query('SELECT id, code FROM gl_accounts WHERE tenant_id = :tenantId', { tenantId });
    if (accountRows.length === 0) {
      throw new Error('Plan comptable non initialisé pour ce tenant — activez la comptabilité avancée avant de resynchroniser.');
    }
    const accountIdByCode = new Map(accountRows.map((a) => [a.code, a.id]));

    const [journalRows] = await conn.query('SELECT id, code FROM gl_journals WHERE tenant_id = :tenantId', { tenantId });
    const journalIdByCode = new Map(journalRows.map((j) => [j.code, j.id]));

    const [existingRuleRows] = await conn.query(
      'SELECT operation_type FROM gl_posting_rules WHERE tenant_id = :tenantId',
      { tenantId },
    );
    const existingTypes = new Set(existingRuleRows.map((r) => r.operation_type));
    const missingRules = RULES.filter((r) => !existingTypes.has(r.operation_type));
    if (missingRules.length === 0) return { added: [] };

    await conn.beginTransaction();
    for (const r of missingRules) {
      const [ruleResult] = await conn.query(
        `INSERT INTO gl_posting_rules (tenant_id, operation_type, label, journal_id, narration_template, is_validated_by_accountant)
         VALUES (:tenantId, :operationType, :label, :journalId, :narration, 0)`,
        {
          tenantId,
          operationType: r.operation_type,
          label: r.label,
          journalId: journalIdByCode.get(r.journal),
          narration: r.narration_template,
        },
      );
      const ruleId = ruleResult.insertId;
      for (const [i, line] of r.lines.entries()) {
        await conn.query(
          `INSERT INTO gl_posting_rule_lines (rule_id, line_order, side, account_id, account_role, amount_formula, formula_param)
           VALUES (:ruleId, :order, :side, :accountId, :role, :formula, :param)`,
          {
            ruleId,
            order: i + 1,
            side: line.side,
            accountId: line.account ? accountIdByCode.get(line.account) : null,
            role: line.role ?? null,
            formula: line.formula,
            param: line.param ?? null,
          },
        );
      }
    }
    await conn.commit();
    logger.info('Règles comptables manquantes ajoutées', { tenantId, added: missingRules.map((r) => r.operation_type) });
    return { added: missingRules.map((r) => r.operation_type) };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Rattrape UNIQUEMENT le `system_key` d'un compte déjà existant (par `code`)
 * quand il est encore NULL — même défaut que `syncMissingPostingRules`, mais
 * sur `gl_accounts` plutôt que `gl_posting_rules` : `seed()` insère `system_key`
 * à la création d'un compte (`ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
 * un no-op sur conflit), donc un tenant déjà actif AVANT l'introduction d'un
 * `systemKey` sur un compte du catalogue (ex. 'owner_control_account' sur 4671,
 * migration 050) garde ce compte avec `system_key = NULL` pour toujours — et
 * `getOrCreateThirdParty`/`resolveLineAccount`, qui résolvent CE compte
 * uniquement par `system_key` (jamais par `code`, précisément pour survivre à
 * un renommage), échouent alors sur un tenant pourtant déjà actif. Ne touche
 * jamais un `system_key` déjà renseigné (idempotent, sans risque à rejouer).
 */
async function syncAccountSystemKeys(tenantId) {
  const conn = await pool.getConnection();
  try {
    const toBackfill = ACCOUNTS.filter((a) => a.systemKey);
    if (toBackfill.length === 0) return { updated: [] };

    const [rows] = await conn.query(
      'SELECT code, system_key FROM gl_accounts WHERE tenant_id = :tenantId AND code IN (:codes)',
      { tenantId, codes: toBackfill.map((a) => a.code) },
    );
    const systemKeyByCode = new Map(rows.map((r) => [r.code, r.system_key]));

    const updated = [];
    for (const a of toBackfill) {
      if (systemKeyByCode.has(a.code) && !systemKeyByCode.get(a.code)) {
        await conn.query('UPDATE gl_accounts SET system_key = :systemKey WHERE tenant_id = :tenantId AND code = :code', {
          systemKey: a.systemKey,
          tenantId,
          code: a.code,
        });
        updated.push(a.systemKey);
      }
    }
    if (updated.length > 0) {
      logger.info('system_key manquants rattrapés sur des comptes existants', { tenantId, updated });
    }
    return { updated };
  } finally {
    conn.release();
  }
}

async function main() {
  const tenantId = Number(process.argv[2]);
  if (!Number.isInteger(tenantId)) {
    process.stderr.write('Usage : node src/db/seedGeneralLedger.js <tenantId>\n');
    process.exitCode = 2;
    return;
  }
  try {
    await seed(tenantId);
  } catch (err) {
    logger.error('Échec du seed comptable', { error: err.message });
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}

if (require.main === module) main();

module.exports = {
  seed,
  syncMissingAccounts,
  syncMissingPostingRules,
  syncAccountSystemKeys,
  ACCOUNTS,
  JOURNALS,
  RULES,
  TREASURY_BY_PAYMENT_METHOD,
};
