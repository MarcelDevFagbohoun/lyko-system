-- Repère de décompte : « A », « B », « C »… (demande utilisateur du 2026-12-08).
--
-- Sur le terrain, les décompteurs branchés sur un même compteur partagé portent une étiquette
-- collée — A, B, C. C'est par ce repère que l'agent les reconnaît pendant sa tournée, pas par leur
-- numéro de série. Le tableau des charges et l'écran de relevés s'y appuient.
--
-- Proposé automatiquement dans l'ordre d'ajout, modifiable : l'étiquette réellement collée prime
-- sur celle que le logiciel aurait choisie.
--
-- Nullable : un compteur qui n'est rattaché à aucun compteur partagé n'a pas de repère, il EST le
-- compteur de son unité. Les compteurs déjà en base n'en ont pas non plus tant que personne ne
-- les a repris — on n'invente pas une étiquette qui n'existe peut-être pas sur le mur.
--
-- Unicité par compteur parent, et seulement pour les compteurs en service : deux décomptes « A »
-- sous le même partagé rendraient la tournée ambiguë, alors que deux « A » sous deux partagés
-- différents sont la normale. Même procédé que la migration 160 — colonne calculée VIRTUAL, NULL
-- hors du champ de la règle, et un index unique dessus. VIRTUAL et non STORED : `utility_meters`
-- porte deux clés étrangères vers elle-même, et une colonne STORED forcerait MySQL à reconstruire
-- la table, ce qu'il refuse dans ce cas.

ALTER TABLE utility_meters
  ADD COLUMN decompte_label VARCHAR(8) NULL AFTER meter_number,
  ADD COLUMN active_decompte_slot VARCHAR(48)
    GENERATED ALWAYS AS (
      IF(status = 'actif' AND parent_meter_id IS NOT NULL AND decompte_label IS NOT NULL,
         CONCAT(parent_meter_id, '-', decompte_label), NULL)
    ) VIRTUAL,
  ADD UNIQUE KEY uq_meters_active_decompte_slot (active_decompte_slot);
