-- Le carnet du locataire (demande utilisateur du 2026-12-09) :
--
--   « La fiche de note du locataire doit être comme un carnet très professionnel où on note toute
--     action effectuée, les rapports, tout sur le locataire. Chaque note doit être avec une couleur
--     différente. »
--
-- Des notes DISTINCTES, datées et signées, classées par nature — et non plus un seul document de
-- texte. La table `entity_notes` existait déjà pour ça (migration 112) avant que le projet ne lui
-- préfère la fiche unique ; on la reprend plutôt que d'en créer une seconde.
--
-- ── Pourquoi `body` passe en TEXT ───────────────────────────────────────────────────────────────
-- Une fiche accepte 20 000 caractères, une note 2 000. Reprendre les fiches existantes telles
-- quelles en tronquerait certaines de 18 000 caractères, sans que personne ne s'en aperçoive — ce
-- que quelqu'un a écrit sur un locataire ne se perd pas en silence.
--
-- ── Pourquoi une note reste modifiable, mais garde sa trace ─────────────────────────────────────
-- La migration 112 posait : « une note n'est jamais modifiée (piste d'audit) ». L'utilisateur veut
-- pouvoir corriger et supprimer. On concilie les deux : la correction est permise, mais `updated_at`
-- et `updated_by` disent qu'elle a eu lieu et par qui, et la suppression est logique
-- (`deleted_at`) — la note sort du carnet sans quitter la base. Dans un litige, ce qui a été écrit
-- sur un locataire doit pouvoir être retrouvé.

ALTER TABLE entity_notes
  MODIFY COLUMN body TEXT NOT NULL,
  ADD COLUMN title VARCHAR(120) NULL AFTER entity_id,
  -- La nature de la note porte sa couleur : d'un coup d'œil on voit s'il y a beaucoup d'incidents,
  -- sans rien lire. Une couleur choisie note par note ne voudrait rien dire.
  ADD COLUMN category ENUM('incident','paiement','visite','rappel','autre') NOT NULL DEFAULT 'autre' AFTER title,
  ADD COLUMN updated_at DATETIME NULL,
  ADD COLUMN updated_by INT UNSIGNED NULL,
  ADD COLUMN deleted_at DATETIME NULL,
  ADD COLUMN deleted_by INT UNSIGNED NULL;

ALTER TABLE entity_notes
  ADD CONSTRAINT fk_entity_notes_updated_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT fk_entity_notes_deleted_by FOREIGN KEY (deleted_by) REFERENCES users(id) ON DELETE SET NULL;

-- La fiche de notes d'un locataire devient sa première note, en entier. La fiche elle-même n'est pas
-- supprimée : les propriétaires s'en servent toujours, et on ne détruit pas une source tant que la
-- reprise n'a pas fait ses preuves.
INSERT INTO entity_notes (tenant_id, entity_type, entity_id, title, category, body, author_id, created_at)
SELECT s.tenant_id, 'renter', s.entity_id, 'Fiche de notes reprise', 'autre', s.content, s.updated_by,
       COALESCE(s.updated_at, NOW())
  FROM note_sheets s
 WHERE s.entity_type = 'renter' AND TRIM(s.content) <> ''
   AND NOT EXISTS (
     SELECT 1 FROM entity_notes n
      WHERE n.tenant_id = s.tenant_id AND n.entity_type = 'renter' AND n.entity_id = s.entity_id
        AND n.title = 'Fiche de notes reprise'
   );
