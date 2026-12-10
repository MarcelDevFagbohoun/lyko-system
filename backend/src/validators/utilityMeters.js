'use strict';

/**
 * Charges locatives, étape 1/5 : validation des compteurs et décompteurs (spécification du
 * 2026-12-07). Ce fichier ne vérifie que la FORME des valeurs reçues ; les règles qui dépendent de
 * la base (le parent est bien du même bien, le numéro n'est pas déjà pris, un décompteur a un
 * prix…) vivent dans `services/utilityMeters.js`, pour qu'elles s'appliquent de la même façon à la
 * création, à la modification et au remplacement.
 */

const { z } = require('zod');
const {
  UTILITY_TYPE_KEYS,
  METER_KIND_KEYS,
  PAYMENT_MODE_KEYS,
  BILLING_OWNER_KEYS,
  VARIANCE_BEARER_KEYS,
  VARIANCE_SPLIT_KEYS,
} = require('../constants/utilityMeters');

const optionalText = (max) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

// Les index acceptent les décimales : l'eau se relève en m³ avec des fractions.
const indexSchema = z.coerce.number().min(0, "L'index ne peut pas être négatif").max(99_999_999);
const priceSchema = z.coerce.number().min(0).max(1_000_000);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide (AAAA-MM-JJ)');
const idSchema = z.coerce.number().int().positive();

const meterFields = {
  unitId: idSchema.optional().nullable(),
  paymentMode: z.enum(PAYMENT_MODE_KEYS).optional().nullable(),
  billingOwner: z.enum(BILLING_OWNER_KEYS).optional().nullable(),
  parentMeterId: idSchema.optional().nullable(),
  unitPrice: priceSchema.optional().nullable(),
  // Le numéro peut manquer à la reprise d'un parc existant : il reste à compléter, sans bloquer.
  meterNumber: optionalText(50),
  // Le repère collé sur un décompteur (« A », « B »…). Absent, le serveur en propose un.
  decompteLabel: optionalText(8),
  startIndex: indexSchema.default(0),
  startIndexDate: dateSchema,
  defaultVarianceBearer: z.enum(VARIANCE_BEARER_KEYS).optional().nullable(),
  defaultVarianceSplit: z.enum(VARIANCE_SPLIT_KEYS).optional().nullable(),
  notes: optionalText(255),
};

const createMeterSchema = z.object({
  utilityType: z.enum(UTILITY_TYPE_KEYS, { errorMap: () => ({ message: "Choisissez l'énergie : électricité (SBEE) ou eau (SONEB)" }) }),
  kind: z.enum(METER_KIND_KEYS, { errorMap: () => ({ message: 'Choisissez : compteur ou décompteur' }) }),
  ...meterFields,
});

// L'énergie et le type ne se modifient jamais après coup (voir `updateMeter`).
const updateMeterSchema = z.object(meterFields);

const replaceMeterSchema = z.object({
  replacedAt: dateSchema,
  meterNumber: optionalText(50),
  decompteLabel: optionalText(8),
  startIndex: indexSchema.default(0),
  paymentMode: z.enum(PAYMENT_MODE_KEYS).optional().nullable(),
  billingOwner: z.enum(BILLING_OWNER_KEYS).optional().nullable(),
  parentMeterId: idSchema.optional().nullable(),
  unitPrice: priceSchema.optional().nullable(),
  defaultVarianceBearer: z.enum(VARIANCE_BEARER_KEYS).optional().nullable(),
  defaultVarianceSplit: z.enum(VARIANCE_SPLIT_KEYS).optional().nullable(),
  notes: optionalText(255),
});

/**
 * Configuration des charges d'un bien : un compteur partagé et les unités qu'il alimente, saisis
 * ensemble. `billingOwner` n'y figure pas — un compteur partagé est par définition avancé par
 * l'entreprise, le service le fixe lui-même.
 */
const sharedLineSchema = z.object({
  unitId: idSchema,
  unitPrice: priceSchema,
  decompteLabel: optionalText(8),
  // Pas de `meterNumber` ici : un compteur partagé est UN appareil physique, et chaque unité qu'il
  // alimente porte son numéro. Le service le recopie depuis le parent (règle du 2026-12-10) ; le
  // laisser saisissable par ligne rouvrirait la porte à des numéros divergents pour un seul
  // compteur, qu'aucun relevé ne saurait ensuite rattacher.
  startIndex: indexSchema.default(0),
  startIndexDate: dateSchema.optional().nullable(),
  notes: optionalText(255),
});

const createSharedSchema = z.object({
  utilityType: z.enum(UTILITY_TYPE_KEYS, { errorMap: () => ({ message: "Choisissez l'énergie : électricité (SBEE) ou eau (SONEB)" }) }),
  paymentMode: z.enum(PAYMENT_MODE_KEYS, { errorMap: () => ({ message: 'Précisez si le compteur est à carte ou postpayé' }) }),
  meterNumber: optionalText(50),
  startIndex: indexSchema.default(0),
  startIndexDate: dateSchema,
  notes: optionalText(255),
  lines: z.array(sharedLineSchema).min(1, 'Choisissez au moins une unité reliée à ce compteur'),
});

const attachUnitSchema = sharedLineSchema.extend({ startIndexDate: dateSchema });

/**
 * La tournée du mois : un index final par compteur relevé. L'index de DÉPART n'est jamais envoyé
 * par le client — le serveur le prend sur le relevé précédent, sinon deux mois pourraient se
 * recouvrir ou laisser un trou.
 */
const saveReadingsSchema = z.object({
  entries: z.array(z.object({ meterId: idSchema, indexEnd: indexSchema }))
    .min(1, 'Saisissez au moins un index'),
});

module.exports = {
  createMeterSchema,
  updateMeterSchema,
  replaceMeterSchema,
  createSharedSchema,
  attachUnitSchema,
  saveReadingsSchema,
};
