-- Charges locatives, étape 2/5 : le cycle mensuel des compteurs GÉRÉS
-- (spécification utilisateur du 2026-12-07).
--
-- Un compteur géré coûte de l'argent à l'entreprise chaque mois : elle paie la régie (facture
-- postpayée) ou recharge la carte, puis récupère chez les locataires d'après les relevés de ses
-- décompteurs. Deux documents à tenir, donc deux tables :
--
--   utility_meter_invoices  → ce que l'entreprise AVANCE sur un compteur géré (facture ou recharge)
--   utility_meter_readings  → le relevé d'un décompteur, qui dit ce que le locataire DOIT
--
-- Comme à l'étape 1, rien n'est retiré : le relevé validé crée une ligne dans `utility_charges`, le
-- socle de facturation existant, qui reste la source de vérité comptable (comptabilité, écritures
-- SYSCOHADA, portail locataire, relances, export). L'ancien cycle par « lots de relevés »
-- (`utility_reading_batches`) continue de fonctionner tel quel pour les biens pas encore repris.

CREATE TABLE utility_meter_invoices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id INT UNSIGNED NOT NULL,
  meter_id INT UNSIGNED NOT NULL,
  -- Dénormalisé depuis le compteur : toutes les lectures du module se font bien par bien, et le
  -- compteur ne change jamais de bien (voir `utility_meters`).
  property_id INT UNSIGNED NOT NULL,
  -- `facture` : compteur postpayé, une seule par compteur et par mois (c'est la facture de la régie).
  -- `recharge` : compteur à carte, autant que nécessaire dans le mois (on recharge quand ça manque).
  doc_type ENUM('facture', 'recharge') NOT NULL,
  period_month CHAR(7) NOT NULL,
  period_start DATE NULL,
  period_end DATE NULL,
  -- Index portés par la facture de la régie (postpayé) : ils servent à comparer ce que la régie
  -- facture avec ce que les décompteurs ont mesuré — c'est l'écart de l'étape 3.
  index_start DECIMAL(12, 2) NULL,
  index_end DECIMAL(12, 2) NULL,
  billed_consumption DECIMAL(12, 2) NULL,
  amount DECIMAL(12, 0) NOT NULL,
  invoice_number VARCHAR(50) NULL,
  document_path VARCHAR(255) NULL,
  status ENUM('a_payer', 'payee') NOT NULL DEFAULT 'a_payer',
  due_date DATE NULL,
  paid_at DATE NULL,
  payment_method ENUM('especes', 'mobile_money', 'virement', 'cheque') NULL,
  -- La dépense du bien créée au règlement (journal des dépenses + écriture comptable). `SET NULL` :
  -- une dépense supprimée par erreur ne doit pas emporter la facture de la régie avec elle.
  expense_id INT UNSIGNED NULL,
  notes VARCHAR(255) NULL,
  recorded_by INT UNSIGNED NOT NULL,
  paid_recorded_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_mi_month (tenant_id, period_month),
  KEY idx_mi_meter (meter_id, period_month),
  KEY idx_mi_property (property_id, period_month),
  KEY idx_mi_status (tenant_id, status),
  KEY idx_mi_expense (expense_id),
  CONSTRAINT fk_mi_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_mi_meter FOREIGN KEY (meter_id) REFERENCES utility_meters(id) ON DELETE CASCADE,
  CONSTRAINT fk_mi_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_mi_expense FOREIGN KEY (expense_id) REFERENCES expenses(id) ON DELETE SET NULL,
  CONSTRAINT fk_mi_recorded_by FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_mi_paid_by FOREIGN KEY (paid_recorded_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE utility_meter_readings (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id INT UNSIGNED NOT NULL,
  meter_id INT UNSIGNED NOT NULL,
  property_id INT UNSIGNED NOT NULL,
  unit_id INT UNSIGNED NULL,
  -- Bail actif au moment du relevé : c'est lui qui portera la charge. NULL = unité vide, le relevé
  -- est quand même conservé (la consommation des parties communes ou d'une unité vacante compte dans
  -- l'écart du compteur parent), mais il ne crée aucune charge.
  lease_id INT UNSIGNED NULL,
  period_month CHAR(7) NOT NULL,
  reading_date DATE NOT NULL,
  index_start DECIMAL(12, 2) NOT NULL,
  index_end DECIMAL(12, 2) NOT NULL,
  consumption DECIMAL(12, 2) NOT NULL,
  -- Prix unitaire FIGÉ au relevé : un changement de tarif plus tard ne doit jamais réécrire ce qui a
  -- déjà été facturé (même principe que `utility_charges.unit_price`).
  unit_price DECIMAL(10, 2) NOT NULL,
  amount DECIMAL(12, 0) NOT NULL,
  photo_path VARCHAR(255) NULL,
  -- La charge générée dans le socle existant. `SET NULL` : si la charge est supprimée, le relevé
  -- reste (c'est la mesure physique), simplement plus rattaché à rien à facturer.
  charge_id INT UNSIGNED NULL,
  notes VARCHAR(255) NULL,
  recorded_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  -- « Un seul relevé par décompteur et par mois » (spécification) : garanti par la base, pas
  -- seulement par le service — c'est la règle qui protège contre la double facturation.
  UNIQUE KEY uq_mr_meter_month (meter_id, period_month),
  KEY idx_mr_month (tenant_id, period_month),
  KEY idx_mr_property (property_id, period_month),
  KEY idx_mr_lease (lease_id),
  KEY idx_mr_charge (charge_id),
  CONSTRAINT fk_mr_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_mr_meter FOREIGN KEY (meter_id) REFERENCES utility_meters(id) ON DELETE CASCADE,
  CONSTRAINT fk_mr_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_mr_unit FOREIGN KEY (unit_id) REFERENCES property_units(id) ON DELETE CASCADE,
  CONSTRAINT fk_mr_lease FOREIGN KEY (lease_id) REFERENCES leases(id) ON DELETE SET NULL,
  CONSTRAINT fk_mr_charge FOREIGN KEY (charge_id) REFERENCES utility_charges(id) ON DELETE SET NULL,
  CONSTRAINT fk_mr_recorded_by FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Nouvelle catégorie du journal des dépenses : une facture de régie payée sur un compteur géré est
-- une dépense du BIEN, à distinguer clairement de l'entretien ou d'une dépense « autre » — c'est la
-- seule qui se récupère ensuite chez les locataires.
ALTER TABLE expenses
  MODIFY COLUMN category ENUM(
    'loyer_bureau', 'salaires', 'fournitures', 'entretien', 'transport',
    'communication', 'marketing', 'taxes', 'charges_locatives', 'autre'
  ) NOT NULL DEFAULT 'autre';

-- ── Comptabilité de l'avance faite sur un compteur géré ──────────────────────────────────────────
-- ⚠️ À VALIDER PAR UN EXPERT-COMPTABLE, comme les autres choix de `db/seedGeneralLedger.js`.
--
-- Payer la facture SBEE/SONEB d'un compteur géré n'est NI une charge du cabinet (ce n'est pas sa
-- consommation), NI une avance au propriétaire (règle `depense_bien_proprietaire`, qui réduirait son
-- reversement du montant total alors que ce sont les LOCATAIRES qui remboursent). C'est une avance
-- récupérable : d'où un compte de tiers dédié, débité au règlement de la régie.
--
-- La récupération chez les locataires passe, elle, par la règle existante
-- `charge_locative_encaissee` (encaissement d'une charge SONEB/SBEE), inchangée. Un expert-comptable
-- peut préférer que cette récupération vienne SOLDER le compte ci-dessous plutôt que de créditer le
-- compte locataire : c'est un réglage de règle (Comptabilité avancée → Règles comptables), pas une
-- modification de code.
INSERT INTO gl_accounts (tenant_id, code, label, class, account_type, is_control_account, is_system)
SELECT DISTINCT a.tenant_id, '4674', 'Charges locatives avancées par le cabinet (à récupérer)', 4, 'actif', 0, 1
FROM gl_accounts a
WHERE NOT EXISTS (SELECT 1 FROM (SELECT tenant_id FROM gl_accounts WHERE code = '4674') x WHERE x.tenant_id = a.tenant_id);

INSERT INTO gl_posting_rules (tenant_id, operation_type, label, journal_id, narration_template, is_validated_by_accountant)
SELECT r.tenant_id, 'depense_charges_locatives', 'Facture régie / recharge d''un compteur géré (avance à récupérer)', r.journal_id, 'Charges locatives — {libelle}', 0
FROM gl_posting_rules r
WHERE r.operation_type = 'depense_bien_proprietaire'
  AND NOT EXISTS (SELECT 1 FROM gl_posting_rules x WHERE x.tenant_id = r.tenant_id AND x.operation_type = 'depense_charges_locatives');

INSERT INTO gl_posting_rule_lines (rule_id, line_order, side, account_id, account_role, amount_formula, formula_param)
SELECT n.id, 1, 'debit', a.id, NULL, 'montant_total', NULL
FROM gl_posting_rules n
JOIN gl_accounts a ON a.tenant_id = n.tenant_id AND a.code = '4674'
WHERE n.operation_type = 'depense_charges_locatives'
  AND NOT EXISTS (SELECT 1 FROM gl_posting_rule_lines l WHERE l.rule_id = n.id);

INSERT INTO gl_posting_rule_lines (rule_id, line_order, side, account_id, account_role, amount_formula, formula_param)
SELECT n.id, 2, 'credit', NULL, 'tresorerie_ou_fournisseur', 'montant_total', NULL
FROM gl_posting_rules n
WHERE n.operation_type = 'depense_charges_locatives'
  AND (SELECT COUNT(*) FROM gl_posting_rule_lines l WHERE l.rule_id = n.id) = 1;
