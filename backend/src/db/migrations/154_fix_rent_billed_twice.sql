-- Double encaissement du même loyer (bug signalé par l'utilisateur le 2026-11-13).
--
-- Le sélecteur d'impayés à l'entrée proposait les 12 derniers mois Y COMPRIS le mois en cours.
-- Or, pour un ancien locataire enregistré aujourd'hui, le suivi normal des loyers démarre
-- précisément au mois de son enregistrement. Un loyer coché sur ce mois était donc réclamé DEUX
-- fois : une fois dans le registre des paiements, une fois dans le bloc « Impayés existants à
-- l'entrée » — et pouvait être encaissé deux fois (144 000 FCFA réclamés 288 000).
--
-- Le code refuse désormais ces postes à la création (`rentTracking.js`
-- `assertOpeningDebtMonthsNotBilledTwice`) et refuse de les régler (`leasePayments.js`). Cette
-- migration nettoie ceux déjà enregistrés : les postes de type « loyer » portant sur un mois déjà
-- réclamé par le suivi normal, ET sur lesquels AUCUN règlement n'a été encaissé. Un poste déjà
-- réglé est conservé intact : c'est une écriture comptable réelle, qui ne doit jamais disparaître
-- d'office (ces cas-là restent à régulariser à la main, et le garde-fou de `leasePayments.js`
-- empêche tout nouvel encaissement en double).
--
-- Mois à partir duquel le suivi normal facture (voir `baselineMonthOf`) : le mois de la plus
-- tardive des deux dates entre le début du bail et son enregistrement, décalé d'un mois si le
-- locataire a été déclaré « à jour » à l'entrée. Un bail avec prorata d'entrée voit son premier
-- mois couvert par ce prorata : le seuil calculé ici reste donc, à bon droit, le mois du début.
--
-- Le total `leases.opening_debt_amount` est recalculé AVANT la suppression, en retirant les
-- montants qui vont disparaître. Il ne descend jamais sous ce qui a déjà été encaissé sur ce bail,
-- pour ne jamais créer de solde négatif.

UPDATE leases l
SET l.opening_debt_amount = GREATEST(
      l.opening_debt_amount - (
        SELECT COALESCE(SUM(i.amount), 0)
        FROM lease_opening_debt_items i
        WHERE i.lease_id = l.id
          AND i.debt_type = 'loyer'
          AND NOT EXISTS (SELECT 1 FROM lease_opening_debt_item_payments p WHERE p.item_id = i.id)
          AND i.period_month >= DATE_FORMAT(
                DATE_ADD(GREATEST(l.start_date, DATE(l.created_at)), INTERVAL IF(l.up_to_date_at_onboarding, 1, 0) MONTH),
                '%Y-%m')
      ),
      (SELECT COALESCE(SUM(p2.amount), 0) FROM lease_opening_debt_payments p2 WHERE p2.lease_id = l.id)
    )
WHERE EXISTS (
  SELECT 1
  FROM lease_opening_debt_items i
  WHERE i.lease_id = l.id
    AND i.debt_type = 'loyer'
    AND NOT EXISTS (SELECT 1 FROM lease_opening_debt_item_payments p WHERE p.item_id = i.id)
    AND i.period_month >= DATE_FORMAT(
          DATE_ADD(GREATEST(l.start_date, DATE(l.created_at)), INTERVAL IF(l.up_to_date_at_onboarding, 1, 0) MONTH),
          '%Y-%m')
);

DELETE i
FROM lease_opening_debt_items i
JOIN leases l ON l.id = i.lease_id
WHERE i.debt_type = 'loyer'
  AND NOT EXISTS (SELECT 1 FROM lease_opening_debt_item_payments p WHERE p.item_id = i.id)
  AND i.period_month >= DATE_FORMAT(
        DATE_ADD(GREATEST(l.start_date, DATE(l.created_at)), INTERVAL IF(l.up_to_date_at_onboarding, 1, 0) MONTH),
        '%Y-%m');
