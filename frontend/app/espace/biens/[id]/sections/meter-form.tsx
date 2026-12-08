"use client";

import * as React from "react";
import { ApiError } from "@/lib/api/client";
import {
  createMeter,
  PAYMENT_MODE_LABELS,
  UTILITY_LABELS,
  type BillingOwner,
  type PaymentMode,
  type UtilityKind,
} from "@/lib/api/meters";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";
import { warnIfMeterNumberLengthUnusual } from "./shared";

/**
 * Le compteur PERSONNEL d'une unité, ou un compteur de parties communes (refonte du 2026-12-08).
 *
 * Les décomptes ne passent plus par ici : un décompteur ne se crée qu'en désignant les unités
 * depuis son compteur partagé (voir `shared-meter-form.tsx`). L'écran ne demande donc plus
 * « compteur ou décompteur ? », ni le compteur parent, ni les règles d'écart — le nouveau calcul
 * les ignore.
 *
 * Les questions restent en cascade : chaque réponse fait apparaître la suivante, et l'agent ne voit
 * jamais un champ qui ne le concerne pas encore.
 */

export const unitOfMeasure = (utilityType: UtilityKind) => (utilityType === "sbee" ? "kWh" : "m³");
export const todayIso = () => new Date().toISOString().slice(0, 10);

export function ChoiceRow<T extends string>({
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
   * seul par énergie : on barre le choix d'emblée plutôt que de laisser remplir le formulaire pour
   * refuser à l'envoi. Vide pour les parties communes, où la règle ne s'applique pas.
   */
  takenUtilities?: UtilityKind[];
  accessToken: string | null;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [utilityType, setUtilityType] = React.useState<UtilityKind | null>(null);
  const [billingOwner, setBillingOwner] = React.useState<BillingOwner | null>(null);
  const [paymentMode, setPaymentMode] = React.useState<PaymentMode | null>(null);
  const [meterNumber, setMeterNumber] = React.useState("");
  const [startIndex, setStartIndex] = React.useState("0");
  const [startIndexDate, setStartIndexDate] = React.useState(todayIso());
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const ready = utilityType !== null && billingOwner !== null && paymentMode !== null;
  const canSubmit = ready && startIndexDate !== "" && !submitting;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!accessToken || !utilityType || !billingOwner || !paymentMode) return;
    setSubmitting(true);
    setError(null);
    try {
      await createMeter(accessToken, propertyId, {
        utilityType,
        kind: "compteur",
        unitId,
        paymentMode,
        billingOwner,
        meterNumber: meterNumber.trim() || null,
        startIndex: Number(startIndex) || 0,
        startIndexDate,
        // L'écart n'est plus réparti : ces deux réglages ne sont plus demandés, mais la colonne
        // les exige pour un compteur dont l'entreprise avance la facture. « Propriétaire » décrit
        // ce qui se passe réellement — ce qui n'est pas récupéré ne retombe pas sur les locataires.
        defaultVarianceBearer: billingOwner === "entreprise" ? "proprietaire" : null,
        defaultVarianceSplit: billingOwner === "entreprise" ? "prorata" : null,
      });
      if (meterNumber.trim()) warnIfMeterNumberLengthUnusual(toast, UTILITY_LABELS[utilityType], meterNumber);
      toast.success("Compteur enregistré.");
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
        Compteur {unitLabel ? `— ${unitLabel}` : "— parties communes du bien"}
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
        onChange={(key) => setUtilityType(key)}
        hint={utilityType ? `Les relevés seront exprimés en ${unitOfMeasure(utilityType)}.` : undefined}
      />

      {utilityType && (
        <ChoiceRow
          label="2. Qui paie la facture ?"
          value={billingOwner}
          options={[
            { key: "entreprise" as const, label: "L'entreprise" },
            { key: "locataire" as const, label: "Le locataire" },
          ]}
          onChange={setBillingOwner}
          hint={
            billingOwner === "entreprise"
              ? "L'entreprise avance la facture, puis la récupère auprès du locataire."
              : billingOwner === "locataire"
                ? "Le locataire paie lui-même la régie. L'entreprise ne fait que suivre le compteur."
                : undefined
          }
        />
      )}

      {billingOwner && (
        <ChoiceRow
          label="3. Mode"
          value={paymentMode}
          options={[
            { key: "carte" as const, label: PAYMENT_MODE_LABELS.carte },
            { key: "postpaye" as const, label: PAYMENT_MODE_LABELS.postpaye },
          ]}
          onChange={setPaymentMode}
        />
      )}

      {ready && (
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
