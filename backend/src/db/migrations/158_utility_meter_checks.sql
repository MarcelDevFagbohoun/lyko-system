-- Charges locatives, étape 4/5 : le suivi des compteurs ENREGISTRÉS
-- (spécification utilisateur du 2026-12-07).
--
-- Un compteur enregistré (`billing_owner = 'locataire'`) est payé directement par le locataire à la
-- SBEE ou à la SONEB. L'entreprise n'avance rien, ne facture rien — mais elle ne peut pas l'ignorer :
--
--   une facture impayée finit en COUPURE, et une coupure abîme le logement (frigo, pompe, groupe),
--   fâche les voisins, et coûte des frais de rebranchement que personne n'a prévus ;
--   à la sortie du locataire, c'est la CAUTION SBEE/SONEB qui sert à couvrir ce qu'il laisse — encore
--   faut-il savoir qu'il laisse quelque chose, et depuis quand.
--
-- D'où une vérification mensuelle, à trois états seulement, parce que c'est tout ce qu'un agent peut
-- constater en passant devant le compteur :
--
--   a_jour  → rien à signaler
--   impaye  → une facture court, avec son MONTANT (c'est ce chiffre qu'on retrouvera à la sortie)
--   coupe   → le compteur est coupé, l'affaire est déjà grave
--
-- Une ligne par compteur et par mois, MODIFIABLE : une situation constatée le 28 peut changer le 30
-- quand le locataire paie enfin. C'est l'état de FIN de mois qui fait foi, et c'est lui qu'on relira
-- des mois plus tard, à la sortie. Rien n'est jamais supprimé : la coupure de novembre reste visible
-- même si décembre est redevenu normal.

CREATE TABLE utility_meter_checks (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id INT UNSIGNED NOT NULL,
  meter_id INT UNSIGNED NOT NULL,
  -- Dénormalisés depuis le compteur : toutes les lectures se font par bien ou par bail, et un
  -- compteur ne change jamais ni de bien ni d'unité (voir `utility_meters`).
  property_id INT UNSIGNED NOT NULL,
  unit_id INT UNSIGNED NULL,
  -- Le bail en cours au moment de la vérification : c'est LUI qui porte la responsabilité de la
  -- facture, et c'est par lui qu'on retrouvera l'historique à la sortie. NULL = unité vide, la
  -- vérification reste utile (un compteur coupé dans un logement vide se répare avant de relouer).
  lease_id INT UNSIGNED NULL,
  period_month CHAR(7) NOT NULL,

  status ENUM('a_jour', 'impaye', 'coupe') NOT NULL,
  -- Renseigné quand `status = 'impaye'`, forcé à NULL sinon (règle tenue par le service, pour que
  -- le message d'erreur soit en français et explique quoi faire).
  amount_due DECIMAL(12, 0) NULL,
  checked_on DATE NOT NULL,
  photo_path VARCHAR(255) NULL,
  notes VARCHAR(255) NULL,

  recorded_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (id),
  -- Une seule vérification par compteur et par mois : la deuxième CORRIGE la première au lieu de
  -- s'ajouter à elle, sinon l'historique de sortie montrerait trois états contradictoires pour le
  -- même mois.
  UNIQUE KEY uq_check_meter_month (meter_id, period_month),
  KEY idx_check_month (tenant_id, period_month),
  KEY idx_check_property (property_id, period_month),
  -- L'historique à la sortie se lit par bail, du plus récent au plus ancien.
  KEY idx_check_lease (lease_id, period_month),
  -- Pour retrouver d'un coup tous les compteurs en souffrance du parc.
  KEY idx_check_status (tenant_id, status, period_month),
  CONSTRAINT fk_mc_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_mc_meter FOREIGN KEY (meter_id) REFERENCES utility_meters(id) ON DELETE CASCADE,
  CONSTRAINT fk_mc_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_mc_unit FOREIGN KEY (unit_id) REFERENCES property_units(id) ON DELETE CASCADE,
  -- `SET NULL` et non `CASCADE` : un bail supprimé ne doit pas effacer la trace d'une coupure.
  CONSTRAINT fk_mc_lease FOREIGN KEY (lease_id) REFERENCES leases(id) ON DELETE SET NULL,
  CONSTRAINT fk_mc_recorded_by FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
