"use client";

import * as React from "react";
import { ApiError } from "@/lib/api/client";
import {
  createMeter,
  listParentMeters,
  PAYMENT_MODE_LABELS,
  UTILITY_LABELS,
  VARIANCE_BEARER_LABELS,
  VARIANCE_SPLIT_LABELS,
  type BillingOwner,
  type Meter,
  type MeterKind,
  type PaymentMode,
  type UtilityKind,
  type VarianceBearer,
  type VarianceSplit,
} from "@/lib/api/meters";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";
import { warnIfMeterNumberLengthUnusual } from "./shared";

/**
 * Charges locatives, étape 1/5 — formulaire de création d'une charge (spécification du 2026-12-07) :
 * « Un petit formulaire pose les questions dans cet ordre. Chaque réponse fait apparaître seulement
 * les champs utiles à la suite. » C'est pour cela que tout est en cascade plutôt qu'affiché d'un
 * bloc : l'agent ne voit jamais un champ qui ne le concerne pas encore.
 *
 * L'énergie décide de l'unité de mesure (kWh ou m³), le type décide de tout le reste : un compteur
 * demande qui paie la facture — c'est ce qui en fait un compteur « géré » ou « enregistré » —, un
 * décompteur demande son compteur parent et son prix unitaire, et ne pose aucune question de suivi
 * (il est toujours suivi par l'entreprise).
 */

const unitOfMeasure = (utilityType: UtilityKind) => (utilityType === "sbee" ? "kWh" : "m³");
const todayIso = () => new Date().toISOString().slice(0, 10);

function ChoiceRow<T extends string>({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string;
  value: T | null;
  options: { key: T; label: string; disabled?: boolean; title?: string }[];
  onChange: (key: T) => void;
  hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-label-sm text-ink">{label}</span>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => (
          <button
            key={o.key}
            type="button"
            disabled={o.disabled}
            title={o.title}
            onClick={() => onChange(o.key)}
            className={
              o.disabled
                ? "cursor-not-allowed rounded-full border border-border bg-surface-muted px-3 py-1.5 text-body-sm text-ink-muted line-through"
                : value === o.key
                  ? "rounded-full border border-primary bg-primary px-3 py-1.5 text-body-sm font-medium text-white"
                  : "rounded-full border border-border-strong bg-surface px-3 py-1.5 text-body-sm text-ink-soft hover:border-primary"
            }
          >
            {o.label}
          </button>
        ))}
      </div>
      {hint && <p className="text-body-xs text-ink-muted">{hint}</p>}
    </div>
  );
}

