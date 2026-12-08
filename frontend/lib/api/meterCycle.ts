import { apiFetch } from "./client";
import type { MeterKind, PaymentMode, BillingOwner, UtilityKind, VarianceBearer, VarianceSplit } from "./meters";

/**
 * Charges locatives, étape 2/5 : le cycle mensuel des compteurs gérés (spécification du 2026-12-07).
 *
 * Chaque mois : ce que l'entreprise AVANCE sur un compteur géré (facture de la régie ou recharge) et
 * ce qu'elle RÉCUPÈRE chez les locataires (relevés des décompteurs, qui créent les factures du socle
 * existant). L'écart entre les deux est calculé ici mais pas encore réparti — c'est l'étape 3.
 */

export type MeterDocType = "facture" | "recharge";
export type MeterInvoiceStatus = "a_payer" | "payee";
export type PaymentMethod = "especes" | "mobile_money" | "virement" | "cheque";

export type MeterInvoice = {
  id: number;
  meterId: number;
  propertyId: number;
  docType: MeterDocType;
  utilityType: UtilityKind;
  meterNumber: string | null;
  paymentMode: PaymentMode | null;
  periodMonth: string;
  periodStart: string | null;
  periodEnd: string | null;
  indexStart: number | null;
  indexEnd: number | null;
  billedConsumption: number | null;
  amount: number;
  invoiceNumber: string | null;
  documentUrl: string | null;
  status: MeterInvoiceStatus;
  dueDate: string | null;
  paidAt: string | null;
  paymentMethod: PaymentMethod | null;
  expenseId: number | null;
  notes: string | null;
  recordedBy: string | null;
  createdAt: string;
};

export type MeterReading = {
  id: number;
  meterId: number;
  propertyId: number;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  leaseId: number | null;
  renterName: string | null;
  utilityType: UtilityKind;
  unitOfMeasure: string;
  meterNumber: string | null;
  parentMeterId: number | null;
  periodMonth: string;
  readingDate: string;
  indexStart: number;
  indexEnd: number;
  consumption: number;
  unitPrice: number;
  amount: number;
  photoUrl: string | null;
  chargeId: number | null;
  chargeStatus: "impayee" | "partiellement_payee" | "payee" | null;
  notes: string | null;
  recordedBy: string | null;
  createdAt: string;
};

export type CycleMeter = {
  id: number;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  utilityType: UtilityKind;
  utilityLabel: string;
  unitOfMeasure: string;
  kind: MeterKind;
  paymentMode: PaymentMode | null;
  billingOwner: BillingOwner | null;
  parentMeterId: number | null;
  meterNumber: string | null;
  unitPrice: number | null;
  startIndex: number;
  startIndexDate: string;
  defaultVarianceBearer: VarianceBearer | null;
  defaultVarianceSplit: VarianceSplit | null;
  /** Dernier mois déjà relevé sur ce compteur ; un relevé ne s'insère jamais avant un relevé existant. */
  lastReadingMonth: string | null;
  leaseId: number | null;
  renterName: string | null;
};

export type SettlementTreatment = "reparti" | "reporte";

/** La clôture d'un mois (étape 3) : ce qui a été décidé de l'écart, et par qui. */
export type MeterSettlement = {
  id: number;
  meterId?: number;
  propertyId?: number;
  periodMonth?: string;
  advanced?: number;
  carriedIn?: number;
  netAdvanced?: number;
  recovered?: number;
  variance: number;
  treatment: SettlementTreatment;
  bearer: VarianceBearer | null;
  split: VarianceSplit | null;
  allocated: number;
  ownerAmount: number;
  carriedOut: number;
  surplusComment: string | null;
  validatedAt: string;
  validatedBy: string | null;
  shares?: {
    readingId: number;
    unitId: number | null;
    unitCode: string | null;
    unitDesignation: string | null;
    renterName: string | null;
    consumptionAmount: number;
    shareAmount: number;
    chargeId: number | null;
    chargeStatus: string | null;
  }[];
};

