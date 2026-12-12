import { apiFetch, API_URL, openAuthenticatedPdfViaPost, type Actor } from "./client";
import type { PropertyOwner, PropertyTypeKey, UnitDesignationKey } from "./properties";
import type { InspectionCondition } from "@/lib/constants/inspection";

// "caution" (demande utilisateur, 2026-10-18) : jamais sélectionnable manuellement dans un
// formulaire — uniquement une valeur d'AFFICHAGE pour un loyer réglé automatiquement par
// prélèvement sur la caution à la sortie (voir routes/leases.js, `paymentMethodLabel` déjà
// résolu côté serveur).
export type PaymentMethod = "especes" | "mobile_money" | "virement" | "cheque" | "caution";

/**
 * Convention de paiement du loyer (demande directe de l'utilisateur,
 * 2026-09-24) : 'avance' (défaut) = le loyer du mois M se paie dans le mois
 * M ; 'terme_echu' = seulement après, dans le mois M+1.
 */
export type RentTiming = "avance" | "terme_echu";
export const RENT_TIMING_LABELS: Record<RentTiming, string> = {
  avance: "Payé d'avance (dans le mois facturé)",
  terme_echu: "Payé à terme échu (après le mois facturé)",
};

/** Bien (bâtiment) tel qu'imbriqué dans un bail, avec son propriétaire. */
export type LeaseProperty = {
  id: number;
  code: string;
  owner: PropertyOwner;
  address: string | null;
  type: PropertyTypeKey;
  typeLabel: string;
  levels: number | null;
};

/** Unité locative (le lot loué) telle qu'imbriquée dans un bail. */
export type LeaseUnit = {
  id: number;
  code: string;
  designation: UnitDesignationKey;
  designationLabel: string;
  sonebMeterNumber: string | null;
  sbeeMeterNumber: string | null;
  furnished: boolean;
  property: LeaseProperty;
};

export type Arrears = {
  paidThroughMonth: string | null;
  nextDueMonth: string;
  /** Déjà payé pour `nextDueMonth` (0 si rien) : un mois entamé se complète, il ne repart pas de zéro. */
  paidForNextDueMonth: number;
  dueDate: string;
  daysLate: number;
  monthsLate: number;
  remainderDaysLate: number;
  status: "current" | "late";
};

/** État d'un mois dans la frise des 12 mois d'un bail (calculé côté serveur, mois par mois). */
export type RentStripStatus = "paye" | "partiel" | "en_retard" | "a_payer" | "a_venir" | "avant_suivi" | "hors_bail";

export type RentStripMonth = {
  /** Clé de période : « AAAA-MM » (bail calendaire) ou date de début « AAAA-MM-JJ » (bail non-calendaire). */
  month: string;
  status: RentStripStatus;
  /** Cumul payé pour ce mois. */
  paid: number;
  /** Loyer dû pour ce mois. */
  due: number;
  remaining: number;
  /** Échéance de ce mois selon la convention du bail (« AAAA-MM-JJ »). */
  dueDate: string;
  /** Échéance dépassée alors que le mois n'est pas soldé. */
  late: boolean;
  isCurrent: boolean;
};

export type Payment = {
  id: number;
  coversMonth: string;
  amount: number;
  paymentMethod: PaymentMethod;
  paymentMethodLabel: string;
  paidAt: string;
  notes: string | null;
  recordedBy: Actor;
  receipt: { id: number; number: string; issuedAt: string } | null;
};

/**
 * Poste d'état des lieux (étape 13, idée n°9 : refonte par zones). `deduction`
 * n'a de sens que sur une fiche de SORTIE (toujours 0, ignorée, sur une
 * fiche d'entrée) — une seule forme, partagée entre entrée et sortie.
 * `key` est stable pour un poste standard, généré côté client pour un poste
 * personnalisé — utilisé pour retrouver le poste (photo) et pour la
 * comparaison automatique entrée/sortie.
 */
/**
 * Une ligne de facturation choisie sur un élément dégradé (état des lieux de
 * sortie) : soit une entrée du catalogue (`catalogItemId` renseigné, prix
 * copié depuis le référentiel), soit un élément non catalogué saisi à la
 * main (`catalogItemId: null`). `quantity` couvre plusieurs dégâts
 * identiques sur le même poste (ex. 2 vitres cassées).
 */
export type BillingLine = { catalogItemId: number | null; label: string; unitPrice: number; quantity: number };

export type InspectionItem = {
  key: string;
  label: string;
  custom: boolean;
  condition: InspectionCondition | null;
  comment: string | null;
  /** Jusqu'à 3 photos par élément (étape 48) — remplace l'ancien `photoUrl` (singulier). */
  photoUrls: string[];
  /** Recalculé côté serveur à partir de `billing.lines` dès qu'il y en a au moins une. */
  deduction: number;
  /** `null` = pas de facturation détaillée (montant libre dans `deduction`, saisie historique). */
  billing: { lines: BillingLine[] } | null;
};
export type InspectionZone = { key: string; label: string; custom: boolean; items: InspectionItem[] };
export type InspectionReportStatus = "draft" | "finalized";

export type InspectionReport = {
  id: number;
  status: InspectionReportStatus;
  conductedAt: string;
  zones: InspectionZone[];
  generalNotes: string | null;
  /** Notée par l'agent à l'oral au moment de la signature (étape 48) — jamais un accès en écriture du locataire. */
  tenantReserves: string | null;
  finalizedAt: string | null;
  conductedBy: Actor;
  finalizedBy: Actor;
  /** Réouverture pour correction (étape 48, DG uniquement) — dernier événement seulement. */
  reopenedAt: string | null;
  reopenedBy: Actor;
  reopenReason: string | null;
  /** Ce qui a changé lors de la dernière correction (calculé à la refinalisation) — `null` si jamais corrigée, [] si corrigée sans changement de contenu détecté. */
  correctionChanges: string[] | null;
};

export type MoveInReport = InspectionReport;

/** État des lieux de sortie : même fiche que l'entrée + décompte de caution. */
export type ExitExtraLineKind = "main_oeuvre" | "penalite" | "autre" | "realisee_locataire";
export type ExitExtraLine = { kind: ExitExtraLineKind; label: string; amount: number };
export type BalanceResolution = "paid" | "repairs_by_tenant";

