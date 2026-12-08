"use client";

import * as React from "react";
import { Plus, Trash2 } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  createSharedMeter,
  PAYMENT_MODE_LABELS,
  UTILITY_LABELS,
  type PaymentMode,
  type SetupUnit,
  type SharedLineInput,
  type UtilityKind,
} from "@/lib/api/meters";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";
import { ChoiceRow, todayIso, unitOfMeasure } from "./meter-form";
import { warnIfMeterNumberLengthUnusual } from "./shared";

/**
 * Le compteur PARTAGÉ et les unités qu'il alimente, saisis ensemble (refonte du 2026-12-08) :
 *
 *   « On choisit si le compteur est partagé, c'est-à-dire s'il est branché à plusieurs autres
 *     décompteurs. On insère le numéro (optionnel), puis on choisit les unités liées. »
 *
 * Chaque unité reliée reçoit son tarif et son repère de décompte. Les repères A, B, C sont
 * proposés dans l'ordre et restent modifiables : l'étiquette réellement collée sur le compteur
 * prime sur celle que le logiciel aurait choisie.
 *
 * Qui paie la facture n'est pas demandé : un compteur partagé est par définition avancé par
 * l'entreprise, qui la récupère ensuite auprès des unités reliées.
 */

type Line = { unitId: number | null; unitPrice: string; decompteLabel: string; meterNumber: string };

/** A, B, C… — le même ordre que le serveur, pour que l'aperçu ne mente pas. */
const labelForIndex = (index: number) => {
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
};

const emptyLine = (): Line => ({ unitId: null, unitPrice: "", decompteLabel: "", meterNumber: "" });

