"use client";

import * as React from "react";
import { Lock, Unlock, Scale, AlertTriangle, ArrowRight } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  getSettlementPreview,
  validateSettlement,
  reopenSettlement,
  monthLabel,
  shiftMonth,
  BEARER_LABELS,
  SPLIT_LABELS,
  type CycleGroup,
  type SettlementPreview,
  type SettlementTreatment,
} from "@/lib/api/meterCycle";
import type { VarianceBearer, VarianceSplit } from "@/lib/api/meters";
import { formatFcfa } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";

/**
 * Charges locatives, étape 3/5 — clôturer le mois d'un compteur géré (spécification du 2026-12-07).
 *
 * Deux principes tiennent tout cet écran :
 *
 *   1. ON VOIT AVANT DE DÉCIDER. Les parts sont affichées, locataire par locataire, AVANT la
 *      validation et elles se recalculent à chaque changement de choix. « 1 200 F de plus pour
 *      madame X » doit pouvoir être relu et discuté, jamais découvert après coup sur une facture.
 *   2. ON VOIT CE QUI A ÉTÉ DÉCIDÉ. Une fois clôturé, le bloc dit qui a tranché, quand, comment, et
 *      ce que ça a donné — c'est la réponse à la question qui reviendra dans six mois.
 */

const PILL_ON = "rounded-full border border-primary bg-primary px-3 py-1.5 text-body-sm font-medium text-white";
const PILL_OFF = "rounded-full border border-border-strong bg-surface px-3 py-1.5 text-body-sm text-ink-soft hover:border-primary";

function Pill({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={active ? PILL_ON : PILL_OFF}>
      {children}
    </button>
  );
}

