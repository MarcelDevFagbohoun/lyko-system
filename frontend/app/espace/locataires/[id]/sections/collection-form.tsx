"use client";

import * as React from "react";
import { FileText, Plus, Send, Trash2 } from "lucide-react";
import { ApiError, openAuthenticatedPdfViaPost } from "@/lib/api/client";
import {
  collectionReceiptPath,
  generateReceiptShareLink,
  getLeaseDue,
  receiptShareUrl,
  recordCollection,
  type CollectionKind,
  type CollectionResult,
  type DueLine,
  type LeaseDue,
  type PaymentMethod,
} from "@/lib/api/renters";
import { buildReceiptMessage, cn, formatFcfa } from "@/lib/utils";
import { buildWhatsAppHref } from "@/lib/validation/auth";
import { useAuth } from "@/lib/auth/auth-context";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";

/**
 * L'encaissement groupé (demande utilisateur du 2026-12-09, fondu dans « Enregistrer un paiement »
 * le même jour — un seul vocabulaire, celui que l'équipe connaît) :
 *
 *   « Je veux qu'on puisse ajouter directement, lors d'un paiement du loyer, d'autres paiements
 *     comme frais de poubelle, pénalité, les charges aussi. Si il y a déjà une charge enregistrée,
 *     le montant paraît directement là et il peut modifier. »
 *
 * Tout ce que le locataire doit est affiché d'emblée, avec son reste dû prérempli. On décoche ce
 * qu'il ne paie pas aujourd'hui, on corrige un montant s'il ne règle qu'une partie, on ajoute une
 * ligne libre pour la poubelle — et le total se met à jour sous les yeux.
 *
 * Un montant inférieur au reste dû vaut règlement PARTIEL : la pièce reste due pour la différence.
 */

const METHODS: { key: PaymentMethod; label: string }[] = [
  { key: "especes", label: "Espèces" },
  { key: "mobile_money", label: "Mobile money" },
  { key: "virement", label: "Virement" },
  { key: "cheque", label: "Chèque" },
];

const KIND_TONE: Record<CollectionKind, string> = {
  loyer: "border-tint-blue-border bg-tint-blue-bg",
  charge: "border-tint-teal-border bg-tint-teal-bg",
  penalite: "border-tint-rose-border bg-tint-rose-bg",
  dette: "border-tint-amber-border bg-tint-amber-bg",
  libre: "border-tint-slate-border bg-tint-slate-bg",
};
const KIND_LABEL: Record<CollectionKind, string> = {
  loyer: "Loyer",
  charge: "Charge",
  penalite: "Pénalité",
  dette: "Impayé d'entrée",
  libre: "Frais divers",
};

type Row = {
  key: string;
  kind: CollectionKind;
  refId: number | null;
  label: string;
  detail: string | null;
  /** Ce qui reste dû — null pour une ligne libre, qui ne doit rien à personne avant d'être saisie. */
  remaining: number | null;
  /** Le loyer peut dépasser le dû (plusieurs mois d'un coup) ; les autres pièces, non. */
  allowsExcess: boolean;
  checked: boolean;
  amount: string;
  /** Chaque ligne porte son moyen : un loyer viré, des charges en espèces, le même jour. */
  method: PaymentMethod;
};

const keyOf = (line: DueLine) => `${line.kind}:${line.refId ?? "loyer"}`;
const todayIso = () => new Date().toISOString().slice(0, 10);

/**
 * Combien de mois de loyer le montant saisi couvre. Le serveur reste seul juge de la répartition
 * exacte (mois partiellement réglés, prorata d'entrée) ; cette phrase sert à repérer une faute de
 * frappe avant d'encaisser — 600 000 au lieu de 60 000 saute aux yeux quand l'écran dit « 10 mois ».
 */
function monthsHint(row: { amount: string }, monthlyRent: number | null): string | null {
  const value = Number(row.amount) || 0;
  if (!monthlyRent || monthlyRent <= 0 || value <= 0) return null;
  const months = value / monthlyRent;
  if (months < 1) return null;
  const whole = Math.floor(months + 0.001);
  if (whole < 2) return null;
  const rest = value - whole * monthlyRent;
  return `environ ${whole} mois de loyer${rest > 0 ? `, plus ${formatFcfa(rest)}` : ""} — une quittance par mois`;
}

