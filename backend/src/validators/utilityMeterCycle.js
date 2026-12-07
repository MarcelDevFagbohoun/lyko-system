'use strict';

/**
 * Charges locatives, étape 2/5 : validation du cycle mensuel (spécification du 2026-12-07).
 * Comme à l'étape 1, seule la FORME est vérifiée ici — les règles qui dépendent de la base (compteur
 * géré, une seule facture par mois, index qui ne recule pas, bail actif) vivent dans
 * `services/utilityMeterCycle.js`, pour qu'elles s'appliquent partout pareil.
 */

const { z } = require('zod');
const { EXPENSE_PAYMENT_METHODS } = require('../constants/expenses');

const optionalText = (max) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois invalide (AAAA-MM)');
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide (AAAA-MM-JJ)');
const optionalDate = dateSchema.optional().nullable().transform((v) => (v ? v : null));
// Même tolérance qu'à l'étape 1 : l'eau se relève avec des fractions de m³.
const indexSchema = z.coerce.number().min(0, "L'index ne peut pas être négatif").max(99_999_999);
// Montant en francs CFA : jamais de centimes (comme `expenses.amount`, DECIMAL(12,0)).
const amountSchema = z.coerce
  .number()
  .int('Le montant doit être un nombre entier de francs')
  .positive('Le montant doit être supérieur à zéro')
  .max(999_999_999);

/**
 * Facture de la régie ou recharge. Le TYPE de document n'est pas demandé : il découle du mode de
 * paiement du compteur (postpayé → facture, à carte → recharge), que le serveur connaît déjà.
 */
const recordInvoiceSchema = z
  .object({
    periodMonth: monthSchema,
    amount: amountSchema,
    indexStart: indexSchema.optional().nullable(),
    indexEnd: indexSchema.optional().nullable(),
    invoiceNumber: optionalText(50),
    periodStart: optionalDate,
    periodEnd: optionalDate,
    dueDate: optionalDate,
    notes: optionalText(255),
  })
  .superRefine((d, ctx) => {
    if (d.indexEnd != null && d.indexStart == null) {
      ctx.addIssue({ code: 'custom', path: ['indexStart'], message: "Renseignez aussi l'index de début." });
    }
    if (d.indexStart != null && d.indexEnd != null && d.indexEnd < d.indexStart) {
      ctx.addIssue({ code: 'custom', path: ['indexEnd'], message: "L'index de fin est inférieur à l'index de début." });
    }
    if (d.periodStart && d.periodEnd && d.periodEnd < d.periodStart) {
      ctx.addIssue({ code: 'custom', path: ['periodEnd'], message: 'La fin de période précède son début.' });
    }
  });

const updateInvoiceSchema = z.object({
  amount: amountSchema.optional(),
  indexStart: indexSchema.optional().nullable(),
  indexEnd: indexSchema.optional().nullable(),
  invoiceNumber: optionalText(50),
  periodStart: optionalDate,
  periodEnd: optionalDate,
  dueDate: optionalDate,
  notes: optionalText(255),
});

const payInvoiceSchema = z.object({
  paymentMethod: z.enum(EXPENSE_PAYMENT_METHODS, { errorMap: () => ({ message: 'Choisissez le mode de règlement' }) }),
  paidAt: optionalDate,
});

/**
 * Relevé d'un décompteur. L'index de DÉBUT n'est jamais reçu du client : le serveur le reprend du
 * relevé précédent (ou de l'index de départ du compteur) — c'est ce qui garantit qu'aucune
 * consommation n'est comptée deux fois ni oubliée entre deux mois.
 */
const recordReadingSchema = z.object({
  periodMonth: monthSchema,
  indexEnd: indexSchema,
  readingDate: optionalDate,
  notes: optionalText(255),
});

const deleteReadingSchema = z.object({ reason: optionalText(255) });

module.exports = {
  recordInvoiceSchema,
  updateInvoiceSchema,
  payInvoiceSchema,
  recordReadingSchema,
  deleteReadingSchema,
};
