'use strict';

/**
 * Charges locatives, étape 4/5 : validation de la vérification mensuelle d'un compteur enregistré.
 * Seule la FORME est vérifiée ici ; les règles qui dépendent de la base (compteur bien enregistré,
 * bail actif de l'unité) vivent dans `services/utilityMeterChecks.js`.
 */

const { z } = require('zod');
const { CHECK_STATUS_KEYS } = require('../constants/utilityMeters');

const optionalText = (max) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

const recordCheckSchema = z
  .object({
    periodMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois invalide (AAAA-MM)'),
    status: z.enum(CHECK_STATUS_KEYS, { errorMap: () => ({ message: 'Choisissez l’état constaté' }) }),
    // Montant en francs CFA, jamais de centimes (comme partout ailleurs dans le module).
    amountDue: z.coerce
      .number()
      .int('Le montant doit être un nombre entier de francs')
      .positive('Le montant doit être supérieur à zéro')
      .max(999_999_999)
      .optional()
      .nullable(),
    checkedOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide (AAAA-MM-JJ)')
      .optional()
      .nullable()
      .transform((v) => (v ? v : null)),
    notes: optionalText(255),
  })
  .superRefine((d, ctx) => {
    // Le montant n'a de sens que sur une facture impayée : le demander ici évite un aller-retour
    // avec le serveur, qui applique de toute façon la même règle.
    if (d.status === 'impaye' && !(Number(d.amountDue) > 0)) {
      ctx.addIssue({ code: 'custom', path: ['amountDue'], message: 'Indiquez le montant de la facture impayée.' });
    }
  });

module.exports = { recordCheckSchema };
