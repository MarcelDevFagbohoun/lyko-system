-- Règle : une unité ne porte qu'UN SEUL compteur actif par énergie (utilisateur, 2026-12-08).
--
-- Compteur ou décompteur, jamais les deux, et jamais deux du même type. Sans cette règle, le cycle
-- mensuel calculerait deux relevés et deux charges pour la même unité et la même énergie : le
-- locataire serait facturé deux fois, sans que rien ne le signale.
--
-- Le service la refuse déjà avec un message qui nomme le compteur occupant la place. Cette
-- contrainte est la seconde barrière : un import, un script ou une route future ne peuvent pas la
-- contourner.
--
-- ── Pourquoi une colonne générée ────────────────────────────────────────────────────────────────
-- La règle ne vaut que pour les compteurs EN SERVICE : une unité accumule légitimement les
-- compteurs « remplacés » de son histoire, et il peut y en avoir plusieurs pour la même énergie.
-- MySQL et MariaDB ne connaissent pas l'index unique partiel (`WHERE status = 'actif'`). On passe
-- donc par une colonne calculée qui vaut NULL dès que la ligne sort du champ de la règle — et les
-- NULL ne se heurtent jamais dans un index unique.
--
-- Elle vaut NULL dans deux cas :
--   - le compteur est remplacé : il ne prend plus la place de personne ;
--   - le compteur n'appartient pas à une unité : un bien peut légitimement avoir plusieurs
--     compteurs de parties communes pour la même énergie (deux cages d'escalier, une pompe à part).
--
-- ── Si cette migration échoue sur « Duplicate entry » ───────────────────────────────────────────
-- C'est que la base contient déjà des doublons, et il faut trancher à la main quel compteur garder
-- — ce n'est pas à une migration de choisir. Pour les lister :
--
--   SELECT u.id AS unite, m.utility_type AS energie, COUNT(*) AS nb,
--          GROUP_CONCAT(CONCAT(m.kind, ' #', m.id) ORDER BY m.id) AS compteurs
--     FROM utility_meters m
--     JOIN property_units u ON u.id = m.unit_id
--    WHERE m.status = 'actif'
--    GROUP BY u.id, m.utility_type
--   HAVING COUNT(*) > 1;
--
-- Une fois les doublons résolus, relancer `npm run db:migrate` : le runner reprend où il s'est
-- arrêté.

-- ── Pourquoi VIRTUAL, et pourquoi un seul ALTER ─────────────────────────────────────────────────
-- Une colonne générée STORED oblige MySQL 8 à RECONSTRUIRE la table (ALGORITHM=COPY). Or
-- `utility_meters` porte deux clés étrangères vers elle-même (`parent_meter_id` et
-- `replaced_by_meter_id`) : la reconstruction les recrée vers la table temporaire et échoue sur
-- « Cannot add foreign key constraint ». MariaDB, lui, l'accepte — d'où une migration qui passait
-- en développement et cassait en intégration continue (constaté le 2026-12-08).
--
-- VIRTUAL ne stocke rien : la colonne s'ajoute sans copie, et son index unique se construit en
-- place. Les deux opérations tiennent dans un seul ALTER, donc une seule passe sur la table.
ALTER TABLE utility_meters
  ADD COLUMN active_unit_slot VARCHAR(32)
    GENERATED ALWAYS AS (
      IF(status = 'actif' AND unit_id IS NOT NULL, CONCAT(unit_id, '-', utility_type), NULL)
    ) VIRTUAL,
  ADD UNIQUE KEY uq_meters_active_unit_slot (active_unit_slot);
