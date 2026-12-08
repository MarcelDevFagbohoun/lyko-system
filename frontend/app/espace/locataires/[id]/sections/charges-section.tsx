"use client";

import { SectionTile } from "@/components/ui/section-tile";
import * as React from "react";
import Link from "next/link";
import { FileText, Plus } from "lucide-react";
import { ApiError, openAuthenticatedPdf } from "@/lib/api/client";
import { listCharges, recordChargePayment, type UtilityCharge } from "@/lib/api/charges";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";
import { UTILITY_TYPE_LABELS, CHARGE_STATUS_LABELS } from "@/lib/constants/charges";
import { formatFcfa, monthLabelFr } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { countLabel } from "@/components/ui/month-group";
import { groupByMonth, sumBy } from "@/lib/group-by-month";
import { Button } from "@/components/ui/button";
import { useCan } from "@/lib/auth/use-can";


/**
 * Charges SONEB/SBEE rattachées à ce bail (étape 9). Permission dédiée
 * `charges` — distincte de `locataires` ET de `comptabilite`, par défaut
 * réservée au comptable (catalogue de permissions de l'étape 3).
 */
export function ChargesSection({
  leaseId,
  renterId,
  accessToken,
  readOnly = false,
}: {
  leaseId: number;
  renterId: number;
  accessToken: string | null;
  // Bail archivé (demande utilisateur, 2026-11-06) : charges toujours CONSULTABLES, mais plus aucune
  // nouvelle charge ne peut être créée depuis cette fiche.
  readOnly?: boolean;
}) {
  const canView = useCan("charges");
  const canPay = useCan("charges_enregistrer");
  const [charges, setCharges] = React.useState<UtilityCharge[] | null>(null);
  const [payingId, setPayingId] = React.useState<number | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken || !canView) return;
    listCharges(accessToken, { leaseId }).then((res) => setCharges(res.charges));
  }, [accessToken, leaseId, canView]);
  React.useEffect(load, [load]);

  if (!canView) return null;

  return (
    <SectionTile tone="cyan">
      <div className="flex items-center justify-between">
        <span className="font-label-sm uppercase tracking-wider text-ink-muted">Charges SONEB & SBEE</span>
        {!readOnly && (
          <Link href={`/espace/charges/nouveau?renterId=${renterId}`}>
            <Button variant="info" size="sm">
              <Plus size={14} />
              Nouvelle charge
            </Button>
          </Link>
        )}
      </div>

      {charges === null ? (
        <p className="text-body-sm text-ink-muted">Chargement…</p>
      ) : charges.length === 0 ? (
        <p className="text-body-sm text-ink-muted">Aucune charge SONEB/SBEE enregistrée pour ce bail.</p>
      ) : (
        <div className="flex flex-col gap-4">
          {groupByMonth(charges, (c) => c.periodStart).map((g) => {
            const remaining = sumBy(g.items, (c) => c.remainingAmount);
            return (
              <div key={g.month || "sans-date"} className="flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-1">
                  <span className="font-label-md capitalize text-ink">{g.month ? monthLabelFr(g.month) : "Sans date"}</span>
                  <span className="text-body-xs text-ink-muted">
                    {countLabel(g.items.length, "facture")} · {formatFcfa(sumBy(g.items, (c) => c.amount))}
                    {remaining > 0 ? ` · reste ${formatFcfa(remaining)}` : " · tout réglé"}
                  </span>
                </div>
                {g.items.map((c) => (
                  <div key={c.id} className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-label-sm text-ink">
                          {UTILITY_TYPE_LABELS[c.utilityType]} — {c.periodStart} → {c.periodEnd}
                        </p>
                        <p className="text-body-xs text-ink-muted">
                          {formatFcfa(c.amount)} · facturé le {c.billedAt}
                          {c.remainingAmount > 0 && c.paidAmount > 0 && ` · reste ${formatFcfa(c.remainingAmount)}`}
                        </p>
                      </div>
                      <Badge variant={c.status === "payee" ? "success" : c.status === "partiellement_payee" ? "info" : "warning"}>
                        {CHARGE_STATUS_LABELS[c.status]}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {/* La facture dit au locataire ce qu'il doit et d'où ça vient : index de
                          début et de fin, consommation, tarif. Il peut vérifier sur son compteur. */}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => accessToken && openAuthenticatedPdf(`/api/charges/${c.id}/invoice.pdf`, accessToken)}
                      >
                        <FileText size={14} /> Facture
                      </Button>
                      {canPay && !readOnly && c.remainingAmount > 0 && payingId !== c.id && (
                        <Button variant="info" size="sm" onClick={() => setPayingId(c.id)}>
                          Payer les charges
                        </Button>
                      )}
                      <Link href="/espace/charges" className="text-body-xs text-primary hover:underline">
                        Voir dans Factures
                      </Link>
                    </div>

                    {payingId === c.id && (
                      <PayChargeForm
                        charge={c}
                        accessToken={accessToken}
                        onDone={() => { setPayingId(null); load(); }}
                        onCancel={() => setPayingId(null)}
                      />
                    )}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </SectionTile>
  );
}

const METHODS = [
  { key: "especes", label: "Espèces" },
  { key: "mobile_money", label: "Mobile money" },
  { key: "virement", label: "Virement" },
  { key: "cheque", label: "Chèque" },
] as const;

/**
 * Règlement d'une charge, total ou partiel (demande utilisateur du 2026-12-08 : « un bouton payer
 * les charges doit être là dans le menu locataire »).
 *
 * Le montant est prérempli au reste dû — le cas courant — mais reste modifiable : un locataire paie
 * souvent en plusieurs fois. Après l'encaissement, le reçu est disponible dans l'espace locataire,
 * et la facture reflète ce qui a déjà été réglé.
 *
 * `recordChargePayment` sait travailler hors ligne : sans réseau, le règlement est mis en file et
 * rejoué au retour de la connexion. L'écran le dit plutôt que de laisser croire à un échec.
 */
function PayChargeForm({
  charge,
  accessToken,
  onDone,
  onCancel,
}: {
  charge: UtilityCharge;
  accessToken: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [amount, setAmount] = React.useState(String(charge.remainingAmount));
  const [method, setMethod] = React.useState<(typeof METHODS)[number]["key"]>("especes");
  const [paidAt, setPaidAt] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const value = Number(amount);
  const tooMuch = value > charge.remainingAmount;
  const canSubmit = value > 0 && !tooMuch && paidAt !== "" && !submitting;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!accessToken || !canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await recordChargePayment(accessToken, charge.id, {
        amount: value, paymentMethod: method, paidAt,
      });
      toast.success(
        res.queued
          ? "Règlement mis en file : il partira au retour de la connexion."
          : value >= charge.remainingAmount
            ? "Charge réglée en totalité."
            : `Règlement partiel enregistré — reste ${formatFcfa(charge.remainingAmount - value)}.`,
      );
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-border bg-surface-muted p-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={`Montant (reste ${formatFcfa(charge.remainingAmount)})`} htmlFor={`pay-amount-${charge.id}`} required>
          <Input
            id={`pay-amount-${charge.id}`}
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ""))}
          />
        </Field>
        <Field label="Date du règlement" htmlFor={`pay-date-${charge.id}`} required>
          <Input id={`pay-date-${charge.id}`} type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />
        </Field>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="font-label-sm text-ink">Moyen de paiement</span>
        <div className="flex flex-wrap gap-2">
          {METHODS.map((m) => (
            <button
              key={m.key}
              type="button"
              onClick={() => setMethod(m.key)}
              className={
                method === m.key
                  ? "rounded-full border border-primary bg-primary px-3 py-1.5 text-body-sm font-medium text-white"
                  : "rounded-full border border-border-strong bg-surface px-3 py-1.5 text-body-sm text-ink-soft hover:border-primary"
              }
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {tooMuch && (
        <p role="alert" className="text-body-sm text-danger-fg">
          Le montant dépasse ce qui reste dû ({formatFcfa(charge.remainingAmount)}).
        </p>
      )}
      {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" disabled={!canSubmit} size="sm" className="w-full sm:w-auto">
          {submitting ? "Enregistrement…" : "Enregistrer le règlement"}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} className="w-full sm:w-auto">
          Annuler
        </Button>
      </div>
    </form>
  );
}

/**
 * Pénalités de retard déjà appliquées — l'action « Appliquer une pénalité »
 * vit dans le Centre de relance, à côté de la relance WhatsApp du même
 * locataire ; ici, chacune affiche désormais son statut de règlement (étape
 * 44bis : une pénalité peut être réglée totalement ou partiellement, comme
 * les impayés à l'entrée ci-dessous) avec un formulaire pour l'enregistrer.
 */
