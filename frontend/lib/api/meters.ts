import { apiFetch } from "./client";

/**
 * Charges locatives, étape 1/5 : parc de compteurs et décompteurs (spécification du 2026-12-07).
 * Le compteur appartient à l'unité, ou au bien s'il est partagé — jamais au locataire.
 */
export type UtilityKind = "sbee" | "soneb";
export type MeterKind = "compteur" | "decompteur";
export type PaymentMode = "carte" | "postpaye";
export type BillingOwner = "entreprise" | "locataire";
export type VarianceBearer = "proprietaire" | "locataires";
export type VarianceSplit = "prorata" | "parts_egales";

export type Meter = {
  id: number;
  propertyId: number;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  utilityType: UtilityKind;
  /** kWh pour l'électricité, m³ pour l'eau. */
  unitOfMeasure: string;
  kind: MeterKind;
  paymentMode: PaymentMode | null;
  billingOwner: BillingOwner | null;
  /** Vrai pour un compteur dont l'entreprise paie la facture, et pour tout décompteur. */
  managed: boolean;
  parentMeterId: number | null;
  parentMeterNumber: string | null;
  parentIsManaged: boolean | null;
  unitPrice: number | null;
  meterNumber: string | null;
  startIndex: number;
  startIndexDate: string;
  defaultVarianceBearer: VarianceBearer | null;
  defaultVarianceSplit: VarianceSplit | null;
  status: "actif" | "remplace";
  replacedByMeterId: number | null;
  replacedAt: string | null;
  notes: string | null;
  createdAt: string;
};

export type PropertyMeters = {
  propertyMeters: Meter[];
  units: { id: number; code: string; designation: string; meters: Meter[] }[];
};

export type MeterInput = {
  utilityType: UtilityKind;
  kind: MeterKind;
  unitId?: number | null;
  paymentMode?: PaymentMode | null;
  billingOwner?: BillingOwner | null;
  parentMeterId?: number | null;
  unitPrice?: number | null;
  meterNumber?: string | null;
  startIndex?: number;
  startIndexDate: string;
  defaultVarianceBearer?: VarianceBearer | null;
  defaultVarianceSplit?: VarianceSplit | null;
  notes?: string | null;
};

export const UTILITY_LABELS: Record<UtilityKind, string> = {
  sbee: "Électricité (SBEE)",
  soneb: "Eau (SONEB)",
};
export const PAYMENT_MODE_LABELS: Record<PaymentMode, string> = {
  carte: "À carte (prépayé)",
  postpaye: "Postpayé (facture)",
};
export const VARIANCE_BEARER_LABELS: Record<VarianceBearer, string> = {
  proprietaire: "Le propriétaire",
  locataires: "Les locataires",
};
export const VARIANCE_SPLIT_LABELS: Record<VarianceSplit, string> = {
  prorata: "Au prorata de la consommation",
  parts_egales: "En parts égales",
};

export const listPropertyMeters = (accessToken: string, propertyId: number) =>
  apiFetch<PropertyMeters>(`/api/properties/${propertyId}/meters`, { accessToken });

export const listParentMeters = (accessToken: string, propertyId: number, utilityType: UtilityKind) =>
  apiFetch<{ meters: Meter[] }>(`/api/properties/${propertyId}/meters/parents?utilityType=${utilityType}`, { accessToken });

const jsonBody = (body: unknown) => ({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const createMeter = (accessToken: string, propertyId: number, body: MeterInput) =>
  apiFetch<{ meter: Meter }>(`/api/properties/${propertyId}/meters`, { accessToken, method: "POST", ...jsonBody(body) });

export const updateMeter = (accessToken: string, meterId: number, body: Partial<MeterInput>) =>
  apiFetch<{ meter: Meter }>(`/api/meters/${meterId}`, { accessToken, method: "PATCH", ...jsonBody(body) });

export const replaceMeter = (
  accessToken: string,
  meterId: number,
  body: { replacedAt: string; meterNumber?: string | null; startIndex?: number; notes?: string | null },
) => apiFetch<{ meter: Meter }>(`/api/meters/${meterId}/replace`, { accessToken, method: "POST", ...jsonBody(body) });

export const deleteMeter = (accessToken: string, meterId: number) =>
  apiFetch<void>(`/api/meters/${meterId}`, { accessToken, method: "DELETE" });