/** « Point de sortie » calculé par le serveur (même calcul que la finalisation). */
export type MoveOutStatement = {
  asOf: string;
  depositAmount: number;
  rent: { owed: number; months: string[]; monthsCount: number };
  itemsDeductions: number;
  extraLines: ExitExtraLine[];
  extraTotal: number;
  peintureOverflow: number;
  utilities: { type: "sbee" | "soneb"; unpaid: number; deposit: number; excess: number }[];
  grossDue: number;
  totalDeductions: number;
  netRefund: number;
  /** Reste dû par le locataire quand ses dettes dépassent la caution. */
  shortfall: number;
};

/** Circuit de validation DG / décaissement (migration 139, demande utilisateur 2026-11-03). */
export type ReviewStatus = "draft" | "submitted" | "rejected" | "validated";
export type PayoutStatus = "not_applicable" | "pending" | "paid";
export type PayoutDirection = "refund_to_tenant" | "collect_from_tenant" | null;

/** Acteur d'une entrée de `reviewHistory` — forme un peu plus pauvre que `Actor` (pas de `roleLabel`, rôle brut). */
export type ReviewHistoryActor = { name: string; role: "dg" | "comptable" | "agent" | null } | null;

/** Journal en ajout seul (`services/moveOutReport.js` `appendReviewHistory`) — un type d'entrée par étape du circuit. */
export type ReviewHistoryEntry = {
  at: string;
  type: "submitted" | "edited" | "rejected" | "validated" | "tenant_paid" | "balance_collected" | "repair_fee_charged";
  by: ReviewHistoryActor;
  note?: string | null;
  changedFields?: string[];
  amount?: number;
  method?: string;
};

export type MoveOutReport = InspectionReport & {
  extraLines: ExitExtraLine[];
  rentOwedAmount: number;
  balanceDueAmount: number;
  balanceResolution: BalanceResolution | null;
  balancePaymentMethod: string | null;
  balanceNote: string | null;
  otherDeductionsAmount: number;
  otherDeductionsNote: string | null;
  /** Retenue sur la caution peinture (étape 43) — distincte de la caution de loyer ci-dessus. */
  peintureDeductionAmount: number;
  peintureDeductionNote: string | null;
  /** Arriérés de loyer réglés par la caution à la sortie (demande utilisateur, 2026-10-18) — déjà
   * inclus dans `totalDeductions`/`netRefund`, affiché à part pour la transparence. */
  rentArrearsAmount: number;
  depositAmount: number;
  totalDeductions: number;
  netRefund: number;
  /** Bug corrigé (étape 48) : stocké et exigé depuis toujours, jamais renvoyé jusqu'ici. */
  refundPaymentMethod: PaymentMethod | null;
  glRegularizedAt: string | null;
  glRegularizedBy: Actor;
  // Circuit de validation DG (demande utilisateur, 2026-11-03) — toujours 'validated' pour un PV
  // saisi directement par le DG (pas de circuit de revue pour lui-même).
  reviewStatus: ReviewStatus;
  submittedAt: string | null;
  submittedBy: Actor;
  reviewedAt: string | null;
  reviewedBy: Actor;
  reviewNote: string | null;
  reviewHistory: ReviewHistoryEntry[];
  // Décaissement réel (distinct du simple choix de méthode ci-dessus, voir migration 139).
  payoutStatus: PayoutStatus;
  payoutDirection: PayoutDirection;
  payoutAmount: number | null;
  payoutMethod: PaymentMethod | null;
  payoutPaidAt: string | null;
  payoutPaidBy: Actor;
  // Frais de gestion de la réparation prélevés par le cabinet sur le solde propriétaire.
  repairFeeAmount: number | null;
  repairFeeNote: string | null;
  repairFeeChargedAt: string | null;
  repairFeeChargedBy: Actor;
  // Archivage manuel du locataire sortant (migration 140, demande utilisateur 2026-11-03) — vit sur le
  // bail, jamais automatique : tant que `leaseArchivedAt` est null, le locataire reste dans la boîte
  // « État des lieux » et n'apparaît pas dans l'onglet Archives.
  leaseArchivedAt: string | null;
  leaseArchivedBy: Actor;
};

/** Règlement (total ou partiel) des impayés existants d'un bail à l'entrée. */
export type OpeningDebtPayment = {
  id: number;
  amount: number;
  paymentMethod: PaymentMethod;
  paymentMethodLabel: string;
  paidAt: string;
  notes: string | null;
  recordedBy: Actor;
};

/**
 * Détail des impayés à l'entrée par type + mois (demande utilisateur, 2026-11-12) — voir
 * `lease_opening_debt_items` (backend). `periodMonth` au format AAAA-MM, dans les 12 derniers mois.
 */
export type OpeningDebtType = "loyer" | "sbee" | "soneb" | "poubelle" | "autre";
export const OPENING_DEBT_TYPE_LABELS: Record<OpeningDebtType, string> = {
  loyer: "Loyer",
  sbee: "Facture SBEE (électricité)",
  soneb: "Facture SONEB (eau)",
  poubelle: "Frais de poubelle",
  autre: "Autres",
};
/** Même ordre que `OPENING_DEBT_TYPES` (backend, constants/openingDebt.js). */
export const OPENING_DEBT_TYPES: OpeningDebtType[] = ["loyer", "sbee", "soneb", "poubelle", "autre"];
/** Fenêtre de sélection des mois — même valeur que `OPENING_DEBT_MONTHS_BACK` (backend). */
export const OPENING_DEBT_MONTHS_BACK = 12;
export type OpeningDebtItemInput = {
  debtType: OpeningDebtType;
  periodMonth: string;
  label?: string;
  amount: number;
};
export type OpeningDebtItem = {
  id: number;
  debtType: OpeningDebtType;
  periodMonth: string;
  label: string | null;
  amount: number;
  paid: number;
  remaining: number;
  status: "payee" | "partiellement_payee" | "impayee";
};

/** Cautions supplémentaires (étape 43) — SBEE/SONEB (garantie contre les impayés de charges) et peinture. */
export type AdditionalDepositType = "sbee" | "soneb" | "peinture";
export type AdditionalDeposit = {
  type: AdditionalDepositType;
  typeLabel: string;
  amount: number;
  /** Remboursable ou non (demande utilisateur, 2026-11-12) — si false, jamais rendue, acquise au propriétaire d'office. */
  refundable: boolean;
  status: "held" | "returned";
  receivedAt: string | null;
  receivedMethod: PaymentMethod | null;
  returnedAt: string | null;
  returnedAmount: number | null;
  returnedMethod: PaymentMethod | null;
  deductionAmount: number;
  deductionNote: string | null;
};

