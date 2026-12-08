-- Charges locatives, étape 3/5 : l'écart et le surplus du mois
-- (spécification utilisateur du 2026-12-07).
--
-- À l'étape 2, un compteur géré a deux côtés chaque mois : ce que l'entreprise a AVANCÉ (facture de
-- la régie, recharges) et ce qu'elle RÉCUPÈRE (relevés des décompteurs). Les deux ne tombent presque
-- jamais juste :
--
--   avancé > récupéré  → ÉCART : pertes de ligne, parties communes, unité vide. Quelqu'un doit le
--                        supporter — le propriétaire, ou les locataires (au prorata de leur
--                        consommation, ou en parts égales).
--   avancé < récupéré  → SURPLUS : les décompteurs mesurent plus que ce que l'entreprise a sorti ce
--                        mois-ci. Un commentaire est alors EXIGÉ — c'est presque toujours une erreur
--                        de relevé — et le montant est reporté sur le mois suivant.
--
-- MAIS un écart positif ne veut pas dire la même chose selon le compteur, et c'est ce qui dicte la
-- forme de cette table :
--
--   postpayé → la facture de la régie MESURE la consommation de la période. Ce qui dépasse les
--              décompteurs est une vraie perte, à faire supporter à quelqu'un.
--   à carte  → la recharge est une AVANCE, pas une consommation. Ce qui dépasse les décompteurs est
--              simplement ce qui reste sur la carte : le reporter au mois suivant est la seule
--              lecture juste. L'appeler « perte » ferait payer aux locataires un crédit encore en
--              réserve.
--
-- D'où `treatment` : réparti, ou reporté. Le service propose le bon par défaut d'après le mode de
-- paiement, l'utilisateur garde la main (une facture postpayée à cheval sur deux mois se reporte
-- aussi légitimement).
--
-- Convention de signe, valable partout : `carried_in` et `carried_out` sont l'avance PAS ENCORE
-- RÉCUPÉRÉE, reportée d'un mois sur l'autre. Positive = il reste de l'avance à récupérer (crédit sur
-- la carte) ; négative = les locataires ont déjà payé plus que l'avancé. Et toujours :
--   net_advanced = advanced + carried_in,  variance = net_advanced - recovered.
-- Mois après mois, la somme de tout ce qui a été avancé retombe exactement sur la somme de ce qui a
-- été récupéré, réparti et reporté : rien ne se perd en route.
--
-- Clôturer un mois, c'est figer ce calcul et l'appliquer. D'où une ligne par compteur géré et par
-- mois, et une ligne par part mise à la charge d'un locataire : le détail doit rester lisible des
-- mois plus tard, quand quelqu'un demandera « pourquoi 1 200 F de plus en novembre ? ».