export function SettlementBlock({
  group,
  month,
  isCard,
  accessToken,
  canManage,
  onChanged,
}: {
  group: CycleGroup;
  month: string;
  isCard: boolean;
  accessToken: string | null;
  canManage: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const meterId = group.meter.id;
  const done = group.settlement;

  const [preview, setPreview] = React.useState<SettlementPreview | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [treatment, setTreatment] = React.useState<SettlementTreatment | null>(null);
  const [bearer, setBearer] = React.useState<VarianceBearer | null>(null);
  const [split, setSplit] = React.useState<VarianceSplit | null>(null);
  const [comment, setComment] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [confirmReopen, setConfirmReopen] = React.useState(false);

  // L'aperçu est recalculé par le SERVEUR à chaque changement de choix : les parts affichées sont
  // exactement celles qui seront écrites, jamais une approximation refaite côté navigateur.
  React.useEffect(() => {
    if (!accessToken || done) return;
    let cancelled = false;
    getSettlementPreview(accessToken, meterId, month, {
      treatment: treatment ?? undefined,
      bearer: bearer ?? undefined,
      split: split ?? undefined,
    })
      .then((data) => {
        if (cancelled) return;
        setPreview(data);
        setError(null);
        // Premier chargement : on adopte ce que le serveur propose d'après le compteur.
        setTreatment((t) => t ?? data.suggestedTreatment);
        setBearer((b) => b ?? data.suggestedBearer);
        setSplit((s) => s ?? data.suggestedSplit);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Calcul indisponible.");
      });
    return () => { cancelled = true; };
  }, [accessToken, meterId, month, treatment, bearer, split, done]);

  async function submit() {
    if (!accessToken || !preview) return;
    setBusy(true);
    try {
      await validateSettlement(accessToken, meterId, month, {
        treatment: treatment ?? undefined,
        bearer: bearer ?? undefined,
        split: split ?? undefined,
        surplusComment: comment || null,
      });
      toast.success(`${monthLabel(month)} clôturé.`);
      onChanged();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Clôture impossible.");
    } finally {
      setBusy(false);
    }
  }

  async function reopen() {
    if (!accessToken) return;
    setBusy(true);
    try {
      const result = await reopenSettlement(accessToken, meterId, month, "Correction");
      toast.success(
        result.sharesRemoved > 0
          ? `Mois rouvert, ${result.sharesRemoved} part${result.sharesRemoved > 1 ? "s" : ""} retirée${result.sharesRemoved > 1 ? "s" : ""} des factures.`
          : "Mois rouvert.",
      );
      setConfirmReopen(false);
      onChanged();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Réouverture impossible.");
    } finally {
      setBusy(false);
    }
  }

  // ── Mois déjà clôturé ──────────────────────────────────────────────────
  if (done) {
    return (
      <section className="flex flex-col gap-2 rounded-lg border border-success bg-success-subtle p-3">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-2 font-label-sm text-ink">
            <Lock size={16} /> {monthLabel(month)} clôturé
          </h4>
          {canManage && (
            <Button variant="ghost" onClick={() => setConfirmReopen(true)}>
              <Unlock size={16} /> Rouvrir
            </Button>
          )}
        </header>

        <MonthNumbers
          advanced={group.advanced}
          carriedIn={group.carriedIn}
          carriedFromMonth={group.carriedFromMonth}
          recovered={group.recovered}
          variance={done.variance}
        />
        <p className="text-body-sm text-ink">{describeOutcome(done, month)}</p>
        {done.surplusComment && (
          <p className="break-words rounded border border-border bg-surface px-3 py-2 text-body-xs text-ink-soft">
            « {done.surplusComment} »
          </p>
        )}
        <p className="text-body-xs text-ink-muted">
          Clôturé {done.validatedBy ? `par ${done.validatedBy} ` : ""}
          le {new Date(done.validatedAt).toLocaleDateString("fr-FR")}.
        </p>

        <ConfirmDialog
          open={confirmReopen}
          icon={Unlock}
          title={`Rouvrir ${monthLabel(month)} ?`}
          description={
            done.allocated > 0
              ? `Les ${formatFcfa(done.allocated)} répartis seront retirés des factures des locataires. Refusé si l'un d'eux a déjà réglé sa part.`
              : "La clôture sera effacée et les montants redeviendront modifiables. L'écriture comptable, elle, sera contre-passée, jamais supprimée."
          }
          confirmLabel="Rouvrir"
          confirmVariant="danger"
          busy={busy}
          onConfirm={reopen}
          onCancel={() => setConfirmReopen(false)}
        />
      </section>
    );
  }

  // ── Mois pas encore clôturé ────────────────────────────────────────────
  if (error) return <p role="alert" className="text-body-sm text-danger-fg">{error}</p>;
  if (!preview) return null;

  if (!preview.canValidate) {
    return (
      <section className="flex flex-col gap-2 rounded-lg border border-border bg-surface-muted p-3">
        <h4 className="flex items-center gap-2 font-label-sm text-ink-soft">
          <Scale size={16} /> Clôture du mois
        </h4>
        <MonthNumbers
          advanced={group.advanced}
          carriedIn={group.carriedIn}
          carriedFromMonth={group.carriedFromMonth}
          recovered={group.recovered}
          variance={group.variance}
          pendingLabel={
            group.invoices.length === 0 && group.carriedIn === 0
              ? isCard
                ? "aucune recharge saisie"
                : "facture manquante"
              : "relevés incomplets"
          }
        />
        {preview.blockers.map((blocker) => (
          <p key={blocker} className="text-body-sm text-ink-muted">{blocker}</p>
        ))}
      </section>
    );
  }

  const isSurplus = preview.variance < 0;
  const allocating = treatment === "reparti" && preview.variance > 0 && bearer === "locataires";
  const blockedOnComment = preview.commentRequired && comment.trim() === "";

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border-strong bg-surface p-3">
      <h4 className="flex items-center gap-2 font-label-sm text-ink">
        <Scale size={16} /> Clôturer {monthLabel(month)}
      </h4>

      {/* Le calcul, posé à plat : personne ne doit avoir à refaire la soustraction de tête. */}
      <MonthNumbers
        advanced={preview.advanced}
        carriedIn={preview.carriedIn}
        carriedFromMonth={preview.carriedFromMonth}
        recovered={preview.recovered}
        variance={preview.variance}
      />

      {isSurplus ? (
        <div className="flex flex-col gap-2 rounded border border-warning bg-warning-subtle p-3">
          <p className="flex items-start gap-2 text-body-sm text-ink">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            Les décompteurs mesurent {formatFcfa(-preview.variance)} de plus que ce qui a été avancé. Ce
            surplus ne se répartit pas : il sera reporté sur {monthLabel(shiftMonth(month, 1))}. Dites
            pourquoi — c&apos;est le plus souvent une recharge du mois d&apos;avant, ou une erreur de relevé.
          </p>
          <Field label="Explication" htmlFor={`comment-${meterId}`} required>
            <Input
              id={`comment-${meterId}`}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              maxLength={500}
              placeholder="Recharge de novembre encore sur la carte"
              required
            />
          </Field>
        </div>
      ) : preview.variance === 0 ? (
        <p className="text-body-sm text-ink-muted">
          Tout est récupéré au franc près : rien à répartir, rien à reporter.
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <span className="font-label-sm text-ink">Que faire de ces {formatFcfa(preview.variance)} ?</span>
            <div className="flex flex-wrap gap-2">
              <Pill active={treatment === "reparti"} onClick={() => setTreatment("reparti")}>
                Les faire supporter
              </Pill>
              <Pill active={treatment === "reporte"} onClick={() => setTreatment("reporte")}>
                Les reporter sur {monthLabel(shiftMonth(month, 1))}
              </Pill>
            </div>
            {treatment === "reporte" && (
              <p className="text-body-xs text-ink-muted">
                {preview.paymentMode === "carte"
                  ? "Sur un compteur à carte, c’est le choix normal : cet argent est encore sur la carte, ce n’est pas une perte."
                  : "Le montant viendra en déduction de l’avance du mois prochain."}
              </p>
            )}
          </div>

          {treatment === "reparti" && (
            <div className="flex flex-col gap-1.5">
              <span className="font-label-sm text-ink">Qui les supporte ?</span>
              <div className="flex flex-wrap gap-2">
                {(["proprietaire", "locataires"] as VarianceBearer[]).map((key) => (
                  <Pill key={key} active={bearer === key} onClick={() => setBearer(key)}>
                    {BEARER_LABELS[key]}
                  </Pill>
                ))}
              </div>
              {bearer === "proprietaire" && (
                <p className="text-body-xs text-ink-muted">
                  Son reversement baissera de {formatFcfa(preview.variance)}. Aucune facture de locataire ne bouge.
                </p>
              )}
            </div>
          )}

          {allocating && (
            <div className="flex flex-col gap-1.5">
              <span className="font-label-sm text-ink">Comment répartir entre eux ?</span>
              <div className="flex flex-wrap gap-2">
                {(["prorata", "parts_egales"] as VarianceSplit[]).map((key) => (
                  <Pill key={key} active={split === key} onClick={() => setSplit(key)}>
                    {SPLIT_LABELS[key]}
                  </Pill>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* Les parts, nommément, avant de valider. */}
      {allocating && preview.lines.some((l) => l.shareAmount > 0) && (
        <ul className="flex flex-col gap-1 rounded border border-border bg-surface-muted p-3">
          {preview.lines
            .filter((line) => line.shareAmount > 0)
            .map((line) => (
              <li key={line.readingId} className="flex flex-wrap items-baseline justify-between gap-2 text-body-sm">
                <span className="min-w-0 break-words text-ink">
                  {line.renterName ?? line.unitCode ?? "Locataire"}
                  <span className="text-ink-muted"> · {formatFcfa(line.consumptionAmount)} consommés</span>
                </span>
                <span className="shrink-0 text-ink">
                  {formatFcfa(line.chargeAmount ?? 0)} <ArrowRight size={13} className="inline" />{" "}
                  <span className="font-label-sm">{formatFcfa((line.chargeAmount ?? 0) + line.shareAmount)}</span>
                  <span className="text-ink-muted"> (+{formatFcfa(line.shareAmount)})</span>
                </span>
              </li>
            ))}
        </ul>
      )}

      {canManage && (
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={submit} disabled={busy || blockedOnComment}>
            <Lock size={16} /> {busy ? "Clôture…" : "Clôturer le mois"}
          </Button>
          <span className="text-body-xs text-ink-muted">
            {isSurplus
              ? `${formatFcfa(-preview.variance)} reportés`
              : treatment === "reporte"
                ? `${formatFcfa(preview.variance)} reportés`
                : bearer === "proprietaire"
                  ? `${formatFcfa(preview.variance)} pour le propriétaire`
                  : `${formatFcfa(preview.allocated)} répartis sur ${preview.lines.filter((l) => l.shareAmount > 0).length} locataire(s)`}
            {" · réversible tant que personne n’a payé"}
          </span>
        </div>
      )}
    </section>
  );
}

/**
 * Les trois (ou quatre) chiffres du mois, affichés dans TOUS les états du bloc — en attente, prêt à
 * clôturer, clôturé. C'est le même calcul partout : avancé (+ reporté) − facturé = écart.
 */
function MonthNumbers({
  advanced,
  carriedIn,
  carriedFromMonth,
  recovered,
  variance,
  pendingLabel,
}: {
  advanced: number;
  carriedIn: number;
  carriedFromMonth: string | null;
  recovered: number;
  variance: number | null;
  pendingLabel?: string;
}) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-body-sm sm:grid-cols-4">
      <Cell label="Avancé par l’entreprise" value={formatFcfa(advanced)} />
      {carriedIn !== 0 && (
        <Cell
          label={`Reporté de ${carriedFromMonth ? monthLabel(carriedFromMonth) : "avant"}`}
          value={formatFcfa(carriedIn)}
        />
      )}
      <Cell label="Facturé aux locataires" value={formatFcfa(recovered)} />
      {variance === null ? (
        <Cell label="Écart" value={pendingLabel ?? "à compléter"} muted />
      ) : (
        <Cell
          label={variance < 0 ? "Surplus" : "Écart"}
          value={formatFcfa(Math.abs(variance))}
          strong
          tone={variance < 0 ? "danger" : undefined}
        />
      )}
    </dl>
  );
}

function Cell({ label, value, strong, tone, muted }: { label: string; value: string; strong?: boolean; tone?: "danger"; muted?: boolean }) {
  return (
    <div>
      <dt className="text-body-xs text-ink-muted">{label}</dt>
      <dd
        className={`${strong ? "font-label-sm" : ""} ${
          tone === "danger" ? "text-danger-fg" : muted ? "text-ink-muted" : "text-ink"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

function describeOutcome(done: NonNullable<CycleGroup["settlement"]>, month: string): string {
  if (done.variance < 0) {
    return `Surplus de ${formatFcfa(-done.variance)} reporté sur ${monthLabel(shiftMonth(month, 1))}.`;
  }
  if (done.variance === 0) return "Tout était récupéré au franc près : rien à répartir.";
  if (done.treatment === "reporte") {
    return `${formatFcfa(done.carriedOut)} reportés sur ${monthLabel(shiftMonth(month, 1))}.`;
  }
  if (done.bearer === "proprietaire") {
    return `Écart de ${formatFcfa(done.ownerAmount)} laissé au propriétaire : son reversement en tient compte.`;
  }
  return `Écart de ${formatFcfa(done.allocated)} réparti entre les locataires${
    done.split ? ` — ${SPLIT_LABELS[done.split].toLowerCase()}` : ""
  }, ajouté à leurs factures du mois.`;
}