/** L'aperçu : ce que donnerait la clôture avec ces choix, sans rien écrire. */
export type SettlementPreview = {
  month: string;
  meterId: number;
  utilityLabel: string;
  paymentMode: PaymentMode | null;
  advanced: number;
  invoiceCount: number;
  carriedIn: number;
  carriedFromMonth: string | null;
  netAdvanced: number;
  recovered: number;
  variance: number;
  suggestedTreatment: SettlementTreatment;
  suggestedBearer: VarianceBearer;
  suggestedSplit: VarianceSplit;
  settlement: MeterSettlement | null;
  canValidate: boolean;
  blockers: string[];
  treatment: SettlementTreatment;
  bearer: VarianceBearer | null;
  split: VarianceSplit | null;
  commentRequired: boolean;
  missingReadings: { meterId: number; meterNumber: string | null; unitCode: string | null; unitDesignation: string | null }[];
  lines: {
    readingId: number;
    meterId: number;
    meterNumber: string | null;
    unitId: number | null;
    unitCode: string | null;
    unitDesignation: string | null;
    leaseId: number | null;
    renterName: string | null;
    consumptionAmount: number;
    chargeId: number | null;
    chargeAmount: number | null;
    chargePaid: number;
    chargeStatus: string | null;
    shareAmount: number;
  }[];
  allocated: number;
  ownerAmount: number;
  carriedOut: number;
};

export type CycleGroup = {
  meter: CycleMeter;
  subMeters: CycleMeter[];
  invoices: MeterInvoice[];
  readings: MeterReading[];
  /** Ce que l'entreprise a avancé ce mois-ci sur ce compteur. */
  advanced: number;
  /** Ce que les relevés des décompteurs font payer aux locataires. */
  recovered: number;
  /** Reporté de la dernière clôture antérieure (étape 3) : il entre dans l'écart du mois. */
  carriedIn: number;
  carriedFromMonth: string | null;
  /** `null` tant que facture et relevés ne sont pas tous les deux là (un écart partiel tromperait). */
  variance: number | null;
  /** La clôture de ce mois si elle est faite, sinon `null`. */
  settlement: MeterSettlement | null;
  todo: { invoiceMissing: boolean; unpaidInvoices: number; missingReadings: CycleMeter[] };
};

export type PropertyMonth = {
  month: string;
  propertyId: number;
  groups: CycleGroup[];
  orphanSubMeters: CycleMeter[];
  orphanReadings: MeterReading[];
  totals: { advanced: number; recovered: number; invoicesToPay: number; readingsMissing: number };
};

export type MonthTodo = {
  month: string;
  properties: {
    propertyId: number;
    propertyCode: string;
    propertyAddress: string | null;
    managedMeters: number;
    subMeters: number;
    /** Compteurs payés par les locataires (étape 4) et ceux qui restent à vérifier ce mois-ci. */
    registeredMeters: number;
    checksMissing: number;
    invoicesMissing: number;
    readingsMissing: number;
    invoicesToPay: number;
    advanced: number;
    recovered: number;
  }[];
};

export type ReadingContext = {
  meterId: number;
  month: string;
  /** Repris du relevé précédent (ou de l'index de départ) : jamais saisi par l'utilisateur. */
  indexStart: number;
  lastMonth: string | null;
  /** Mois d'un relevé POSTÉRIEUR déjà enregistré : impossible d'en insérer un avant lui. */
  blockedByLaterReading: string | null;
  unitPrice: number | null;
  unitOfMeasure: string;
  utilityType: UtilityKind;
  alreadyRecorded: boolean;
  leaseId: number | null;
  renterName: string | null;
};

export const DOC_TYPE_LABELS: Record<MeterDocType, string> = {
  facture: "Facture de la régie",
  recharge: "Recharge",
};

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  especes: "Espèces",
  mobile_money: "Mobile Money",
  virement: "Virement",
  cheque: "Chèque",
};

/** Le mois courant au format AAAA-MM, en heure locale (jamais via toISOString, qui décale). */
export function currentMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