CREATE TABLE utility_meter_settlements (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id INT UNSIGNED NOT NULL,
  meter_id INT UNSIGNED NOT NULL,
  property_id INT UNSIGNED NOT NULL,
  period_month CHAR(7) NOT NULL,

  -- Le calcul, figé au moment de la clôture : recalculé plus tard il pourrait différer (un relevé
  -- corrigé, un tarif changé), et c'est bien la photo du jour de la décision qui fait foi.
  advanced DECIMAL(12, 0) NOT NULL,
  -- Reporté du mois précédent (son `carried_out`), signé — voir la convention en tête de fichier.
  carried_in DECIMAL(12, 0) NOT NULL DEFAULT 0,
  net_advanced DECIMAL(12, 0) NOT NULL,
  recovered DECIMAL(12, 0) NOT NULL,
  -- net_advanced - recovered. Positif = écart, négatif = surplus.
  variance DECIMAL(12, 0) NOT NULL,

  -- Ce qu'on fait de cet écart. `reporte` est imposé dès que la variance est négative (un surplus ne
  -- se répartit pas) et proposé par défaut sur un compteur à carte (c'est du crédit, pas une perte).
  treatment ENUM('reparti', 'reporte') NOT NULL,
  -- Qui supporte l'écart réparti, et comment. NULL quand `treatment` vaut `reporte`.
  bearer ENUM('proprietaire', 'locataires') NULL,
  split ENUM('prorata', 'parts_egales') NULL,
  -- Ce qui a effectivement été mis sur les locataires, et ce qui reste au propriétaire : leur somme
  -- vaut `variance` quand elle est répartie. Stockées toutes les deux, parce que c'est la
  -- vérification la plus simple à refaire des mois plus tard.
  allocated DECIMAL(12, 0) NOT NULL DEFAULT 0,
  owner_amount DECIMAL(12, 0) NOT NULL DEFAULT 0,
  -- Reporté au mois suivant, signé. Vaut `variance` quand `treatment` = `reporte`, sinon 0.
  carried_out DECIMAL(12, 0) NOT NULL DEFAULT 0,
  -- Obligatoire dès qu'il y a un surplus : un surplus non expliqué est presque toujours une erreur
  -- de relevé, et la personne qui clôture est la seule à savoir laquelle.
  surplus_comment VARCHAR(500) NULL,

  validated_by INT UNSIGNED NOT NULL,
  validated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  -- Un mois ne se clôture qu'une fois par compteur : c'est cette clé qui empêche de répartir deux
  -- fois le même écart, même sur deux clics simultanés.
  UNIQUE KEY uq_settlement_meter_month (meter_id, period_month),
  KEY idx_settlement_month (tenant_id, period_month),
  KEY idx_settlement_property (property_id, period_month),
  CONSTRAINT fk_ms_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_ms_meter FOREIGN KEY (meter_id) REFERENCES utility_meters(id) ON DELETE CASCADE,
  CONSTRAINT fk_ms_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_ms_validated_by FOREIGN KEY (validated_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE utility_meter_settlement_shares (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id INT UNSIGNED NOT NULL,
  settlement_id INT UNSIGNED NOT NULL,
  reading_id INT UNSIGNED NOT NULL,
  unit_id INT UNSIGNED NULL,
  lease_id INT UNSIGNED NOT NULL,
  -- La facture du locataire que cette part est venue augmenter (`utility_charges.loss_share_amount`,
  -- le mécanisme déjà utilisé par l'ancien cycle — rien de nouveau pour la comptabilité, le portail
  -- locataire, les relances ou l'export).
  charge_id INT UNSIGNED NULL,
  -- La consommation facturée au locataire ce mois-là : c'est la base du prorata, figée elle aussi.
  consumption_amount DECIMAL(12, 0) NOT NULL,
  share_amount DECIMAL(12, 0) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_share_reading (settlement_id, reading_id),
  KEY idx_share_charge (charge_id),
  CONSTRAINT fk_mss_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_mss_settlement FOREIGN KEY (settlement_id) REFERENCES utility_meter_settlements(id) ON DELETE CASCADE,
  CONSTRAINT fk_mss_reading FOREIGN KEY (reading_id) REFERENCES utility_meter_readings(id) ON DELETE CASCADE,
  CONSTRAINT fk_mss_lease FOREIGN KEY (lease_id) REFERENCES leases(id) ON DELETE CASCADE,
  CONSTRAINT fk_mss_charge FOREIGN KEY (charge_id) REFERENCES utility_charges(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── L'écart laissé au propriétaire ───────────────────────────────────────────────────────────────
-- ⚠️ À VALIDER PAR UN EXPERT-COMPTABLE, comme les autres choix de `db/seedGeneralLedger.js`.
--
-- L'étape 2 débite l'avance au compte 4674 (« charges locatives avancées par le cabinet »), sans
-- toucher le propriétaire : à ce moment-là, on ne sait pas encore qui supportera quoi. La clôture le
-- dit. Quand l'écart revient au PROPRIÉTAIRE, sa part sort du 4674 pour aller sur son compte (4671),
-- ce qui réduit son reversement d'exactement ce montant — ni plus, ni moins.
--
-- Quand l'écart revient aux LOCATAIRES, rien ici : leurs parts augmentent leurs factures
-- (`utility_charges.loss_share_amount`) et suivent le circuit existant.
INSERT INTO gl_posting_rules (tenant_id, operation_type, label, journal_id, narration_template, is_validated_by_accountant)
SELECT r.tenant_id, 'ecart_charges_proprietaire', 'Écart de charges laissé au propriétaire', r.journal_id, 'Écart charges — {libelle}', 0
FROM gl_posting_rules r
WHERE r.operation_type = 'depense_charges_locatives'
  AND NOT EXISTS (SELECT 1 FROM gl_posting_rules x WHERE x.tenant_id = r.tenant_id AND x.operation_type = 'ecart_charges_proprietaire');

INSERT INTO gl_posting_rule_lines (rule_id, line_order, side, account_id, account_role, amount_formula, formula_param)
SELECT n.id, 1, 'debit', NULL, 'tiers_proprietaire', 'montant_total', NULL
FROM gl_posting_rules n
WHERE n.operation_type = 'ecart_charges_proprietaire'
  AND NOT EXISTS (SELECT 1 FROM gl_posting_rule_lines l WHERE l.rule_id = n.id);

INSERT INTO gl_posting_rule_lines (rule_id, line_order, side, account_id, account_role, amount_formula, formula_param)
SELECT n.id, 2, 'credit', a.id, NULL, 'montant_total', NULL
FROM gl_posting_rules n
JOIN gl_accounts a ON a.tenant_id = n.tenant_id AND a.code = '4674'
WHERE n.operation_type = 'ecart_charges_proprietaire'
  AND (SELECT COUNT(*) FROM gl_posting_rule_lines l WHERE l.rule_id = n.id) = 1;
