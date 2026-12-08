'use strict';

/**
 * Charges locatives, étape 3/5 : validation de la clôture d'un mois (spécification du 2026-12-07).
 * Seule la FORME est vérifiée ici. Les règles qui dépendent du calcul — commentaire obligatoire sur
 * un surplus, traitement imposé quand la variance est négative, relevés manquants — vivent dans
 * `services/utilityMeterSettlement.js` : elles ont besoin des chiffres, que le client n'a pas.
 */

const { z } = require('zod');
const { VARIANCE_BEARER_KEYS, VARIANCE_SPLIT_KEYS } = require('../constants/utilityMeters');

const optionalText = (max) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

const treatmentSchema = z.enum(['reparti', 'reporte'], {
  errorMap: () => ({ message: 'Choisissez : répartir l’écart, ou le reporter sur le mois suivant' }),
});
const bearerSchema = z.enum(VARIANCE_BEARER_KEYS, {
  errorMap: () => ({ message: 'Choisissez qui supporte l’écart' }),
});
const splitSchema = z.enum(VARIANCE_SPLIT_KEYS, {
  errorMap: () => ({ message: 'Choisissez comment répartir entre les locataires' }),
});

/** Aperçu : tout est optionnel, c'est l'écran qui fait varier les choix pour montrer l'effet. */
const previewSettlementSchema = z.object({
  treatment: treatmentSchema.optional(),
  bearer: bearerSchema.optional(),
  split: splitSchema.optional(),
});

const validateSettlementSchema = z.object({
  treatment: treatmentSchema.optional(),
  bearer: bearerSchema.optional(),
  split: splitSchema.optional(),
  // Obligatoire seulement en cas de surplus — c'est le service qui le sait, après calcul.
  surplusComment: optionalText(500),
});

const reopenSettlementSchema = z.object({ reason: optionalText(255) });

module.exports = { previewSettlementSchema, validateSettlementSchema, reopenSettlementSchema };