export type Lease = {
  id: number;
  monthlyRent: number;
  depositAmount: number;
  depositStatus: "held" | "returned";
  /** Remboursable ou non (demande utilisateur, 2026-11-12) — si false, jamais rendue, acquise au propriétaire d'office. */
  depositRefundable: boolean;
  /** Impayés déclarés à la création du bail (locataire déjà en place avant Africa Immo Management), 0 si aucun. */
  openingDebtAmount: number;
  // Paid/remaining/payments : uniquement renvoyés par GET /api/renters/:id
  // (fiche détaillée) — absents de la liste (GET /api/renters), qui n'en a
  // pas besoin.
  openingDebtPaid?: number;
  openingDebtRemaining?: number;
  openingDebtPayments?: OpeningDebtPayment[];
  /** Déclaré à jour (aucun impayé) au moment de l'enregistrement — voir `computeArrears` (backend). */
  upToDateAtOnboarding: boolean;
  /** Frais d'agence pris directement au locataire à l'entrée — 100 % produit du cabinet, jamais compté dans la recette du propriétaire, 0 si aucun. */
  entryFeeAmount: number;
  entryFeeReceivedAt: string | null;
  entryFeeReceivedMethod: PaymentMethod | null;
  /** Prorata d'entrée (étape 42) — appartient au propriétaire (compte séquestre), distinct des frais d'agence ci-dessus (100 % cabinet). */
  entryProration: "aucun" | "prorata";
  /** Ce que la formule du serveur avait proposé, et si quelqu'un l'a remplacé (2026-12-12). */
  entryProrataComputedAmount: number;
  entryProrataOverridden: boolean;
  entryProrataAmount: number;
  entryProrataDays: number | null;
  entryProrataDueDate: string | null;
  entryProrataReceivedAt: string | null;
  entryProrataReceivedMethod: PaymentMethod | null;
  /** Cautions supplémentaires (étape 43) — uniquement les types activés par l'entreprise et effectivement demandés à ce bail. */
  additionalDeposits: AdditionalDeposit[];
  /** Reçu d'entrée (caution/frais d'agence/cautions supplémentaires/prorata) — `null` si rien n'a été payé à la signature. */
  entryReceiptNumber: string | null;
  /** Jour d'échéance (1-28) — bail calendaire uniquement, `null` sinon (voir `rentDueOffsetDays`). */
  rentDueDay: number | null;
  /** Bail non-calendaire : jours après le début de la période où le loyer est dû, `null` sinon. */
  rentDueOffsetDays: number | null;
  rentTiming: RentTiming;
  startDate: string;
  endDate: string | null;
  status: "active" | "ended";
  /** Archivage du locataire sortant (migration 140) — `null` tant que non archivé. Un bail archivé
   * reste consultable en détail mais plus aucune action n'y est permise (voir `LeaseCard` { readOnly }). */
  archivedAt: string | null;
  unit: LeaseUnit;
  payments: Payment[];
  arrears: Arrears | null;
  /** Frise des 12 mois : uniquement renvoyée par GET /api/renters/:id (bail actif) — la liste la porte au niveau de l'élément. */
  rentStrip?: RentStripMonth[] | null;
  /** Montant en FCFA de loyer en retard (bail actif uniquement, 0 sinon) — voir `UnpaidSummary`. */
  rentOwed?: number;
  /** Charges SONEB/SBEE non soldées de ce bail (bail actif uniquement, zéros sinon). */
  unpaidCharges?: { unpaidCount: number; totalDue: number };
  moveInReport: MoveInReport | null;
  moveOutReport: MoveOutReport | null;
  createdBy: Actor;
  createdAt: string;
};

export type Renter = {
  id: number;
  firstName: string;
  lastName: string;
  phone: string;
  email: string | null;
  profession: string | null;
  notes: string | null;
  /** Contact d'un proche (personne à prévenir) — facultatif (demande utilisateur, 2026-11-05). */
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  notesUpdatedBy: Actor;
  notesUpdatedAt: string | null;
  createdBy: Actor;
  createdAt: string;
  /** Un lien de portail a déjà été généré pour ce locataire (jamais le token lui-même). */
  hasPortalLink: boolean;
  portalLinkCreatedAt: string | null;
};

/** Dernier bail TERMINÉ (demande utilisateur, 2026-10-18) — `null` tant qu'un bail est actif, sinon le plus récent déjà terminé. */
export type LastEndedLease = {
  unitCode: string;
  designationLabel: string;
  ownerName: string;
  address: string | null;
  monthlyRent: number;
  endDate: string | null;
};

export type RenterListItem = Renter & {
  activeLease: Lease | null;
  arrears: Arrears | null;
  rentStrip: RentStripMonth[] | null;
  lastEndedLease: LastEndedLease | null;
};

export function listRenters(accessToken: string) {
  return apiFetch<{ renters: RenterListItem[] }>("/api/renters", { accessToken });
}

/**
 * Total des impayés du bail actif (demande utilisateur, 2026-11-10) : loyer en retard + dette initiale
 * non soldée + charges SONEB/SBEE impayées. `null` sans bail actif (rien à devoir au jour le jour).
 */
export type UnpaidSummary = {
  rentOwed: number;
  openingDebtRemaining: number;
  /** Pénalités de retard non soldées — comptées dans `total` depuis l'audit du 2026-12-09. */
  lateFeesRemaining: number;
  chargesCount: number;
  chargesTotal: number;
  total: number;
};

export function getRenter(accessToken: string, id: number) {
  // `canSeeFinancials` (audit du 2026-10-23) : faux pour un employé sans permission `locataires`/
  // `comptabilite` — chaque `lease.payments`/`openingDebtPayments`/`additionalDeposits` est alors déjà
  // vide côté serveur (jamais besoin de filtrer soi-même côté client).
  return apiFetch<{ renter: Renter; canSeeFinancials: boolean; leases: Lease[]; unpaidSummary: UnpaidSummary | null }>(
    `/api/renters/${id}`,
    { accessToken },
  );
}

