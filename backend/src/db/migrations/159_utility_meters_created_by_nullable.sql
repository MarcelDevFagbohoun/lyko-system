-- Correctif : l'auteur d'un compteur REPRIS automatiquement peut être inconnu.
--
-- La migration 155 crée `utility_meters.created_by` en NOT NULL, puis reprend les compteurs déjà
-- saisis en y recopiant `properties.created_by` et `property_units.created_by`. Or ces deux
-- colonnes sont NULLABLES depuis la migration 012, et délibérément :
--
--     « Colonnes nullables : les enregistrements déjà existants n'ont pas d'auteur connu
--       (antérieurs à ce suivi) plutôt que d'inventer une valeur. »
--
-- Une base dont les biens ou les unités datent d'avant ce suivi fait donc échouer 155 sur
-- « Column 'created_by' cannot be null ». Constaté le 2026-12-08 chez l'utilisateur : 25 unités
-- sans auteur connu, et la reprise des compteurs d'unités impossible.
--
-- Le correctif suit le choix de 012 plutôt que de le contourner : on n'invente pas d'auteur. Ni
-- celui du bien (il n'a pas forcément créé l'unité), ni un administrateur de l'entreprise — ce
-- serait attribuer à une personne réelle un geste qu'elle n'a pas fait, dans une colonne dont le
-- seul rôle est la traçabilité. Un compteur repris automatiquement n'a pas d'auteur : il a NULL.
--
-- Ce que la colonne garantissait pour les compteurs créés DANS l'application n'est pas perdu :
-- `createMeter` et `replaceMeter` reçoivent l'utilisateur authentifié (`requireAuth` le garantit)
-- et l'écrivent systématiquement. Aucun code ne lit ce champ aujourd'hui.
--
-- Pourquoi une migration séparée plutôt que corriger 155 : 155 est déjà appliquée, en tout ou en
-- partie, sur les bases existantes. Modifier son texte changerait l'empreinte de ses instructions,
-- et le runner refuserait — à juste titre — de reprendre une migration interrompue dont le fichier
-- a bougé. Un `MODIFY` est par ailleurs idempotent : rejoué, il ne fait rien de plus.

ALTER TABLE utility_meters
  MODIFY COLUMN created_by INT UNSIGNED NULL;