export function CollectionForm({
  leaseId,
  renterFirstName,
  renterPhone,
  accessToken,
  onRecorded,
}: {
  leaseId: number;
  renterFirstName: string;
  renterPhone: string;
  accessToken: string | null;
  onRecorded: () => void;
}) {
  const toast = useToast();
  const { tenant } = useAuth();
  const [due, setDue] = React.useState<LeaseDue | null>(null);
  const [rows, setRows] = React.useState<Row[]>([]);
  const [paidAt, setPaidAt] = React.useState(todayIso);
  const [method, setMethod] = React.useState<PaymentMethod>("especes");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<CollectionResult | null>(null);
  // Quittance du loyer tout juste encaissé, prête à envoyer au locataire.
  const [receiptLink, setReceiptLink] = React.useState<{ amount: number; coversMonth: string; url: string } | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken) return;
    getLeaseDue(accessToken, leaseId)
      .then((d) => {
        setDue(d);
        setRows(d.lines.map((l) => ({
          key: keyOf(l),
          kind: l.kind,
          refId: l.refId,
          label: l.label,
          detail: l.detail,
          remaining: l.remaining,
          allowsExcess: l.allowsExcess,
          method: "especes" as PaymentMethod,
          // Le loyer en retard et les charges sont le cas courant d'un passage à la caisse ; les
          // pénalités, la dette d'entrée et une avance de loyer se négocient — on ne les coche pas
          // à la place du gestionnaire.
          checked: (l.kind === "loyer" && l.remaining > 0) || l.kind === "charge",
          amount: String(l.suggested),
        })));
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Chargement impossible."));
  }, [accessToken, leaseId]);
  React.useEffect(load, [load]);

  const setRow = (key: string, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const addFreeRow = () =>
    setRows((rs) => [...rs, {
      key: `libre:${Date.now()}`,
      kind: "libre", refId: null, label: "", detail: null, remaining: null,
      allowsExcess: false, checked: true, amount: "", method,
    }]);

  // « loyers_encaisser » et « charges_enregistrer » sont deux droits séparés : le serveur ne renvoie
  // que les natures autorisées, et la ligne libre (qui devient une charge) suit le droit charges.
  const canAddFree = due?.allowedKinds?.includes("libre") ?? false;

  const selected = rows.filter((r) => r.checked);
  const total = selected.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const invalid = selected.filter((r) =>
    !(Number(r.amount) > 0)
    || (!r.allowsExcess && r.remaining != null && Number(r.amount) > r.remaining)
    || (r.kind === "libre" && r.label.trim() === ""));

  async function submit() {
    if (!accessToken || selected.length === 0 || invalid.length > 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        paidAt,
        paymentMethod: method,
        idempotencyKey: `col-${leaseId}-${Date.now()}`,
        lines: selected.map((r) => ({
          kind: r.kind,
          refId: r.refId,
          label: r.kind === "libre" ? r.label.trim() : r.label,
          amount: Number(r.amount),
          paymentMethod: r.method,
        })),
      };
      const res = await recordCollection(accessToken, leaseId, payload);
      setResult(res);
      if (res.queued) {
        toast.warning("Sans réseau : encaissement mis en file, il partira au retour de la connexion.");
      } else if (res.failure) {
        // Un succès affiché ici serait un mensonge : une partie de l'argent n'est pas enregistrée.
        toast.error(`Encaissement interrompu : ${res.failure.message}`);
      } else {
        toast.success(`${formatFcfa(res.total)} encaissés en ${res.recorded.length} ligne${res.recorded.length > 1 ? "s" : ""}.`);
        // La quittance de loyer part par WhatsApp sans aller la chercher dans l'historique — c'est
        // ce que faisait le registre avant la caisse unique, et le gestionnaire comptait dessus.
        const rent = res.recorded.find((l) => l.kind === "loyer");
        const paymentId = rent?.paymentIds?.[0];
        if (paymentId) {
          generateReceiptShareLink(accessToken, leaseId, paymentId)
            .then((r) => setReceiptLink({
              amount: rent.amount,
              coversMonth: rent.coversMonth ?? "",
              url: receiptShareUrl(r.token),
            }))
            // Best-effort : l'argent est encaissé, un échec ici ne doit jamais ressembler à un échec
            // de l'encaissement. La quittance reste téléchargeable depuis le registre.
            .catch(() => {});
        }
      }
      load();
      onRecorded();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setSubmitting(false);
    }
  }

  async function openReceipt() {
    if (!accessToken || !result) return;
    try {
      await openAuthenticatedPdfViaPost(collectionReceiptPath(leaseId), accessToken, {
        paidAt, paymentMethod: method, total: result.total,
        recorded: result.recorded.map((l) => ({
          kind: l.kind, label: l.label ?? null, detail: l.detail ?? null, amount: l.amount,
          paymentMethod: l.paymentMethod,
        })),
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Reçu indisponible.");
    }
  }

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border bg-surface-muted p-3 sm:p-4">
      <p className="text-body-sm text-ink-soft">
        Tout ce que doit le locataire. Décochez ce qu&apos;il ne paie pas aujourd&apos;hui, corrigez un
        montant s&apos;il ne règle qu&apos;une partie
        {canAddFree ? ", ajoutez une ligne pour la poubelle ou un frais divers." : "."}
      </p>
        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {due === null && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {result && (
          <div className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5",
            result.failure ? "border-danger-border bg-danger-bg" : "border-success-border bg-success-bg",
          )}>
            <div className="min-w-0">
              <p className="font-label-sm text-ink">
                {formatFcfa(result.total)} encaissés · {result.recorded.length} ligne{result.recorded.length > 1 ? "s" : ""}
              </p>
              {result.failure && (
                <p className="text-body-xs text-danger-fg">
                  Arrêté sur « {KIND_LABEL[result.failure.line.kind]} » : {result.failure.message}. Les lignes
                  suivantes n&apos;ont pas été encaissées — reprenez-les ci-dessous.
                </p>
              )}
            </div>
            {result.recorded.length > 0 && (
              <Button variant="secondary" size="sm" onClick={openReceipt}>
                <FileText size={14} /> Reçu
              </Button>
            )}
          </div>
        )}

        {receiptLink && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-success-border bg-success-bg px-3 py-2.5">
            <p className="text-body-sm text-success-fg">
              Quittance de loyer générée — prête à envoyer à {renterFirstName}.
            </p>
            <div className="flex items-center gap-2">
              <a
                href={buildWhatsAppHref(
                  renterPhone,
                  buildReceiptMessage({
                    renterFirstName,
                    coversMonth: receiptLink.coversMonth,
                    amount: receiptLink.amount,
                    url: receiptLink.url,
                    companyName: tenant?.companyName,
                  }),
                )}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: "whatsapp", size: "sm" })}
              >
                <Send size={14} /> Envoyer la quittance
              </a>
              <Button type="button" variant="ghost" size="sm" onClick={() => setReceiptLink(null)}>
                Fermer
              </Button>
            </div>
          </div>
        )}

        {due && rows.length === 0 && (
          <p className="rounded-lg border border-border bg-surface px-3 py-2.5 text-body-sm text-ink-muted">
            {canAddFree
              ? "Rien à encaisser pour l'instant. Vous pouvez tout de même ajouter un frais divers."
              : "Rien à encaisser pour l'instant."}
          </p>
        )}

        {due && (
          <>
            <ul className="flex flex-col gap-2">
              {rows.map((row) => (
                <li key={row.key} className={cn("rounded-lg border p-3", KIND_TONE[row.kind], !row.checked && "opacity-60")}>
                  <div className="flex flex-wrap items-start gap-3">
                    <input
                      type="checkbox"
                      checked={row.checked}
                      aria-label={`Encaisser ${row.label || "cette ligne"}`}
                      onChange={(e) => setRow(row.key, { checked: e.target.checked })}
                      className="mt-1 h-4 w-4 shrink-0 accent-primary"
                    />

                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge variant="neutral">{KIND_LABEL[row.kind]}</Badge>
                        {row.kind === "libre" ? (
                          <Input
                            value={row.label}
                            onChange={(e) => setRow(row.key, { label: e.target.value })}
                            placeholder="Frais de poubelle, clé perdue…"
                            aria-label="Libellé du frais"
                            className="max-w-xs"
                          />
                        ) : (
                          <span className="font-label-sm text-ink">{row.label}</span>
                        )}
                      </span>
                      {row.detail && <span className="text-body-xs text-ink-muted">{row.detail}</span>}
                      {row.remaining != null && row.remaining > 0 && (
                        <span className="text-body-xs text-ink-muted">
                          reste dû {formatFcfa(row.remaining)}
                          {Number(row.amount) > 0 && Number(row.amount) < row.remaining
                            && ` · règlement partiel, il restera ${formatFcfa(row.remaining - Number(row.amount))}`}
                        </span>
                      )}
                      {/* Le loyer est la seule ligne qui peut dépasser le dû : on dit combien de
                          mois le montant saisi couvre, pour qu'un zéro de trop se voie tout de suite. */}
                      {row.allowsExcess && monthsHint(row, due?.monthlyRent ?? null) && (
                        <span className="text-body-xs text-ink-soft">{monthsHint(row, due?.monthlyRent ?? null)}</span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="flex flex-col items-end gap-1.5">
                        <Input
                          inputMode="numeric"
                          value={row.amount}
                          onChange={(e) => setRow(row.key, { amount: e.target.value.replace(/[^\d]/g, "") })}
                          aria-label={`Montant encaissé — ${row.label || "ligne libre"}`}
                          className="w-32 text-right"
                          disabled={!row.checked}
                        />
                        {/* Le moyen appartient à la ligne : le locataire peut virer son loyer et
                            poser ses charges en espèces le même jour. */}
                        <select
                          value={row.method}
                          onChange={(e) => setRow(row.key, { method: e.target.value as PaymentMethod })}
                          aria-label={`Moyen de paiement — ${row.label || "ligne libre"}`}
                          disabled={!row.checked}
                          className="h-[32px] w-32 rounded border border-border-strong bg-surface px-2 text-body-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
                        >
                          {METHODS.map((m) => (
                            <option key={m.key} value={m.key}>{m.label}</option>
                          ))}
                        </select>
                      </div>
                      {row.kind === "libre" && (
                        <button
                          type="button"
                          aria-label="Retirer cette ligne"
                          onClick={() => setRows((rs) => rs.filter((r) => r.key !== row.key))}
                          className="rounded p-1.5 text-ink-muted hover:text-danger-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                        >
                          <Trash2 size={15} />
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>

            {canAddFree && (
              <Button variant="ghost" onClick={addFreeRow} className="w-full sm:w-auto">
                <Plus size={16} /> Ajouter une ligne
              </Button>
            )}

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Date du paiement" htmlFor="col-date" required>
                <Input id="col-date" type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />
              </Field>
              <div className="flex flex-col gap-1.5">
                <span className="font-label-sm text-ink">
                  Moyen de paiement{" "}
                  <span className="font-normal text-ink-muted">— applique à toutes les lignes</span>
                </span>
                <div className="flex flex-wrap gap-2">
                  {METHODS.map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => { setMethod(m.key); setRows((rs) => rs.map((r) => ({ ...r, method: m.key }))); }}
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
            </div>

            {invalid.length > 0 && (
              <p role="alert" className="text-body-sm text-danger-fg">
                {invalid.length} ligne{invalid.length > 1 ? "s" : ""} à corriger : un montant manquant, supérieur
                au reste dû, ou un libellé vide.
              </p>
            )}

            <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3 sm:flex-row sm:items-center sm:justify-between">
              <span className="font-label-md text-ink">Total à encaisser : {formatFcfa(total)}</span>
              <Button
                onClick={submit}
                disabled={selected.length === 0 || invalid.length > 0 || submitting || paidAt === ""}
                className="w-full sm:w-auto"
              >
                {submitting ? "Enregistrement…" : "Encaisser"}
              </Button>
            </div>
          </>
        )}
    </div>
  );
}
