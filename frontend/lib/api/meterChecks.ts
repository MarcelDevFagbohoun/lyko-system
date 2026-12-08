import { apiFetch } from "./client";
import type { UtilityKind, PaymentMode } from "./meters";

/**
 * Charges locatives, étape 4/5 : le suivi des compteurs ENREGISTRÉS (spécification du 2026-12-07).
 *
 * Le locataire paie la SBEE ou la SONEB lui-même. L'entreprise n'avance rien, ne facture rien : elle
 * vérifie une fois par mois, parce qu'une facture impayée finit en coupure, et parce qu'à la sortie
 * la caution ne doit pas être rendue à quelqu'un qui laisse une ardoise.
 */

export type CheckStatus = "a_jour" | "impaye" | "coupe";

export const CHECK_STATUS_LABELS: Record<CheckStatus, string> = {
  a_jour: "À jour",
  impaye: "Facture impayée",
  coupe: "Compteur coupé",
};

/** Le vert / l'orange / le rouge, cohérents partout où un état apparaît. */
export const CHECK_STATUS_VARIANTS: Record<CheckStatus, "success" | "warning" | "danger"> = {
  a_jour: "success",
  impaye: "warning",
  coupe: "danger",
};

export type MeterCheck = {
  id: number;
  meterId: number;
  propertyId: number;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  leaseId: number | null;
  renterName: string | null;
  utilityType: UtilityKind;
  utilityLabel: string;
  meterNumber: string | null;
  paymentMode: PaymentMode | null;
  periodMonth: string;
  status: CheckStatus;
  statusLabel: string;
  amountDue: number | null;
  checkedOn: string;
  photoUrl: string | null;
  notes: string | null;
  recordedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type RegisteredMeter = {
  id: number;
  unitId: number | null;
  unitCode: string | null;
  unitDesignation: string | null;
  utilityType: UtilityKind;
  utilityLabel: string;
  paymentMode: PaymentMode | null;
  meterNumber: string | null;
  leaseId: number | null;
  renterName: string | null;
  /** La vérification du mois affiché, ou `null` si elle reste à faire. */
  check: MeterCheck | null;
  /** Le dernier état connu d'un mois antérieur : un compteur coupé ne doit pas se cacher. */
  lastKnown: { periodMonth: string; status: CheckStatus; statusLabel: string; amountDue: number | null } | null;
};

export type PropertyChecks = { month: string; propertyId: number; meters: RegisteredMeter[] };

export type LeaseCheckSummary = {
  meterId: number;
  utilityType: UtilityKind;
  utilityLabel: string;
  meterNumber: string | null;
  lastStatus: CheckStatus;
  lastStatusLabel: string;
  lastMonth: string;
  lastAmountDue: number | null;
  monthsImpaye: number;
  monthsCoupe: number;
};

export type LeaseChecks = {
  leaseId: number;
  checks: MeterCheck[];
  summaries: LeaseCheckSummary[];
  /** `true` dès qu'un compteur n'est pas à jour : la caution ne devrait pas partir en l'état. */
  needsAttention: boolean;
};

export type TroubledMeter = {
  meterId: number;
  propertyId: number;
  propertyCode: string;
  unitCode: string | null;
  unitDesignation: string | null;
  renterName: string | null;
  utilityType: UtilityKind;
  utilityLabel: string;
  meterNumber: string | null;
  periodMonth: string;
  status: CheckStatus;
  statusLabel: string;
  amountDue: number | null;
  checkedOn: string;
};

export const getPropertyChecks = (accessToken: string, month: string, propertyId: number) =>
  apiFetch<PropertyChecks>(`/api/charges-checks/${month}/properties/${propertyId}`, { accessToken });

export const getTroubledMeters = (accessToken: string) =>
  apiFetch<{ meters: TroubledMeter[] }>("/api/charges-checks/troubled", { accessToken });

export const getMeterChecks = (accessToken: string, meterId: number) =>
  apiFetch<{ checks: MeterCheck[] }>(`/api/meters/${meterId}/checks`, { accessToken });

export const getLeaseChecks = (accessToken: string, leaseId: number) =>
  apiFetch<LeaseChecks>(`/api/leases/${leaseId}/meter-checks`, { accessToken });

/**
 * Enregistre — ou corrige — la vérification du mois. Multipart : une photo du compteur ou de la
 * facture vaut mieux qu'une note, le jour où le locataire conteste.
 */
export const recordMeterCheck = (
  accessToken: string,
  meterId: number,
  fields: { periodMonth: string; status: CheckStatus; amountDue?: number | null; checkedOn?: string | null; notes?: string | null },
  photo?: File | null,
) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && value !== "") form.append(key, String(value));
  }
  if (photo) form.append("photo", photo);
  return apiFetch<{ check: MeterCheck }>(`/api/meters/${meterId}/checks`, {
    accessToken,
    method: "POST",
    body: form,
  });
};

export const deleteMeterCheck = (accessToken: string, checkId: number) =>
  apiFetch<void>(`/api/meter-checks/${checkId}`, { accessToken, method: "DELETE" });
