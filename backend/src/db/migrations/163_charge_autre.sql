-- Charges locatives autres que l'eau et l'électricité (demande utilisateur du 2026-12-09) :
-- frais de poubelle, clé perdue, réparation refacturée…
--
--   « Je veux qu'on puisse ajouter directement, lors d'un paiement du loyer, d'autres paiements
--     comme frais de poubelle, pénalité, les charges aussi. »
--
-- Interrogé sur le sort de cet argent, l'utilisateur a répondu qu'il appartient au PROPRIÉTAIRE du
-- bien, pas au cabinet. C'est précisément ce qu'est déjà une charge locative ici : la règle
-- `charge_locative_encaissee` crédite le locataire de la part répercutée — l'argent repart au
-- propriétaire — et ne laisse au cabinet que sa part de gestion (`gl_utility_passthrough_percent`,
-- 100 % répercuté par défaut).
--
-- D'où ce choix : une troisième nature de charge, plutôt qu'une table parallèle. Le règlement, le
-- reçu, l'écriture comptable, le relevé du propriétaire et le tableau des charges fonctionnent
-- alors sans une ligne de code de plus. `other_incomes` était l'autre candidat, et aurait été faux :
-- sa migration dit « 100 % produit du cabinet, jamais reversé à un propriétaire ».
--
-- `label` ne sert qu'à cette nature : une charge SONEB ou SBEE se nomme par son fluide et sa
-- période. Pour « autre », le libellé EST l'information — sans lui, le locataire lirait « Autre
-- charge » sur son reçu sans savoir ce qu'il a payé.
--
-- Les relevés de compteur ne produisent jamais de charge « autre » : elle n'a ni index ni tarif,
-- son montant est saisi tel quel.

ALTER TABLE utility_charges
  MODIFY COLUMN utility_type ENUM('soneb','sbee','autre') NOT NULL,
  ADD COLUMN label VARCHAR(120) NULL AFTER utility_type;
