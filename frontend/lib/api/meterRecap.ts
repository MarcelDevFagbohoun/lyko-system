import { apiFetch } from "./client";
import type { UtilityKind, PaymentMode, MeterKind, VarianceBearer, VarianceSplit } from "./meters";
import type { SettlementTreatment } from "./meterCycle";
import type { CheckStatus } from "./meterChecks";

/**
 * Charges locatives, étape 5/5 : les écrans de suivi (spécification du 2026-12-07).
 *
 * La question à laquelle tout ce module finit par répondre :
 *
 *     reste à récupérer = avancé − encaissé − écart laissé au propriétaire
 *
 * « Encaissé » et non « facturé » : une facture envoyée n'est pas de l'argent rentré.
 */

export type RecapFilters = { utilityType?: UtilityKind | null; propertyId?: number | null; state?: string | null };

export type RecapProperty = {
  propertyId: number;
  propertyCode: string;
  propertyAddress: string | null;
  advanced: number;
  advancedUnpaid: number;
  billed: number;
  consumptionBilled: number;
  allocated: number;
  ownerAmount: number;
  carriedOut: number;
  collected: number;
  outstanding: number;
  managedMeters: number;
  subMeters: number;
  settledMeters: number;
  registered: { total: number; checked: number; trouble: number; amountDue: number };
};

export type MonthlyRecap = {
  month: string;
  filters: { utilityType: UtilityKind | null; propertyId: number | null };
  properties: RecapProperty[];
  totals: {
    advanced: number;
    advancedUnpaid: number;
    billed: number;
    consumptionBilled: number;
    allocated: number;
    ownerAmount: number;
    carriedOut: number;
    collected: number;
    outstanding: number;
    registeredTrouble: number;
    registeredAmountDue: number;
  };
};

export type PropertyBalance = {
  advanced: number;
  consumptionBilled: number;
  allocated: number;
  billed: number;
  ownerAmount: number;
  collected: number;
  unpaidByRenters: number;
  carried: number;
  outstanding: number;
};

export type RecapMeterLine = {
  meterId: number;
  utilityType: UtilityKind;
  utilityLabel: string;
  kind: MeterKind;
  managed: boolean;
  paymentMode: PaymentMode | null;
  meterNumber: string | null;
  unitPrice: number | null;
  parentMeterId: number | null;
  advanced: number;
  invoiceStatus: "payee" | "a_payer" | null;
  reading: {
    consumption: number;
    amount: number;
    unitPrice: number;
    chargeId: number | null;
    chargeStatus: string | null;
    chargeAmount: number | null;
    lossShare: number;
    paid: number;
  } | null;
  settlement: {
    variance: number;
    treatment: SettlementTreatment;
    bearer: VarianceBearer | null;
    split: VarianceSplit | null;
    allocated: number;
    ownerAmount: number;
    carriedOut: number;
  } | null;
  check: { status: CheckStatus; statusLabel: string; amountDue: number | null; checkedOn: string } | null;
};

export type PropertyRecap = {
  month: string;
  property: { id: number; code: string; address: string | null };
  units: {
    unitId: number | null;
    unitCode: string | null;
    unitDesignation: string | null;
    leaseId: number | null;
    renterName: string | null;
    meters: RecapMeterLine[];
  }[];
  balance: PropertyBalance;
};

/** L'état d'un compteur géré dans le mois, du plus bloquant au plus avancé. */
export type ManagedMeterState =
  | "a_regler"
  | "facture_manquante"
  | "releves_manquants"
  | "a_cloturer"
  | "cloture"
  | "inactif";

export const MANAGED_STATE_LABELS: Record<ManagedMeterState, string> = {
  a_regler: "Facture à régler",
  facture_manquante: "Facture à saisir",
  releves_manquants: "Relevés à faire",
  a_cloturer: "À clôturer",
  cloture: "Clôturé",
  inactif: "Rien ce mois-ci",
};

export const MANAGED_STATE_VARIANTS: Record<ManagedMeterState, "warning" | "info" | "neutral" | "success"> = {
  a_regler: "warning",
  facture_manquante: "warning",
  releves_manquants: "info",
  a_cloturer: "neutral",
  cloture: "success",
  inactif: "neutral",
};

export type ManagedMeterRow = {
  meterId: number;
  propertyId: number;
  propertyCode: string;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  utilityType: UtilityKind;
  utilityLabel: string;
  paymentMode: PaymentMode | null;
  meterNumber: string | null;
  subMeters: number;
  advanced: number;
  recovered: number;
  invoicesToPay: number;
  readingsMissing: number;
  settled: boolean;
  settlement: {
    variance: number;
    treatment: SettlementTreatment;
    bearer: VarianceBearer | null;
    allocated: number;
    ownerAmount: number;
    carriedOut: number;
  } | null;
  state: ManagedMeterState;
};

export type RegisteredMeterRow = {
  meterId: number;
  propertyId: number;
  propertyCode: string;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  renterName: string | null;
  utilityType: UtilityKind;
  utilityLabel: string;
  meterNumber: string | null;
  check: { status: CheckStatus; statusLabel: string; amountDue: number | null; checkedOn: string; notes: string | null } | null;
  lastKnown: { periodMonth: string; status: CheckStatus; statusLabel: string; amountDue: number | null } | null;
  state: CheckStatus | "non_verifie";
};

const query = (filters: RecapFilters) => {
  const params = new URLSearchParams();
  if (filters.utilityType) params.set("utilityType", filters.utilityType);
  if (filters.propertyId) params.set("propertyId", String(filters.propertyId));
  if (filters.state && filters.state !== "tous") params.set("state", filters.state);
  const s = params.toString();
  return s ? `?${s}` : "";
};

export const getMonthlyRecap = (accessToken: string, month: string, filters: RecapFilters = {}) =>
  apiFetch<MonthlyRecap>(`/api/charges-recap/${month}${query(filters)}`, { accessToken });

export const getPropertyRecap = (accessToken: string, month: string, propertyId: number, filters: RecapFilters = {}) =>
  apiFetch<PropertyRecap>(`/api/charges-recap/${month}/properties/${propertyId}${query(filters)}`, { accessToken });

export const listManagedMeters = (accessToken: string, month: string, filters: RecapFilters = {}) =>
  apiFetch<{ month: string; meters: ManagedMeterRow[] }>(`/api/charges-meters/${month}/managed${query(filters)}`, { accessToken });

export const listRegisteredMeters = (accessToken: string, month: string, filters: RecapFilters = {}) =>
  apiFetch<{
    month: string;
    meters: RegisteredMeterRow[];
    counts: { total: number; aJour: number; impaye: number; coupe: number; nonVerifie: number; amountDue: number };
  }>(`/api/charges-meters/${month}/registered${query(filters)}`, { accessToken });

/** L'URL du PDF : ouverte dans un onglet, le navigateur gère le téléchargement et l'impression. */
export const recapPdfUrl = (month: string, filters: RecapFilters = {}) =>
  `/api/charges-recap/${month}/export.pdf${query(filters)}`;