export function SharedMeterForm({
  propertyId,
  units,
  takenByUnit,
  accessToken,
  onCreated,
  onCancel,
}: {
  propertyId: number;
  units: SetupUnit[];
  /** Pour chaque unité, les énergies déjà pourvues : on ne la propose pas deux fois. */
  takenByUnit: Record<number, UtilityKind[]>;
  accessToken: string | null;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [utilityType, setUtilityType] = React.useState<UtilityKind | null>(null);
  const [paymentMode, setPaymentMode] = React.useState<PaymentMode | null>(null);
  const [meterNumber, setMeterNumber] = React.useState("");
  const [startIndex, setStartIndex] = React.useState("0");
  const [startIndexDate, setStartIndexDate] = React.useState(todayIso());
  const [lines, setLines] = React.useState<Line[]>([emptyLine()]);
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const chosen = lines.map((l) => l.unitId).filter((id): id is number => id !== null);
  const available = (current: number | null) =>
    units.filter((u) => {
      if (u.id === current) return true;
      if (chosen.includes(u.id)) return false;
      return !(utilityType && (takenByUnit[u.id] ?? []).includes(utilityType));
    });

  const setLine = (i: number, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const removeLine = (i: number) => setLines((ls) => ls.filter((_, k) => k !== i));

  const filled = lines.filter((l) => l.unitId !== null && Number(l.unitPrice) > 0);
  const ready = utilityType !== null && paymentMode !== null;
  const canSubmit = ready && filled.length > 0 && filled.length === lines.length && startIndexDate !== "" && !submitting;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!accessToken || !utilityType || !paymentMode) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload: SharedLineInput[] = lines.map((l) => ({
        unitId: l.unitId as number,
        unitPrice: Number(l.unitPrice),
        decompteLabel: l.decompteLabel.trim() || null,
        meterNumber: l.meterNumber.trim() || null,
        startIndex: 0,
        startIndexDate,
      }));
      await createSharedMeter(accessToken, propertyId, {
        utilityType,
        paymentMode,
        meterNumber: meterNumber.trim() || null,
        startIndex: Number(startIndex) || 0,
        startIndexDate,
        lines: payload,
      });
      if (meterNumber.trim()) warnIfMeterNumberLengthUnusual(toast, UTILITY_LABELS[utilityType], meterNumber);
      toast.success(
        `Compteur partagé enregistré, ${payload.length} unité${payload.length > 1 ? "s" : ""} reliée${payload.length > 1 ? "s" : ""}.`,
      );
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setSubmitting(false);
    }
  }

  const measure = utilityType ? unitOfMeasure(utilityType) : "";

  return (
    <form onSubmit={submit} className="flex flex-col gap-4 rounded-lg border border-border bg-surface-muted p-3.5">
      <p className="font-label-sm uppercase tracking-wider text-ink-muted">Compteur partagé</p>
      <p className="text-body-sm text-ink-muted">
        Un compteur de la régie branché à plusieurs décompteurs. L&apos;entreprise en paie la facture, puis
        récupère l&apos;argent auprès des unités reliées, chacune à son tarif.
      </p>

      <ChoiceRow
        label="1. Énergie"
        value={utilityType}
        options={(["sbee", "soneb"] as const).map((key) => ({ key, label: UTILITY_LABELS[key] }))}
        onChange={setUtilityType}
      />

      {utilityType && (
        <ChoiceRow
          label="2. Mode"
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
            <Field label="Numéro du compteur partagé" htmlFor="sharedNumber">
              <Input
                id="sharedNumber"
                value={meterNumber}
                onChange={(e) => setMeterNumber(e.target.value)}
                placeholder="Facultatif"
              />
            </Field>
            <Field label={`Index de départ (${measure})`} htmlFor="sharedStartIndex">
              <Input
                id="sharedStartIndex"
                inputMode="decimal"
                value={startIndex}
                onChange={(e) => setStartIndex(e.target.value.replace(/[^\d.]/g, ""))}
              />
            </Field>
          </div>
          <Field label="Date de cet index" htmlFor="sharedStartDate" required>
            <Input
              id="sharedStartDate"
              type="date"
              value={startIndexDate}
              onChange={(e) => setStartIndexDate(e.target.value)}
            />
          </Field>

          <div className="flex flex-col gap-3">
            <span className="font-label-sm text-ink">3. Unités reliées à ce compteur</span>

            {lines.map((line, i) => (
              <div key={i} className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-label-sm text-ink">
                    Décompte {line.decompteLabel.trim().toUpperCase() || labelForIndex(i)}
                  </span>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeLine(i)}
                      aria-label={`Retirer le décompte ${line.decompteLabel.trim().toUpperCase() || labelForIndex(i)}`}
                      className="rounded p-1 text-ink-muted hover:text-danger-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label="Unité" htmlFor={`line-unit-${i}`} required>
                    <select
                      id={`line-unit-${i}`}
                      value={line.unitId ?? ""}
                      onChange={(e) => setLine(i, { unitId: e.target.value ? Number(e.target.value) : null })}
                      className="h-[38px] w-full rounded border border-border-strong bg-surface px-3 text-body-md text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <option value="">Choisir…</option>
                      {available(line.unitId).map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.code} — {u.designation}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={`Tarif (FCFA / ${measure})`} htmlFor={`line-price-${i}`} required>
                    <Input
                      id={`line-price-${i}`}
                      inputMode="decimal"
                      value={line.unitPrice}
                      onChange={(e) => setLine(i, { unitPrice: e.target.value.replace(/[^\d.]/g, "") })}
                      placeholder="Ex. 225"
                    />
                  </Field>
                  <Field label="Repère" htmlFor={`line-label-${i}`}>
                    <Input
                      id={`line-label-${i}`}
                      value={line.decompteLabel}
                      maxLength={8}
                      onChange={(e) => setLine(i, { decompteLabel: e.target.value })}
                      placeholder={labelForIndex(i)}
                    />
                  </Field>
                  <Field label="Numéro du décompteur" htmlFor={`line-number-${i}`}>
                    <Input
                      id={`line-number-${i}`}
                      value={line.meterNumber}
                      onChange={(e) => setLine(i, { meterNumber: e.target.value })}
                      placeholder="Facultatif"
                    />
                  </Field>
                </div>
              </div>
            ))}

            <Button
              type="button"
              variant="ghost"
              onClick={() => setLines((ls) => [...ls, emptyLine()])}
              disabled={available(null).length === 0}
              className="w-full sm:w-auto"
            >
              <Plus size={16} /> Relier une autre unité
            </Button>
            {available(null).length === 0 && (
              <p className="text-body-xs text-ink-muted">
                Toutes les unités de ce bien sont déjà reliées ou pourvues pour cette énergie.
              </p>
            )}
          </div>
        </>
      )}

      {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" disabled={!canSubmit} className="w-full sm:w-auto">
          {submitting ? "Enregistrement…" : "Enregistrer le compteur partagé"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} className="w-full sm:w-auto">
          Annuler
        </Button>
      </div>
    </form>
  );
}