const MONTHS_FR = [
  "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];

export function monthLabel(month: string): string {
  const [y, m] = month.split("-");
  return `${MONTHS_FR[Number(m) - 1]} ${y}`;
}

/** Décale un mois AAAA-MM de `delta` mois. */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

const jsonBody = (body: unknown) => ({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/**
 * Les deux écritures qui acceptent un fichier passent en multipart : `apiFetch` ne doit alors PAS
 * fixer de Content-Type (le navigateur ajoute la frontière lui-même).
 */
function formBody(fields: Record<string, string | number | null | undefined>, file?: File | null, fileField = "document") {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && value !== "") form.append(key, String(value));
  }
  if (file) form.append(fileField, file);
  return { body: form };
}

export const getMonthTodo = (accessToken: string, month: string) =>
  apiFetch<MonthTodo>(`/api/charges-cycle/${month}`, { accessToken });

export const getPropertyMonth = (accessToken: string, month: string, propertyId: number) =>
  apiFetch<PropertyMonth>(`/api/charges-cycle/${month}/properties/${propertyId}`, { accessToken });

export const getMeterHistory = (accessToken: string, meterId: number) =>
  apiFetch<{ meter: CycleMeter; invoices: MeterInvoice[]; readings: MeterReading[] }>(
    `/api/meters/${meterId}/history`,
    { accessToken },
  );

export const getReadingContext = (accessToken: string, meterId: number, month: string) =>
  apiFetch<ReadingContext>(`/api/meters/${meterId}/next-reading?month=${month}`, { accessToken });

export const recordMeterInvoice = (
  accessToken: string,
  meterId: number,
  fields: {
    periodMonth: string;
    amount: number;
    indexStart?: number | null;
    indexEnd?: number | null;
    invoiceNumber?: string | null;
    periodStart?: string | null;
    periodEnd?: string | null;
    dueDate?: string | null;
    notes?: string | null;
  },
  file?: File | null,
) =>
  apiFetch<{ invoice: MeterInvoice }>(`/api/meters/${meterId}/invoices`, {
    accessToken,
    method: "POST",
    ...formBody(fields, file, "document"),
  });

export const updateMeterInvoice = (
  accessToken: string,
  invoiceId: number,
  body: { amount?: number; indexStart?: number | null; indexEnd?: number | null; invoiceNumber?: string | null; dueDate?: string | null; notes?: string | null },
) => apiFetch<{ invoice: MeterInvoice }>(`/api/meter-invoices/${invoiceId}`, { accessToken, method: "PATCH", ...jsonBody(body) });

export const payMeterInvoice = (
  accessToken: string,
  invoiceId: number,
  body: { paymentMethod: PaymentMethod; paidAt?: string | null },
) => apiFetch<{ invoice: MeterInvoice }>(`/api/meter-invoices/${invoiceId}/pay`, { accessToken, method: "POST", ...jsonBody(body) });

export const deleteMeterInvoice = (accessToken: string, invoiceId: number) =>
  apiFetch<void>(`/api/meter-invoices/${invoiceId}`, { accessToken, method: "DELETE" });

export const recordMeterReading = (
  accessToken: string,
  meterId: number,
  fields: { periodMonth: string; indexEnd: number; readingDate?: string | null; notes?: string | null },
  file?: File | null,
) =>
  apiFetch<{ reading: MeterReading }>(`/api/meters/${meterId}/readings`, {
    accessToken,
    method: "POST",
    ...formBody(fields, file, "photo"),
  });

export const BEARER_LABELS: Record<VarianceBearer, string> = {
  proprietaire: "Le propriétaire",
  locataires: "Les locataires",
};

export const SPLIT_LABELS: Record<VarianceSplit, string> = {
  prorata: "Au prorata de la consommation",
  parts_egales: "En parts égales",
};

export const getSettlementPreview = (
  accessToken: string,
  meterId: number,
  month: string,
  options: { treatment?: SettlementTreatment; bearer?: VarianceBearer; split?: VarianceSplit } = {},
) => {
  const query = new URLSearchParams(
    Object.entries(options).filter(([, v]) => v !== undefined) as [string, string][],
  ).toString();
  return apiFetch<SettlementPreview>(
    `/api/meters/${meterId}/settlement/${month}/preview${query ? `?${query}` : ""}`,
    { accessToken },
  );
};

export const validateSettlement = (
  accessToken: string,
  meterId: number,
  month: string,
  body: { treatment?: SettlementTreatment; bearer?: VarianceBearer; split?: VarianceSplit; surplusComment?: string | null },
) =>
  apiFetch<{ settlement: MeterSettlement }>(`/api/meters/${meterId}/settlement/${month}`, {
    accessToken,
    method: "POST",
    ...jsonBody(body),
  });

export const reopenSettlement = (accessToken: string, meterId: number, month: string, reason?: string | null) =>
  apiFetch<{ reopened: boolean; sharesRemoved: number }>(`/api/meters/${meterId}/settlement/${month}`, {
    accessToken,
    method: "DELETE",
    ...jsonBody({ reason: reason ?? null }),
  });

export const deleteMeterReading = (accessToken: string, readingId: number, reason?: string | null) =>
  apiFetch<void>(`/api/meter-readings/${readingId}`, { accessToken, method: "DELETE", ...jsonBody({ reason: reason ?? null }) });