export function MeterForm({
  propertyId,
  unitId,
  unitLabel,
  takenUtilities = [],
  accessToken,
  onCreated,
  onCancel,
}: {
  propertyId: number;
  unitId: number | null;
  unitLabel?: string;
  /**
   * Énergies déjà occupées par un compteur en service sur cette unité. Une unité n'en porte qu'un
   * seul par énergie : on barre le choix d'emblée plutôt que de laisser remplir six étapes pour
   * refuser à l'envoi. Vide pour les parties communes du bien, où la règle ne s'applique pas.
   */
  takenUtilities?: UtilityKind[];
  accessToken: string | null;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [utilityType, setUtilityType] = React.useState<UtilityKind | null>(null);
  const [kind, setKind] = React.useState<MeterKind | null>(null);
  const [paymentMode, setPaymentMode] = React.useState<PaymentMode | null>(null);
  const [billingOwner, setBillingOwner] = React.useState<BillingOwner | null>(null);
  const [parentMeterId, setParentMeterId] = React.useState<number | null>(null);
  const [unitPrice, setUnitPrice] = React.useState("");
  const [meterNumber, setMeterNumber] = React.useState("");
  const [startIndex, setStartIndex] = React.useState("0");
  const [startIndexDate, setStartIndexDate] = React.useState(todayIso());
  const [varianceBearer, setVarianceBearer] = React.useState<VarianceBearer>("proprietaire");
  const [varianceSplit, setVarianceSplit] = React.useState<VarianceSplit>("prorata");
  const [parents, setParents] = React.useState<Meter[] | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Les compteurs auxquels se rattacher dépendent de l'énergie choisie : rechargés à chaque
  // changement, et seulement quand ils servent (création d'un décompteur).
  React.useEffect(() => {
    if (!accessToken || kind !== "decompteur" || !utilityType) return;
    setParents(null);
    setParentMeterId(null);
    listParentMeters(accessToken, propertyId, utilityType)
      .then((res) => setParents(res.meters))
      .catch(() => setParents([]));
  }, [accessToken, propertyId, utilityType, kind]);

  const isManaged = billingOwner === "entreprise";
  const parent = parents?.find((p) => p.id === parentMeterId) ?? null;

  // Chaque étape ne s'ouvre qu'une fois la précédente répondue.
  const showKind = utilityType !== null;
  const showMeterSetup = showKind && kind === "compteur" && paymentMode !== null && billingOwner !== null;
  const showSubMeterSetup = showKind && kind === "decompteur" && parentMeterId !== null;
  const canSubmit =
    (showMeterSetup || (showSubMeterSetup && Number(unitPrice) > 0)) && startIndexDate !== "" && !submitting;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!accessToken || !utilityType || !kind) return;
    setSubmitting(true);
    setError(null);
    try {
      await createMeter(accessToken, propertyId, {
        utilityType,
        kind,
        unitId,
        paymentMode: kind === "compteur" ? paymentMode : null,
        billingOwner: kind === "compteur" ? billingOwner : null,
        parentMeterId: kind === "decompteur" ? parentMeterId : null,
        unitPrice: kind === "decompteur" ? Number(unitPrice) : null,
        meterNumber: meterNumber.trim() || null,
        startIndex: Number(startIndex) || 0,
        startIndexDate,
        defaultVarianceBearer: kind === "compteur" && isManaged ? varianceBearer : null,
        defaultVarianceSplit: kind === "compteur" && isManaged ? varianceSplit : null,
      });
      if (meterNumber.trim()) warnIfMeterNumberLengthUnusual(toast, UTILITY_LABELS[utilityType], meterNumber);
      toast.success(kind === "compteur" ? "Compteur enregistré." : "Décompteur enregistré.");
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4 rounded-lg border border-border bg-surface-muted p-3.5">
      <p className="font-label-sm uppercase tracking-wider text-ink-muted">
        Ajouter une charge {unitLabel ? `— ${unitLabel}` : "— parties communes du bien"}
      </p>

      <ChoiceRow
        label="1. Énergie"
        value={utilityType}
        options={(["sbee", "soneb"] as const).map((key) => ({
          key,
          label: UTILITY_LABELS[key],
          disabled: takenUtilities.includes(key),
          title: takenUtilities.includes(key)
            ? `Cette unité a déjà un compteur ${UTILITY_LABELS[key].toLowerCase()} en service.`
            : undefined,
        }))}
        onChange={(key) => {
          setUtilityType(key);
          setKind(null);
        }}
        hint={utilityType ? `Les relevés et les prix seront exprimés en ${unitOfMeasure(utilityType)}.` : undefined}
      />

      {showKind && (
        <ChoiceRow
          label="2. Type"
          value={kind}
          options={[
            { key: "compteur" as const, label: "Compteur" },
            { key: "decompteur" as const, label: "Décompteur" },
          ]}
          onChange={(key) => {
            setKind(key);
            setPaymentMode(null);
            setBillingOwner(null);
          }}
          hint={
            kind === "decompteur"
              ? "Un décompteur mesure une partie de ce que consomme un compteur : il lui est toujours rattaché."
              : undefined
          }
        />
      )}

      {showKind && kind === "compteur" && (
        <>
          <ChoiceRow
            label="3. Mode"
            value={paymentMode}
            options={[
              { key: "carte" as const, label: PAYMENT_MODE_LABELS.carte },
              { key: "postpaye" as const, label: PAYMENT_MODE_LABELS.postpaye },
            ]}
            onChange={setPaymentMode}
          />
          {paymentMode && (
            <ChoiceRow
              label="4. Qui paie la facture ?"
              value={billingOwner}
              options={[
                { key: "entreprise" as const, label: "L'entreprise" },
                { key: "locataire" as const, label: "Le locataire" },
              ]}
              onChange={setBillingOwner}
              hint={
                billingOwner === "entreprise"
                  ? paymentMode === "carte"
                    ? "Compteur géré : vous enregistrerez les recharges, puis vous récupérerez l'argent chez les locataires."
                    : "Compteur géré : vous paierez la facture, puis vous récupérerez l'argent chez les locataires. Ces compteurs sont prioritaires."
                  : billingOwner === "locataire"
                    ? "Compteur enregistré : le locataire paie lui-même. Vous ferez seulement une vérification chaque mois."
                    : undefined
              }
            />
          )}
        </>
      )}

      {showKind && kind === "decompteur" && (
        <div className="flex flex-col gap-1.5">
          <span className="font-label-sm text-ink">3. Compteur parent</span>
          {parents === null && <p className="text-body-sm text-ink-muted">Chargement…</p>}
          {parents?.length === 0 && (
            <p className="rounded-lg border border-warning-border bg-warning-bg px-3 py-2.5 text-body-sm text-warning-fg">
              Ce bien n&apos;a encore aucun compteur {utilityType ? UTILITY_LABELS[utilityType].toLowerCase() : ""} :
              créez-le d&apos;abord, un décompteur ne peut pas exister sans compteur parent.
            </p>
          )}
          {parents && parents.length > 0 && (
            <>
              <select
                value={parentMeterId ?? ""}
                onChange={(e) => setParentMeterId(e.target.value ? Number(e.target.value) : null)}
                className="h-[38px] w-full rounded border border-border-strong bg-surface px-3 text-body-md text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <option value="">Choisir…</option>
                {parents.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.meterNumber || "Compteur sans numéro"}
                    {p.unitCode ? ` — ${p.unitCode}` : " — parties communes"}
                    {p.managed ? " (géré)" : " (enregistré)"}
                  </option>
                ))}
              </select>
              {parent && !parent.managed && (
                <p className="text-body-xs text-warning-fg">
                  Ce compteur est payé par le locataire : un décompteur se rattache normalement à un compteur
                  que l&apos;entreprise paie. Vérifiez que c&apos;est bien ce que vous voulez.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {showSubMeterSetup && (
        <Field label={`Prix unitaire (FCFA / ${unitOfMeasure(utilityType!)})`} htmlFor="meterUnitPrice" required>
          <Input
            id="meterUnitPrice"
            inputMode="decimal"
            value={unitPrice}
            onChange={(e) => setUnitPrice(e.target.value.replace(/[^\d.]/g, ""))}
            placeholder="Ex. 225"
          />
        </Field>
      )}

      {(showMeterSetup || showSubMeterSetup) && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Numéro" htmlFor="meterNumber">
              <Input
                id="meterNumber"
                value={meterNumber}
                onChange={(e) => setMeterNumber(e.target.value)}
                placeholder="Numéro inscrit sur l'appareil"
              />
            </Field>
            <Field label={`Index de départ (${unitOfMeasure(utilityType!)})`} htmlFor="meterStartIndex">
              <Input
                id="meterStartIndex"
                inputMode="decimal"
                value={startIndex}
                onChange={(e) => setStartIndex(e.target.value.replace(/[^\d.]/g, ""))}
              />
            </Field>
          </div>
          <Field label="Date de cet index" htmlFor="meterStartDate" required>
            <Input
              id="meterStartDate"
              type="date"
              value={startIndexDate}
              onChange={(e) => setStartIndexDate(e.target.value)}
            />
          </Field>
        </>
      )}

      {showMeterSetup && isManaged && (
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-3">
          <p className="text-body-xs text-ink-muted">
            Par défaut, quand la facture du compteur et le total facturé aux locataires ne tombent pas juste.
            Vous pourrez en changer chaque mois avant de valider.
          </p>
          <ChoiceRow
            label="Qui supporte l'écart"
            value={varianceBearer}
            options={[
              { key: "proprietaire" as const, label: VARIANCE_BEARER_LABELS.proprietaire },
              { key: "locataires" as const, label: VARIANCE_BEARER_LABELS.locataires },
            ]}
            onChange={setVarianceBearer}
          />
          {varianceBearer === "locataires" && (
            <ChoiceRow
              label="Réparti comment"
              value={varianceSplit}
              options={[
                { key: "prorata" as const, label: VARIANCE_SPLIT_LABELS.prorata },
                { key: "parts_egales" as const, label: VARIANCE_SPLIT_LABELS.parts_egales },
              ]}
              onChange={setVarianceSplit}
            />
          )}
        </div>
      )}

      {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" disabled={!canSubmit} className="w-full sm:w-auto">
          {submitting ? "Enregistrement…" : "Enregistrer"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} className="w-full sm:w-auto">
          Annuler
        </Button>
      </div>
    </form>
  );
}
