-- Un compteur partagé alimente plusieurs unités : elles portent toutes LE MÊME numéro, celui de
-- l'unique compteur physique posé par la SONEB ou la SBEE.
--
-- La migration 059 avait posé l'inverse : « un même numéro ne doit jamais être attribué à deux
-- Unités différentes ». C'était vrai à l'époque — une unité, son compteur — et c'est devenu faux
-- avec les compteurs partagés (migration 155). L'index unique refusait donc la configuration
-- normale d'un immeuble à compteur unique : « Ce numéro de compteur SONEB est déjà utilisé par une
-- autre unité ».
--
-- On lève l'unicité en base, parce qu'un index ne sait pas distinguer « deux unités du même
-- compteur partagé » (légitime) de « deux unités sans rapport » (faute de saisie). Cette
-- distinction demande de lire `utility_meters`, et elle vit désormais dans
-- `properties.assertMeterNumbersAvailable`, qui refuse toujours le second cas.
--
-- Les index restent, non uniques : ils servent encore à retrouver une unité par son numéro.
ALTER TABLE property_units
  DROP INDEX uq_units_soneb_meter,
  DROP INDEX uq_units_sbee_meter,
  ADD KEY idx_units_soneb_meter (tenant_id, soneb_meter_number),
  ADD KEY idx_units_sbee_meter (tenant_id, sbee_meter_number);

-- Les décomptes déjà enregistrés sous un numéro à eux reprennent celui de leur compteur parent :
-- c'est le même appareil physique, il ne peut pas porter deux numéros. Ceux qui n'en avaient pas
-- en héritent aussi, pour que toute la famille se retrouve par le numéro du compteur.
UPDATE utility_meters d
  JOIN utility_meters p ON p.id = d.parent_meter_id AND p.tenant_id = d.tenant_id
   SET d.meter_number = p.meter_number
 WHERE d.kind = 'decompteur'
   AND p.meter_number IS NOT NULL
   AND (d.meter_number IS NULL OR d.meter_number <> p.meter_number);