export type CreateRenterInput = {
  firstName: string;
  lastName: string;
  phone: string;
  email?: string;
  profession?: string;
  notes?: string;
  /** Contact d'un proche (personne à prévenir) — facultatif (demande utilisateur, 2026-11-05). */
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  unitId: number;
  // Loyer optionnel : reprend celui de l'unité si omis.
  monthlyRent?: number;
  depositAmount: number;
  // Requis côté serveur seulement si depositAmount > 0 (voir routes/renters.js
  // `recordDepositReceived`) — génère la contrepartie comptable de la caution.
  depositPaymentMethod?: PaymentMethod;
  // Défaut : startDate si omis (la caution est presque toujours encaissée le
  // jour de la signature du bail).
  depositPaidAt?: string;
  /** Remboursable ou non (demande utilisateur, 2026-11-12) — par défaut true (comportement historique). Sans effet si depositAmount est 0. */
  depositRefundable?: boolean;
  /** Frais d'agence pris directement au locataire à l'entrée — 100 % produit du cabinet, jamais reversé au propriétaire. */
  entryFeeAmount?: number;
  // Requis côté serveur seulement si entryFeeAmount > 0 (voir routes/renters.js
  // `recordEntryFeeReceived`) — génère la contrepartie comptable (706).
  entryFeePaymentMethod?: PaymentMethod;
  entryFeePaidAt?: string;
  /**
   * Prorata d'entrée (étape 42) : 'aucun' (rien facturé, comportement historique) ou 'prorata' (jours
   * occupés avant la première échéance normale, appartient au propriétaire). Optionnel — si omis, le
   * serveur retombe sur le réglage par défaut de l'entreprise. Le MONTANT n'est jamais envoyé ici : il
   * est toujours recalculé par le serveur à partir de `startDate`/`monthlyRent`/`rentDueDay`.
   */
  entryProration?: "aucun" | "prorata";
  /** Remplace le prorata calculé par le montant convenu. Omis → le serveur applique son calcul. */
  entryProrataAmount?: number;
  // Requis côté serveur seulement si le prorata calculé est > 0 (voir routes/renters.js `recordEntryProrataReceived`).
  entryProrataPaymentMethod?: PaymentMethod;
  entryProrataPaidAt?: string;
  /** Bail calendaire (tenant resté en rythme "calendaire", le seul cas aujourd'hui exposé à l'écran). */
  rentDueDay?: number;
  /**
   * Étape 2b/5 : bail créé sous un tenant non-calendaire ("jour_fixe"/"libre") — jours après le début
   * de la période où le loyer est dû, à la place de `rentDueDay`. Exactement un des deux doit être
   * fourni (voir `components/renters/rent-due-field.tsx`, qui choisit lequel selon le rythme réel du
   * tenant).
   */
  rentDueOffsetDays?: number;
  /** Optionnel — si omis, le serveur retombe sur le réglage par défaut de l'entreprise (Paramètres). */
  rentTiming?: RentTiming;
  startDate: string;
  /**
   * Onboarding d'un locataire déjà en place : impayés déjà dus avant Africa Immo Management, 0 si
   * aucun. Ignoré si `openingDebtItems` est fourni (le serveur recalcule alors ce montant comme la
   * somme des postes ci-dessous — ne jamais envoyer les deux comme des sources indépendantes).
   */
  openingDebtAmount?: number;
  /**
   * Détail par type + mois (demande utilisateur, 2026-11-12) — remplace `openingDebtAmount` quand
   * fourni. Le serveur recalcule toujours `openingDebtAmount` = somme de ces postes.
   */
  openingDebtItems?: OpeningDebtItemInput[];
  /** Onboarding : locataire déjà en place mais SANS aucun impayé — évite un faux retard depuis une date d'entrée ancienne. */
  upToDateAtOnboarding?: boolean;
  /**
   * Cautions supplémentaires (étape 43) — un type non activé par l'entreprise envoyé quand même est
   * simplement ignoré côté serveur. Mode de règlement requis seulement si le montant est > 0.
   */
  additionalDeposits?: Partial<
    Record<AdditionalDepositType, { amount: number; paymentMethod?: PaymentMethod; paidAt?: string; refundable?: boolean }>
  >;
};

/** Créé à la signature du bail dès que caution/frais d'agence/cautions supplémentaires/prorata ont réellement été payés — `null` si rien n'a été payé ce jour-là. */
export type EntryReceiptRef = { id: number; number: string } | null;

