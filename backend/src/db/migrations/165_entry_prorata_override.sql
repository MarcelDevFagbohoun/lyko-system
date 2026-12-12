-- Prorata d'entrée modifiable à la création (demande utilisateur du 2026-12-12).
--
-- Le serveur calculait TOUJOURS le prorata lui-même — loyer × jours ÷ 30 — et refusait toute valeur
-- venue de l'interface. Or la règle des 30 jours ne correspond pas toujours à ce qui a été convenu
-- avec le locataire : un arrangement à l'amiable, un décompte sur le nombre réel de jours du mois,
-- un geste commercial. Le gestionnaire n'avait alors aucun moyen d'enregistrer le bon montant.
--
-- `entry_prorata_amount` reste le montant RETENU, celui qui est facturé et qui entre dans la recette
-- du propriétaire : rien ne change pour le reste du logiciel. `entry_prorata_computed_amount`
-- conserve ce que la formule avait proposé, et `entry_prorata_overridden` dit si quelqu'un l'a
-- remplacé.
--
-- Pourquoi garder le calcul d'origine : six mois plus tard, devant un propriétaire qui trouve le
-- prorata faible ou un locataire qui le trouve élevé, « calculé 16 667, retenu 15 000, saisi par
-- Marcel le 12/12 » tranche la discussion. Sans cette trace, impossible de distinguer un accord
-- d'une faute de frappe.
--
-- Qui et quand ne demandent pas de colonne : la modification n'est possible qu'à la CRÉATION du
-- bail, donc `created_by` et `created_at` du bail répondent déjà.
--
-- Les baux existants sont remplis avec leur propre montant : pour eux, calculé et retenu sont la
-- même chose, puisque personne n'avait la possibilité de les modifier.

ALTER TABLE leases
  ADD COLUMN entry_prorata_computed_amount DECIMAL(12,0) NOT NULL DEFAULT 0 AFTER entry_prorata_amount,
  ADD COLUMN entry_prorata_overridden TINYINT(1) NOT NULL DEFAULT 0 AFTER entry_prorata_computed_amount;

UPDATE leases SET entry_prorata_computed_amount = entry_prorata_amount;
