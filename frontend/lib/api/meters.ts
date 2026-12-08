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
  /** Le repère collé sur un décompteur : « A », « B »… C'est par lui qu'on le reconnaît en tournée. */
  decompteLabel: string | null;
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
  decompteLabel?: string | null;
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

/**
 * Configuration des charges d'un bien (refonte du 2026-12-08). On part du compteur de la régie et
 * on désigne les unités qu'il alimente, au lieu de rattacher chaque décompteur à un parent.
 */
export type SetupUnit = { id: number; code: string; designation: string; status: string };
export type SharedMeter = Meter & { decomptes: Meter[] };
export type ChargeSetup = {
  property: { id: number; code: string; address: string };
  units: SetupUnit[];
  shared: SharedMeter[];
  personal: Meter[];
};

export type SharedLineInput = {
  unitId: number;
  unitPrice: number;
  decompteLabel?: string | null;
  meterNumber?: string | null;
  startIndex?: number;
  startIndexDate?: string | null;
  notes?: string | null;
};

export type SharedMeterInput = {
  utilityType: UtilityKind;
  paymentMode: PaymentMode;
  meterNumber?: string | null;
  startIndex?: number;
  startIndexDate: string;
  notes?: string | null;
  lines: SharedLineInput[];
};

export const getChargeSetup = (accessToken: string, propertyId: number) =>
  apiFetch<ChargeSetup>(`/api/properties/${propertyId}/charge-setup`, { accessToken });

export const createSharedMeter = (accessToken: string, propertyId: number, body: SharedMeterInput) =>
  apiFetch<ChargeSetup>(`/api/properties/${propertyId}/charge-setup/shared`, {
    accessToken, method: "POST", ...jsonBody(body),
  });

export const attachUnitToMeter = (accessToken: string, meterId: number, body: SharedLineInput & { startIndexDate: string }) =>
  apiFetch<{ meter: Meter }>(`/api/meters/${meterId}/units`, { accessToken, method: "POST", ...jsonBody(body) });

/**
 * La tournée du mois, bien par bien (refonte du 2026-12-08). L'index de DÉPART n'est jamais envoyé
 * par le client : le serveur le prend sur le relevé précédent, sinon deux mois pourraient se
 * recouvrir ou laisser un trou.
 */
export type ReadingLine = {
  meterId: number;
  kind: MeterKind;
  isShared: boolean;
  utilityType: UtilityKind;
  unitOfMeasure: string;
  meterNumber: string | null;
  decompteLabel: string | null;
  parentMeterId: number | null;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  unitPrice: number | null;
  indexStart: number;
  lastMonth: string | null;
  /** Un relevé postérieur existe : on n'insère pas avant lui. Contient le mois en cause. */
  blockedByLaterReading: string | null;
  alreadyRead: { id: number; indexEnd: number; amount: number } | null;
  leaseId: number | null;
  renterName: string | null;
};

export type MonthReadings = {
  property: { id: number; code: string; address: string };
  month: string;
  shared: (ReadingLine & { decomptes: ReadingLine[] })[];
  personal: ReadingLine[];
};

export const getMonthReadings = (accessToken: string, propertyId: number, month: string) =>
  apiFetch<MonthReadings>(`/api/properties/${propertyId}/readings/${month}`, { accessToken });

export const saveMonthReadings = (
  accessToken: string,
  propertyId: number,
  month: string,
  entries: { meterId: number; indexEnd: number }[],
) =>
  apiFetch<MonthReadings>(`/api/properties/${propertyId}/readings/${month}`, {
    accessToken, method: "POST", ...jsonBody({ entries }),
  });

/**
 * Le tableau des charges locatives : tous les biens, leur configuration et le résultat du mois.
 */
export type BoardLine = {
  meterId: number;
  kind: MeterKind;
  isShared: boolean;
  utilityType: UtilityKind;
  unitOfMeasure: string;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  decompteLabel: string | null;
  meterNumber: string | null;
  parentMeterId: number | null;
  parentMeterNumber: string | null;
  unitPrice: number | null;
  renterName: string | null;
  indexStart: number | null;
  indexEnd: number | null;
  consumption: number | null;
  chargeId: number | null;
  amount: number | null;
  paid: number | null;
  remaining: number | null;
  chargeStatus: string | null;
};

export type BoardTotals = { amount: number; paid: number; remaining: number; read: number; toRead: number };

export type ChargeBoard = {
  month: string;
  properties: {
    propertyId: number;
    code: string;
    address: string;
    shared: BoardLine[];
    billable: BoardLine[];
    totals: BoardTotals;
  }[];
  totals: BoardTotals;
};

export const getChargeBoard = (accessToken: string, month: string, propertyId?: number) =>
  apiFetch<ChargeBoard>(`/api/charges-board/${month}${propertyId ? `?propertyId=${propertyId}` : ""}`, { accessToken });