export function createRenter(accessToken: string, input: CreateRenterInput) {
  // Le lien du portail locataire est généré automatiquement à la création
  // (étape 13, idée n°2) — renvoyé une seule fois ici, comme un mot de passe
  // temporaire ; il faudra passer par `generatePortalLink` (régénérer) pour
  // en obtenir un nouveau si celui-ci est perdu.
  return apiFetch<{
    renterId: number;
    leaseId: number;
    unitId: number;
    entryProrata: { proration: "aucun" | "prorata"; amount: number; days: number; dueDate: string };
    additionalDeposits: AdditionalDeposit[];
    entryReceipt: EntryReceiptRef;
    portalLink: { token: string; path: string };
  }>(
    "/api/renters",
    {
      method: "POST",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

export type UpdateRenterInput = Partial<{
  firstName: string;
  lastName: string;
  email: string | null;
  profession: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
}>;

export function updateRenter(accessToken: string, id: number, input: UpdateRenterInput) {
  return apiFetch<{ renter: Renter }>(`/api/renters/${id}`, {
    method: "PATCH",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

/**
 * Note interne libre sur la situation du locataire — endpoint séparé de `updateRenter`
 * (identité) et volontairement ouvert à tout employé authentifié (comptable, agent),
 * pas seulement à qui a le droit de modifier la fiche (demande explicite de l'utilisateur).
 */
export function updateRenterNotes(accessToken: string, id: number, notes: string | null) {
  return apiFetch<{ renter: Renter }>(`/api/renters/${id}/notes`, {
    method: "PATCH",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notes }),
  });
}

export type CreateLeaseInput = Omit<
  CreateRenterInput,
  "firstName" | "lastName" | "phone" | "email" | "profession" | "notes"
>;

export function createLease(accessToken: string, renterId: number, input: CreateLeaseInput) {
  return apiFetch<{
    leaseId: number;
    unitId: number;
    entryProrata: { proration: "aucun" | "prorata"; amount: number; days: number; dueDate: string };
    additionalDeposits: AdditionalDeposit[];
    entryReceipt: EntryReceiptRef;
  }>(`/api/renters/${renterId}/leases`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function endLease(accessToken: string, leaseId: number, endDate: string) {
  return apiFetch<void>(`/api/leases/${leaseId}`, {
    method: "PATCH",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endDate }),
  });
}

export type CreatePaymentInput = {
  /** Facultatif : par défaut le serveur part du prochain mois dû. */
  coversMonth?: string;
  /** Peut couvrir plusieurs mois : le serveur répartit (mois entiers + reste partiel). */
  amount: number;
  paymentMethod: PaymentMethod;
  paidAt: string;
  notes?: string;
  /** Clé d'idempotence de CET envoi (voir `newIdempotencyKey`) : un rejeu avec la même clé n'enregistre rien de plus. */
  idempotencyKey?: string;
};

/** Une écriture créée par un paiement (un mois de loyer, une quittance). */
export type PaymentSplit = {
  paymentId: number;
  coversMonth: string;
  amount: number;
  isPartial: boolean;
  receipt: { id: number; number: string };
};

export type CreatePaymentResult =
  | {
      queued: false;
      monthsCovered: number;
      fullMonths: number;
      partialAmount: number;
      payments: PaymentSplit[];
      /** Compat : premier paiement. */
      paymentId: number;
      receipt: { id: number; number: string };
    }
  | { queued: true; monthsCovered: null; payments: null; paymentId: null; receipt: null };

/**
 * Enregistrer un paiement de loyer — l'une des deux actions autorisées
 * hors-ligne (étape 11, liste blanche explicite) : sans réseau, l'action est
 * mise en file (IndexedDB) au lieu d'échouer, et rejouée automatiquement au
 * retour de la connexion. Aucun ID/numéro de quittance réel tant que ce
 * n'est pas synchronisé — l'appelant doit vérifier `queued` et ne jamais
 * tenter d'ouvrir une quittance PDF pour un paiement encore en attente.
 */
export async function createPayment(
  accessToken: string,
  leaseId: number,
  input: CreatePaymentInput,
): Promise<CreatePaymentResult> {
  const path = `/api/leases/${leaseId}/payments`;
  try {
    const result = await apiFetch<{
      paymentId: number;
      receipt: { id: number; number: string };
      monthsCovered: number;
      fullMonths: number;
      partialAmount: number;
      payments: PaymentSplit[];
    }>(path, {
      method: "POST",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return { queued: false, ...result };
  } catch (err) {
    const { isNetworkError, enqueueMutation } = await import("@/lib/offline/queue");
    if (isNetworkError(err)) {
      const body: Record<string, unknown> = {
        amount: input.amount,
        paymentMethod: input.paymentMethod,
        paidAt: input.paidAt,
      };
      if (input.coversMonth) body.coversMonth = input.coversMonth;
      if (input.notes) body.notes = input.notes;
      // La MÊME clé suit le paiement dans la file : si la réponse s'était perdue alors que le serveur
      // l'avait enregistré, le rejeu ne le double pas.
      if (input.idempotencyKey) body.idempotencyKey = input.idempotencyKey;
      await enqueueMutation({
        kind: "rent_payment",
        method: "POST",
        path,
        body,
        summary: `Paiement loyer — ${input.amount} FCFA`,
      });
      return { queued: true, monthsCovered: null, payments: null, paymentId: null, receipt: null };
    }
    throw err;
  }
}

export function receiptPdfPath(leaseId: number, paymentId: number) {
  return `/api/leases/${leaseId}/payments/${paymentId}/receipt.pdf`;
}

/** Reçu d'entrée (caution, frais d'agence, cautions supplémentaires, prorata) — créé à la signature du bail. */
export function entryReceiptPdfPath(leaseId: number) {
  return `/api/leases/${leaseId}/entry-receipt.pdf`;
}

export type LateFee = {
  id: number;
  amount: number;
  appliedAt: string;
  reason: string | null;
  appliedBy: Actor;
  createdAt: string;
  /** Suivi de règlement (étape 44bis) — une pénalité peut être réglée totalement ou partiellement. */
  paid: number;
  remaining: number;
  status: "impayee" | "partielle" | "payee";
};

export function listLateFees(accessToken: string, leaseId: number) {
  return apiFetch<{ lateFees: LateFee[] }>(`/api/leases/${leaseId}/late-fees`, { accessToken });
}

/** Montant toujours saisi à la main — jamais un barème automatique. */
export function applyLateFee(
  accessToken: string,
  leaseId: number,
  input: { amount: number; appliedAt: string; reason?: string; idempotencyKey?: string },
) {
  return apiFetch<{ lateFeeId: number }>(`/api/leases/${leaseId}/late-fees`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

/** Règle (total ou partiel) une pénalité de retard déjà appliquée (étape 44bis). */
export function payLateFee(
  accessToken: string,
  leaseId: number,
  lateFeeId: number,
  input: { amount: number; paymentMethod: PaymentMethod; paidAt: string; notes?: string; idempotencyKey?: string },
) {
  return apiFetch<{ paymentId: number; remaining: number }>(`/api/leases/${leaseId}/late-fees/${lateFeeId}/payments`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}


/** Détail des impayés à l'entrée par type + mois — vide si ce bail n'a pas été créé avec ce détail. */
export function getOpeningDebtItems(accessToken: string, leaseId: number) {
  return apiFetch<{ items: OpeningDebtItem[] }>(`/api/leases/${leaseId}/opening-debt/items`, { accessToken });
}

/** Règle (total ou partiel) UN poste précis du détail des impayés à l'entrée. */
export function payOpeningDebtItem(
  accessToken: string,
  leaseId: number,
  itemId: number,
  input: { amount: number; paymentMethod: PaymentMethod; paidAt: string; notes?: string; idempotencyKey?: string },
) {
  return apiFetch<{ paymentId: number; itemRemaining: number; leaseRemaining: number }>(
    `/api/leases/${leaseId}/opening-debt/items/${itemId}/payments`,
    {
      method: "POST",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

/** Historique des soldes figés à chaque clôture de mois (audit) pour un bail. */
export type LeaseBalanceSnapshot = { period: string; amountDue: number; createdAt: string };

export function getLeaseBalanceSnapshots(accessToken: string, leaseId: number) {
  return apiFetch<{ snapshots: LeaseBalanceSnapshot[] }>(`/api/leases/${leaseId}/balance-snapshots`, { accessToken });
}


/**
 * Lien de partage direct de cette quittance (envoi automatique par WhatsApp
 * juste après le paiement — un lien `wa.me` ne peut préremplir qu'un texte,
 * jamais joindre un fichier). Idempotent côté serveur : rappeler cette
 * fonction pour la même quittance renvoie toujours le même token.
 */
export function generateReceiptShareLink(accessToken: string, leaseId: number, paymentId: number) {
  return apiFetch<{ token: string }>(`/api/leases/${leaseId}/payments/${paymentId}/receipt-link`, {
    method: "POST",
    accessToken,
  });
}

/** URL publique (sans auth) qui sert directement le PDF — voir `generateReceiptShareLink`. */
export function receiptShareUrl(token: string) {
  return `${API_URL}/api/recu/${token}`;
}

// Contrat de bail (étape 46) — remplace l'ancienne attestation de loyer. Document structuré par
// articles, calculés depuis les données du bail (jamais saisis à la main, seules les conditions
// particulières le sont), signé par les deux parties. Même cycle brouillon → finalisation que les
// états des lieux.
export type AdditionalDepositSummary = { type: AdditionalDepositType; typeLabel: string; amount: number };
export type LeaseContractData = {
  renter: { firstName: string; lastName: string; phone: string };
  owner: { name: string; phone: string; address: string | null };
  property: { code: string; address: string | null; typeLabel: string };
  unit: { code: string; designationLabel: string; furnished: boolean; sonebMeterNumber: string | null; sbeeMeterNumber: string | null };
  lease: {
    startDate: string;
    monthlyRent: number;
    rentDueDay: number | null;
    rentDueOffsetDays: number | null;
    rentTiming: RentTiming;
    rentTimingLabel: string;
    depositAmount: number;
    entryFeeAmount: number;
  };
  additionalDeposits: AdditionalDepositSummary[];
  particularConditions: string | null;
  /** Texte des articles (hors « Conditions particulières »), rendu depuis le modèle de l'entreprise — voir Paramètres. */
  renderedText: string;
};
export type LeaseContract = {
  id: number;
  status: "draft" | "finalized";
  particularConditions: string | null;
  finalizedAt: string | null;
  finalizedBy: Actor | null;
  createdBy: Actor;
  createdAt: string;
};

export function getContract(accessToken: string, leaseId: number) {
  return apiFetch<{ contract: LeaseContract | null; preview: LeaseContractData }>(`/api/leases/${leaseId}/contract`, {
    accessToken,
  });
}

export function startContract(accessToken: string, leaseId: number) {
  return apiFetch<{ contract: LeaseContract; preview: LeaseContractData }>(`/api/leases/${leaseId}/contract`, {
    method: "POST",
    accessToken,
  });
}

export function updateContract(accessToken: string, leaseId: number, particularConditions: string) {
  return apiFetch<{ contract: LeaseContract; preview: LeaseContractData }>(`/api/leases/${leaseId}/contract`, {
    method: "PATCH",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ particularConditions }),
  });
}

/** Plus de signatures à fournir (demande utilisateur, 2026-11-02) : le serveur refuse lui-même si le
 * DG n'a pas de cachet téléversé (Mon compte) — c'est ce cachet, et lui seul, qui signe le contrat. */
export function finalizeContract(accessToken: string, leaseId: number) {
  return apiFetch<{ contract: LeaseContract; preview: LeaseContractData }>(`/api/leases/${leaseId}/contract/finalize`, {
    method: "POST",
    accessToken,
  });
}

export function contractPdfPath(leaseId: number) {
  return `/api/leases/${leaseId}/contract.pdf`;
}

// État des lieux (étape 13, idée n°9 : refonte par zones) — cycle
// brouillon → finalisation, partagé entre entrée et sortie (le chemin
// `${kind}-report` change, la forme de la fiche est identique).
export type InspectionReportKind = "move-in" | "move-out";

function inspectionReportPath(kind: InspectionReportKind, leaseId: number) {
  return `/api/leases/${leaseId}/${kind}-report`;
}

export function getMoveInReport(accessToken: string, leaseId: number) {
  return apiFetch<{ report: MoveInReport | null }>(inspectionReportPath("move-in", leaseId), { accessToken });
}

/** Démarre le brouillon (zones/éléments standards) — une fois par bail. */
export function startMoveInReport(accessToken: string, leaseId: number, conductedAt?: string) {
  return apiFetch<{ report: MoveInReport }>(inspectionReportPath("move-in", leaseId), {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conductedAt }),
  });
}

export type UpdateInspectionDraftInput = {
  conductedAt?: string;
  zones: InspectionZone[];
  generalNotes?: string;
};

export function updateMoveInReport(accessToken: string, leaseId: number, input: UpdateInspectionDraftInput) {
  return apiFetch<{ report: MoveInReport }>(inspectionReportPath("move-in", leaseId), {
    method: "PATCH",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function finalizeMoveInReport(accessToken: string, leaseId: number, tenantReserves?: string) {
  return apiFetch<{ report: MoveInReport }>(`${inspectionReportPath("move-in", leaseId)}/finalize`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenantReserves }),
  });
}

/** Réouverture d'une fiche finalisée (étape 48, DG uniquement) — motif obligatoire, tracé au journal d'activité. */
export function reopenMoveInReport(accessToken: string, leaseId: number, reason: string) {
  return apiFetch<{ report: MoveInReport }>(`${inspectionReportPath("move-in", leaseId)}/reopen`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });
}

export function moveInReportPdfPath(leaseId: number) {
  return `/api/leases/${leaseId}/move-in-report.pdf`;
}

export function getMoveOutReport(accessToken: string, leaseId: number) {
  return apiFetch<{ report: MoveOutReport | null; arrears: Arrears | null; additionalDeposits: AdditionalDeposit[]; statement: MoveOutStatement | null }>(
    inspectionReportPath("move-out", leaseId),
    { accessToken },
  );
}

/** Démarre le brouillon, amorcé depuis la fiche d'entrée si elle existe (comparaison automatique). */
export function startMoveOutReport(accessToken: string, leaseId: number, conductedAt?: string) {
  return apiFetch<{ report: MoveOutReport }>(inspectionReportPath("move-out", leaseId), {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conductedAt }),
  });
}

export type UpdateMoveOutDraftInput = UpdateInspectionDraftInput & {
  extraLines?: ExitExtraLine[];
  otherDeductionsAmount?: number;
  otherDeductionsNote?: string;
  /** Retenue sur la caution peinture (étape 43) — plafonnée à SA PROPRE caution, jamais mêlée à `otherDeductionsAmount`. */
  peintureDeductionAmount?: number;
  peintureDeductionNote?: string;
};

export function updateMoveOutReport(accessToken: string, leaseId: number, input: UpdateMoveOutDraftInput) {
  return apiFetch<{ report: MoveOutReport; additionalDeposits: AdditionalDeposit[]; statement: MoveOutStatement }>(
    inspectionReportPath("move-out", leaseId),
    {
      method: "PATCH",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

/**
 * `refundPaymentMethod` : requis côté serveur seulement s'il reste
 * effectivement quelque chose à reverser (`netRefund > 0`) — génère la
 * contrepartie comptable de la restitution (voir routes/leases.js).
 * `additionalDepositRefundMethods` : un mode par caution supplémentaire encore détenue (étape 43),
 * requis côté serveur seulement pour celles dont il reste effectivement une part à rendre.
 */
export function finalizeMoveOutReport(
  accessToken: string,
  leaseId: number,
  refundPaymentMethod?: PaymentMethod,
  additionalDepositRefundMethods?: Partial<Record<AdditionalDepositType, PaymentMethod>>,
  tenantReserves?: string,
  balance?: { resolution: BalanceResolution; paymentMethod?: string; note?: string },
) {
  return apiFetch<{ report: MoveOutReport; depositAccountingNote: string | null; additionalDeposits: AdditionalDeposit[] }>(
    `${inspectionReportPath("move-out", leaseId)}/finalize`,
    {
      method: "POST",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        refundPaymentMethod,
        refundMethodSbee: additionalDepositRefundMethods?.sbee,
        refundMethodSoneb: additionalDepositRefundMethods?.soneb,
        refundMethodPeinture: additionalDepositRefundMethods?.peinture,
        tenantReserves,
        balanceResolution: balance?.resolution,
        balancePaymentMethod: balance?.paymentMethod,
        balanceNote: balance?.note,
      }),
    },
  );
}

/** Réouverture (étape 48) — voir `reopenMoveInReport` ci-dessus, même principe, mais ne défait
 * jamais les effets déjà survenus (bail terminé, unité libérée, cautions réglées) — seul le
 * contenu de la fiche redevient modifiable (voir routes/leases.js). */
export function reopenMoveOutReport(accessToken: string, leaseId: number, reason: string) {
  return apiFetch<{ report: MoveOutReport; additionalDeposits: AdditionalDeposit[] }>(
    `${inspectionReportPath("move-out", leaseId)}/reopen`,
    { method: "POST", accessToken, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }) },
  );
}

/**
 * Soumet le PV pour validation DG (demande utilisateur, 2026-11-03) — un employé (pas le DG lui-même)
 * soumet son PV au lieu de le finaliser directement. Peut être resoumis après un rejet.
 */
export function submitMoveOutReport(accessToken: string, leaseId: number) {
  return apiFetch<{ report: MoveOutReport }>(`${inspectionReportPath("move-out", leaseId)}/submit`, {
    method: "POST",
    accessToken,
  });
}

/** Rejette un PV soumis (DG uniquement) — note obligatoire, le PV repasse en brouillon modifiable. */
export function rejectMoveOutReview(accessToken: string, leaseId: number, note: string) {
  return apiFetch<{ report: MoveOutReport }>(`${inspectionReportPath("move-out", leaseId)}/reject`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note }),
  });
}

/** Mode de règlement du décaissement/encaissement manuel — même liste que `REFUND_PAYMENT_METHODS` (shared.tsx). */
export type ManualPayoutMethod = "especes" | "mobile_money" | "virement" | "cheque";

/**
 * Décaissement MANUEL (sans FedaPay) de la restitution de caution avec retenue, ou encaissement du
 * complément dû par le locataire (même route, la direction est déjà figée sur le PV). DG ou comptable.
 */
export function recordTenantPayout(accessToken: string, leaseId: number, input: { method: ManualPayoutMethod; note?: string }) {
  return apiFetch<{ report: MoveOutReport }>(`${inspectionReportPath("move-out", leaseId)}/pay-tenant`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

/** Frais de service de l'agence pour la gestion d'une réparation, prélevés sur le solde propriétaire. */
export function chargeRepairFee(accessToken: string, leaseId: number, input: { amount: number; note?: string }) {
  return apiFetch<{ report: MoveOutReport }>(`${inspectionReportPath("move-out", leaseId)}/repair-fee`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

/**
 * Archivage manuel du locataire sortant (migration 140, demande utilisateur 2026-11-03 : « une fois le
 * paiement effectué on doit avoir un bouton archivé qui envoie directement le locataire dans
 * l'archive »). DG ou comptable. Exige un PV finalisé dont le décaissement n'est plus en attente.
 */
export function archiveMoveOutReport(accessToken: string, leaseId: number) {
  return apiFetch<{ report: MoveOutReport }>(`${inspectionReportPath("move-out", leaseId)}/archive`, {
    method: "POST",
    accessToken,
  });
}

/** Marque comme réglée (à la main, en comptabilité) une restitution de caution avec retenue. */
export function markMoveOutGlRegularized(accessToken: string, leaseId: number) {
  return apiFetch<{ report: MoveOutReport }>(`${inspectionReportPath("move-out", leaseId)}/gl-regularized`, {
    method: "POST",
    accessToken,
  });
}

/** Photo d'un élément (entrée ou sortie) — jusqu'à 3 par élément (étape 48), s'ajoute aux existantes. */
export function uploadInspectionItemPhoto(
  accessToken: string,
  kind: InspectionReportKind,
  leaseId: number,
  zoneKey: string,
  itemKey: string,
  photo: File,
) {
  const fd = new FormData();
  fd.append("photo", photo);
  return apiFetch<{ report: InspectionReport }>(
    `${inspectionReportPath(kind, leaseId)}/items/${zoneKey}/${itemKey}/photo`,
    { method: "POST", accessToken, body: fd },
  );
}

/** `photoIndex` : position dans `item.photoUrls` (0 à 2) — plus de photo unique implicite. */
export function deleteInspectionItemPhoto(
  accessToken: string,
  kind: InspectionReportKind,
  leaseId: number,
  zoneKey: string,
  itemKey: string,
  photoIndex: number,
) {
  return apiFetch<{ report: InspectionReport }>(
    `${inspectionReportPath(kind, leaseId)}/items/${zoneKey}/${itemKey}/photo/${photoIndex}`,
    { method: "DELETE", accessToken },
  );
}

export function moveOutReportPdfPath(leaseId: number) {
  return `/api/leases/${leaseId}/move-out-report.pdf`;
}

/**
 * Formulaire d'état des lieux VIERGE (entrée ou sortie), indépendant de tout bail — pour une saisie
 * manuelle sur le terrain quand la plateforme n'est pas utilisée directement (demande utilisateur,
 * 2026-11-03). Avant de le télécharger, l'utilisateur peut éditer la liste de pièces/éléments (ajouter,
 * retirer, renommer — demande utilisateur, 2026-11-03 : « il doit pouvoir éditer le formulaire, ajouter
 * d'autres choses s'il veut ») — jamais la grille figée du serveur. Voir `routes/inspectionTools.js`.
 */
export function getInspectionMasterZones(accessToken: string) {
  return apiFetch<{ zones: InspectionZone[] }>("/api/inspections/master-zones", { accessToken });
}

export function downloadInspectionBlankFormPdf(accessToken: string, kind: "entree" | "sortie", zones: InspectionZone[]) {
  return openAuthenticatedPdfViaPost("/api/inspections/blank-form.pdf", accessToken, { kind, zones });
}

/**
 * Boîte « État des lieux » (demande utilisateur, 2026-11-03 : « comme une boîte mail ») — tout état
 * des lieux en cours (entrée et sortie), pour tout le cabinet (scopé « Biens gérés » côté serveur pour
 * un employé restreint). Une sortie y reste jusqu'à son archivage manuel (`canArchive`).
 */
export type InProgressInspectionItem = {
  leaseId: number;
  renterId: number;
  kind: "move-in" | "move-out";
  renterName: string;
  unitCode: string;
  conductedAt: string;
  status: "draft" | "finalized";
  reviewStatus?: ReviewStatus;
  payoutStatus?: PayoutStatus;
  submittedAt?: string | null;
  finalizedAt?: string | null;
  canArchive: boolean;
};

export function getInProgressInspections(accessToken: string) {
  return apiFetch<{ items: InProgressInspectionItem[] }>("/api/inspections/in-progress", { accessToken });
}

/**
 * (Re)génère le lien du portail locataire (étape 12, idée n°2). Le token
 * n'est renvoyé qu'une seule fois ici, jamais stocké en clair côté serveur
 * (même principe que le mot de passe temporaire d'un employé) — régénérer
 * invalide l'ancien lien.
 */
export function generatePortalLink(accessToken: string, renterId: number) {
  return apiFetch<{ token: string; path: string }>(`/api/renters/${renterId}/portal-link`, {
    method: "POST",
    accessToken,
  });
}

/**
 * L'encaissement groupé (2026-12-09) : un locataire passe à la caisse et règle en une fois son
 * loyer, ses charges, ses pénalités et des frais divers.
 */
export type CollectionKind = "loyer" | "charge" | "penalite" | "dette" | "libre";

export type DueLine = {
  kind: CollectionKind;
  refId: number | null;
  label: string;
  detail: string | null;
  /** Ce qui reste dû sur cette pièce (0 pour un loyer à jour, qu'on peut régler d'avance). */
  remaining: number;
  /** Montant prérempli dans la caisse — le reste dû, ou un loyer mensuel pour une avance. */
  suggested: number;
  /**
   * Le loyer peut dépasser ce qui est dû : plusieurs mois réglés d'un coup, le serveur répartit et
   * sort une quittance par mois. Les autres pièces ont un montant fixe — le dépassement y serait
   * une faute de saisie.
   */
  allowsExcess: boolean;
};

export type LeaseDue = {
  leaseId: number;
  leaseStatus: string;
  monthlyRent: number | null;
  /**
   * Les natures que CET utilisateur a le droit d'encaisser — « loyers_encaisser » et
   * « charges_enregistrer » étant deux droits séparés. L'écran s'y fie pour proposer la ligne
   * libre, qui ne figure dans aucun dû puisqu'elle se saisit au guichet. Le serveur revérifie.
   */
  allowedKinds: CollectionKind[];
  lines: DueLine[];
};

export type CollectionInput = {
  paidAt: string;
  paymentMethod: PaymentMethod;
  notes?: string | null;
  idempotencyKey?: string;
  lines: {
    kind: CollectionKind; refId?: number | null; label?: string | null; amount: number;
    /** Moyen de cette ligne — absent, celui de l'encaissement s'applique. */
    paymentMethod?: PaymentMethod;
  }[];
};

export type CollectionResult = {
  recorded: {
    kind: CollectionKind; refId: number | null; label?: string | null; detail?: string | null; amount: number;
    paymentMethod?: PaymentMethod;
    /** Ligne de loyer : les mois couverts et les quittances générées (une par mois). */
    monthsCovered?: number | null;
    paymentIds?: number[];
    coversMonth?: string | null;
  }[];
  total: number;
  /** Vrai quand l'encaissement est parti dans la file hors ligne, pas encore enregistré au serveur. */
  queued?: boolean;
  /** Renseigné quand une ligne a échoué APRÈS que d'autres soient passées : il faut le dire. */
  failure: { line: { kind: CollectionKind; refId: number | null; label: string | null; amount: number }; message: string } | null;
};

export const getLeaseDue = (accessToken: string, leaseId: number) =>
  apiFetch<LeaseDue>(`/api/leases/${leaseId}/collection`, { accessToken });

/**
 * Encaissement groupé. Comme le paiement de loyer et le règlement de charge qu'il remplace, il sait
 * travailler hors ligne : sans réseau, il part dans la file (IndexedDB) et sera rejoué au retour de
 * la connexion. La clé d'idempotence voyage avec lui, donc un rejeu n'encaisse jamais deux fois.
 *
 * Ce qu'il faut savoir et dire à l'écran : rejoué plus tard, personne ne lit son compte rendu. Si
 * une ligne échoue à ce moment-là (période comptable fermée entre-temps, pièce déjà réglée par un
 * collègue), les lignes passées avant elle restent enregistrées et l'échec n'est visible qu'en
 * rouvrant la fiche. Hors ligne, on encaisse quand même — mais on le sait.
 */
export async function recordCollection(
  accessToken: string,
  leaseId: number,
  body: CollectionInput,
): Promise<CollectionResult> {
  const path = `/api/leases/${leaseId}/collection`;
  try {
    return await apiFetch<CollectionResult>(path, {
      method: "POST",
      accessToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const { isNetworkError, enqueueMutation } = await import("@/lib/offline/queue");
    if (isNetworkError(err)) {
      const total = body.lines.reduce((sum, l) => sum + l.amount, 0);
      await enqueueMutation({
        kind: "collection",
        method: "POST",
        path,
        body,
        summary: `Encaissement — ${total} FCFA (${body.lines.length} ligne${body.lines.length > 1 ? "s" : ""})`,
      });
      return { recorded: [], total, failure: null, queued: true };
    }
    throw err;
  }
}

export function collectionReceiptPath(leaseId: number) {
  return `/api/leases/${leaseId}/collection/receipt.pdf`;
}
