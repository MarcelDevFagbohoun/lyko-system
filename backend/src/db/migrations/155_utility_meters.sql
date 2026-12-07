-- Charges locatives, étape 1/5 : les compteurs et décompteurs deviennent de vraies entités
-- (spécification utilisateur du 2026-12-07).
--
-- Jusqu'ici un bien ne pouvait porter QU'UN compteur par énergie, logé en colonnes sur `properties`
-- (`soneb_main_meter_number`…), et un décompteur n'était qu'un numéro posé sur l'unité
-- (`property_units.soneb_meter_number`). Impossible d'y loger ce que demande la spécification :
-- plusieurs compteurs par bien, des compteurs sur les parties communes, la distinction entre
-- compteur GÉRÉ (l'entreprise paie la facture puis récupère chez les locataires — prioritaire) et
-- compteur ENREGISTRÉ (le locataire paie lui-même, l'entreprise suit seulement), le mode à carte ou
-- postpayé, et les règles de traitement de l'écart.
--
-- Choix d'architecture : cette table s'AJOUTE sans rien retirer. Tout le socle de facturation
-- existant (`utility_charges` = ce que le locataire doit, `utility_payments` = ce qu'il règle,
-- `owner_charge_remittances` = reversements) reste la source de vérité comptable — il est lu par la
-- comptabilité, les écritures SYSCOHADA, le portail, les relances et l'export. Les étapes suivantes
-- viendront l'alimenter depuis ces compteurs, sans jamais le remplacer.
--
-- Le compteur appartient à l'unité, ou au bien s'il est partagé — JAMAIS au locataire : quand un
-- locataire part, le compteur et son historique restent (spécification).

CREATE TABLE utility_meters (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id INT UNSIGNED NOT NULL,
  property_id INT UNSIGNED NOT NULL,
  unit_id INT UNSIGNED NULL,
  utility_type ENUM('sbee', 'soneb') NOT NULL,
  kind ENUM('compteur', 'decompteur') NOT NULL,
  payment_mode ENUM('carte', 'postpaye') NULL,
  billing_owner ENUM('entreprise', 'locataire') NULL,
  parent_meter_id INT UNSIGNED NULL,
  unit_price DECIMAL(10, 2) NULL,
  meter_number VARCHAR(50) NULL,
  start_index DECIMAL(12, 2) NOT NULL DEFAULT 0,
  start_index_date DATE NOT NULL,
  default_variance_bearer ENUM('proprietaire', 'locataires') NULL,
  default_variance_split ENUM('prorata', 'parts_egales') NULL,
  status ENUM('actif', 'remplace') NOT NULL DEFAULT 'actif',
  replaced_by_meter_id INT UNSIGNED NULL,
  replaced_at DATE NULL,
  notes VARCHAR(255) NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_meters_property (tenant_id, property_id, status),
  KEY idx_meters_unit (unit_id),
  KEY idx_meters_parent (parent_meter_id),
  KEY idx_meters_number (tenant_id, utility_type, meter_number),
  CONSTRAINT fk_meters_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  CONSTRAINT fk_meters_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_meters_unit FOREIGN KEY (unit_id) REFERENCES property_units(id) ON DELETE CASCADE,
  -- Un décompteur ne peut pas exister sans son compteur parent (règle de la spécification) : s'il
  -- disparaît, ses décompteurs partent avec lui. C'est aussi ce qui permet de supprimer un bien sans
  -- se heurter à ses propres compteurs. La suppression MANUELLE d'un compteur qui porte des
  -- décompteurs reste refusée par le service, avec un message clair : on remplace un compteur en
  -- service, on ne l'efface pas.
  CONSTRAINT fk_meters_parent FOREIGN KEY (parent_meter_id) REFERENCES utility_meters(id) ON DELETE CASCADE,
  CONSTRAINT fk_meters_replaced_by FOREIGN KEY (replaced_by_meter_id) REFERENCES utility_meters(id) ON DELETE SET NULL,
  CONSTRAINT fk_meters_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Jour de relevé et jour de facture, réglables par entreprise (spécification : « Le 25 et le jour de
-- relevé sont réglables par chaque entreprise »). Valeurs par défaut = celles de la spécification ;
-- `0` pour `meter_reading_day` signifie « le dernier jour du mois », qui est le défaut demandé.
ALTER TABLE tenants
  ADD COLUMN utility_invoice_day TINYINT UNSIGNED NOT NULL DEFAULT 25,
  ADD COLUMN utility_reading_day TINYINT UNSIGNED NOT NULL DEFAULT 0;

-- ── Reprise des compteurs déjà saisis ────────────────────────────────────────────────────────────
-- Rien n'est perdu : les numéros, prix unitaires et réglages d'écart déjà renseignés deviennent des
-- compteurs et décompteurs en bonne et due forme. L'index de départ est repris du dernier relevé
-- connu quand il y en a un, pour que le prochain relevé reparte du bon chiffre.
--
-- 1) Le compteur principal de chaque bien (celui de l'abonnement régie) : l'entreprise saisissait
--    déjà sa facture, c'est donc un compteur GÉRÉ, postpayé. Repris dès qu'un numéro OU le
--    sous-comptage existe — un bien configuré en sous-comptage sans numéro saisi garde sa
--    configuration, numéro à compléter (d'où `meter_number` qui accepte NULL).

INSERT INTO utility_meters
  (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
   meter_number, start_index, start_index_date,
   default_variance_bearer, default_variance_split, notes, created_by, created_at)
SELECT
  p.tenant_id, p.id, NULL, 'sbee', 'compteur', 'postpaye', 'entreprise',
  p.sbee_main_meter_number,
  COALESCE((SELECT b.main_reading_end FROM utility_reading_batches b
            WHERE b.property_id = p.id AND b.utility_type = 'sbee' AND b.main_reading_end IS NOT NULL
            ORDER BY b.period_end DESC LIMIT 1), 0),
  COALESCE((SELECT b.period_end FROM utility_reading_batches b
            WHERE b.property_id = p.id AND b.utility_type = 'sbee' AND b.main_reading_end IS NOT NULL
            ORDER BY b.period_end DESC LIMIT 1), DATE(p.created_at)),
  IF(p.sbee_loss_allocation = 'prorata', 'locataires', 'proprietaire'),
  'prorata',
  IF(p.sbee_main_meter_number IS NULL, 'Repris automatiquement : numéro de compteur à compléter.', NULL),
  p.created_by, NOW()
FROM properties p
WHERE p.sbee_main_meter_number IS NOT NULL OR p.sbee_submetered = 1;

INSERT INTO utility_meters
  (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
   meter_number, start_index, start_index_date,
   default_variance_bearer, default_variance_split, notes, created_by, created_at)
SELECT
  p.tenant_id, p.id, NULL, 'soneb', 'compteur', 'postpaye', 'entreprise',
  p.soneb_main_meter_number,
  COALESCE((SELECT b.main_reading_end FROM utility_reading_batches b
            WHERE b.property_id = p.id AND b.utility_type = 'soneb' AND b.main_reading_end IS NOT NULL
            ORDER BY b.period_end DESC LIMIT 1), 0),
  COALESCE((SELECT b.period_end FROM utility_reading_batches b
            WHERE b.property_id = p.id AND b.utility_type = 'soneb' AND b.main_reading_end IS NOT NULL
            ORDER BY b.period_end DESC LIMIT 1), DATE(p.created_at)),
  IF(p.soneb_loss_allocation = 'prorata', 'locataires', 'proprietaire'),
  'prorata',
  IF(p.soneb_main_meter_number IS NULL, 'Repris automatiquement : numéro de compteur à compléter.', NULL),
  p.created_by, NOW()
FROM properties p
WHERE p.soneb_main_meter_number IS NOT NULL OR p.soneb_submetered = 1;

-- 2) Les compteurs des unités. Quand le bien est en sous-comptage pour cette énergie, l'unité porte
--    un DÉCOMPTEUR rattaché au compteur du bien, au prix unitaire du bien. Sinon, c'est un compteur
--    ENREGISTRÉ : le locataire paie lui-même sa facture, l'entreprise ne fait que le suivre.

INSERT INTO utility_meters
  (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
   parent_meter_id, unit_price, meter_number, start_index, start_index_date, created_by, created_at)
SELECT
  u.tenant_id, u.property_id, u.id, 'sbee',
  IF(parent.id IS NOT NULL, 'decompteur', 'compteur'),
  IF(parent.id IS NOT NULL, NULL, 'postpaye'),
  IF(parent.id IS NOT NULL, NULL, 'locataire'),
  parent.id,
  IF(parent.id IS NOT NULL, COALESCE(p.sbee_unit_price, 0), NULL),
  u.sbee_meter_number,
  COALESCE((SELECT r.reading_end FROM utility_readings r
            JOIN utility_reading_batches b ON b.id = r.batch_id
            WHERE r.unit_id = u.id AND b.utility_type = 'sbee'
            ORDER BY b.period_end DESC LIMIT 1), 0),
  COALESCE((SELECT b.period_end FROM utility_readings r
            JOIN utility_reading_batches b ON b.id = r.batch_id
            WHERE r.unit_id = u.id AND b.utility_type = 'sbee'
            ORDER BY b.period_end DESC LIMIT 1), DATE(u.created_at)),
  u.created_by, NOW()
FROM property_units u
JOIN properties p ON p.id = u.property_id
LEFT JOIN utility_meters parent
  ON parent.property_id = u.property_id AND parent.utility_type = 'sbee'
 AND parent.kind = 'compteur' AND parent.unit_id IS NULL AND p.sbee_submetered = 1
WHERE u.sbee_meter_number IS NOT NULL;

INSERT INTO utility_meters
  (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
   parent_meter_id, unit_price, meter_number, start_index, start_index_date, created_by, created_at)
SELECT
  u.tenant_id, u.property_id, u.id, 'soneb',
  IF(parent.id IS NOT NULL, 'decompteur', 'compteur'),
  IF(parent.id IS NOT NULL, NULL, 'postpaye'),
  IF(parent.id IS NOT NULL, NULL, 'locataire'),
  parent.id,
  IF(parent.id IS NOT NULL, COALESCE(p.soneb_unit_price, 0), NULL),
  u.soneb_meter_number,
  COALESCE((SELECT r.reading_end FROM utility_readings r
            JOIN utility_reading_batches b ON b.id = r.batch_id
            WHERE r.unit_id = u.id AND b.utility_type = 'soneb'
            ORDER BY b.period_end DESC LIMIT 1), 0),
  COALESCE((SELECT b.period_end FROM utility_readings r
            JOIN utility_reading_batches b ON b.id = r.batch_id
            WHERE r.unit_id = u.id AND b.utility_type = 'soneb'
            ORDER BY b.period_end DESC LIMIT 1), DATE(u.created_at)),
  u.created_by, NOW()
FROM property_units u
JOIN properties p ON p.id = u.property_id
LEFT JOIN utility_meters parent
  ON parent.property_id = u.property_id AND parent.utility_type = 'soneb'
 AND parent.kind = 'compteur' AND parent.unit_id IS NULL AND p.soneb_submetered = 1
WHERE u.soneb_meter_number IS NOT NULL;
