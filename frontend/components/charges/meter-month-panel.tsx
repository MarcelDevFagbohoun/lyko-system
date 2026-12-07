"use client";

import * as React from "react";
import { Zap, Droplets, Plus, Check, Trash2, Camera, Receipt, AlertTriangle } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  getPropertyMonth,
  getReadingContext,
  recordMeterInvoice,
  payMeterInvoice,
  deleteMeterInvoice,
  recordMeterReading,
  deleteMeterReading,
  monthLabel,
  PAYMENT_METHOD_LABELS,
  type CycleGroup,
  type CycleMeter,
  type MeterInvoice,
  type MeterReading,
  type PaymentMethod,
  type PropertyMonth,
  type ReadingContext,
} from "@/lib/api/meterCycle";
import { formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";

/**
 * Charges locatives, étape 2/5 — le mois d'un bien, compteur géré par compteur géré
 * (spécification du 2026-12-07).
 *
 * Un compteur géré coûte de l'argent à l'entreprise tant qu'elle ne l'a pas récupéré : chaque bloc
 * montre donc les deux côtés l'un en face de l'autre — ce qui a été AVANCÉ (facture de la régie ou
 * recharges) et ce qui est RÉCUPÉRÉ (relevés des décompteurs, qui créent les factures des
 * locataires) — puis l'écart entre les deux. L'écart n'est encore que constaté : sa répartition
 * entre propriétaire et locataires vient à l'étape 3.
 *
 * Utilisé par la fiche du bien ET par l'écran « À faire », pour que l'agent fasse le travail là où
 * il le voit, sans naviguer.
 */

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const PAYMENT_METHODS: PaymentMethod[] = ["especes", "mobile_money", "virement", "cheque"];

function UtilityIcon({ utilityType, className }: { utilityType: "sbee" | "soneb"; className?: string }) {
  const Icon = utilityType === "sbee" ? Zap : Droplets;
  return <Icon size={16} className={className ?? "shrink-0 text-ink-muted"} />;
}

function meterTitle(meter: CycleMeter) {
  const kind = meter.kind === "decompteur" ? "Décompteur" : "Compteur";
  return `${kind}${meter.meterNumber ? ` ${meter.meterNumber}` : ""}`;
}

function placeLabel(meter: CycleMeter) {
  if (!meter.unitId) return "parties communes";
  return meter.unitDesignation ? `${meter.unitCode} · ${meter.unitDesignation}` : (meter.unitCode ?? "unité");
}

export function MeterMonthPanel({
  propertyId,
  month,
  accessToken,
  canManage,
  onChanged,
}: {
  propertyId: number;
  month: string;
  accessToken: string | null;
  canManage: boolean;
  /** Prévient l'écran hôte (compteurs « à faire » d'un autre bloc, bandeau de totaux…). */
  onChanged?: () => void;
}) {
  const [data, setData] = React.useState<PropertyMonth | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken) return;
    setError(null);
    getPropertyMonth(accessToken, month, propertyId)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger le mois."));
  }, [accessToken, month, propertyId]);
  React.useEffect(load, [load]);

  const refresh = React.useCallback(() => {
    load();
    onChanged?.();
  }, [load, onChanged]);

  if (error) return <p role="alert" className="text-body-sm text-danger-fg">{error}</p>;
  if (!data) return <p className="text-body-sm text-ink-muted">Chargement…</p>;

  if (data.groups.length === 0 && data.orphanSubMeters.length === 0) {
    return (
      <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
        Aucun compteur géré sur ce bien : rien à avancer ni à relever ce mois-ci. Les compteurs payés
        directement par les locataires se suivent à part.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {data.groups.map((group) => (
        <GroupBlock
          key={group.meter.id}
          group={group}
          month={month}
          accessToken={accessToken}
          canManage={canManage}
          onChanged={refresh}
        />
      ))}

      {data.orphanSubMeters.length > 0 && (
        <section className="flex flex-col gap-2 rounded-lg border border-warning bg-warning-subtle p-3">
          <h4 className="flex items-center gap-2 font-label-sm text-ink">
            <AlertTriangle size={16} /> Décompteurs sans compteur géré
          </h4>
          <p className="text-body-xs text-ink-soft">
            Leur compteur parent a été remplacé ou n&apos;est plus payé par l&apos;entreprise. Ils restent à
            relever : ce que mesure le décompteur est dû par le locataire dans tous les cas.
          </p>
          {data.orphanSubMeters.map((sub) => (
            <SubMeterRow
              key={sub.id}
              sub={sub}
              reading={data.orphanReadings.find((r) => r.meterId === sub.id)}
              month={month}
              accessToken={accessToken}
              canManage={canManage}
              onChanged={refresh}
            />
          ))}
        </section>
      )}
    </div>
  );
}

function GroupBlock({
  group,
  month,
  accessToken,
  canManage,
  onChanged,
}: {
  group: CycleGroup;
  month: string;
  accessToken: string | null;
  canManage: boolean;
  onChanged: () => void;
}) {
  const [addingInvoice, setAddingInvoice] = React.useState(false);
  const { meter } = group;
  const isCard = meter.paymentMode === "carte";

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-3">
      <header className="flex flex-wrap items-center gap-2">
        <UtilityIcon utilityType={meter.utilityType} />
        <span className="font-label-sm text-ink">{meterTitle(meter)}</span>
        <Badge variant="info">Géré</Badge>
        <span className="text-body-xs text-ink-muted">
          {meter.utilityLabel} · {isCard ? "à carte" : "postpayé"} · {placeLabel(meter)}
        </span>
      </header>

      {/* ── Ce que l'entreprise avance ───────────────────────────────── */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-label-sm text-ink-soft">
            {isCard ? "Recharges du mois" : "Facture de la régie"}
          </h4>
          {canManage && !addingInvoice && (isCard || group.todo.invoiceMissing) && (
            <Button variant="secondary" onClick={() => setAddingInvoice(true)}>
              <Plus size={16} /> {isCard ? "Ajouter une recharge" : "Saisir la facture"}
            </Button>
          )}
        </div>

        {group.invoices.length === 0 && !addingInvoice && (
          <p className="text-body-sm text-ink-muted">
            {isCard
              ? "Aucune recharge enregistrée ce mois-ci."
              : `Facture ${monthLabel(month)} pas encore saisie — c'est elle qui dit combien l'entreprise a avancé.`}
          </p>
        )}

        {group.invoices.map((invoice) => (
          <InvoiceRow
            key={invoice.id}
            invoice={invoice}
            unitOfMeasure={meter.unitOfMeasure}
            accessToken={accessToken}
            canManage={canManage}
            onChanged={onChanged}
          />
        ))}

        {canManage && addingInvoice && (
          <InvoiceForm
            meter={meter}
            month={month}
            accessToken={accessToken}
            onDone={() => { setAddingInvoice(false); onChanged(); }}
            onCancel={() => setAddingInvoice(false)}
          />
        )}
      </div>

      {/* ── Ce que les locataires doivent ────────────────────────────── */}
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        <h4 className="font-label-sm text-ink-soft">
          Relevés des décompteurs{group.subMeters.length > 0 ? ` (${group.subMeters.length})` : ""}
        </h4>
        {group.subMeters.length === 0 ? (
          <p className="text-body-sm text-ink-muted">
            Aucun décompteur rattaché : toute la consommation de ce compteur reste à la charge du
            propriétaire tant qu&apos;aucun décompteur ne la répartit.
          </p>
        ) : (
          group.subMeters.map((sub) => (
            <SubMeterRow
              key={sub.id}
              sub={sub}
              reading={group.readings.find((r) => r.meterId === sub.id)}
              month={month}
              accessToken={accessToken}
              canManage={canManage}
              onChanged={onChanged}
            />
          ))
        )}
      </div>

      {/* ── Le compte du mois ───────────────────────────────────────── */}
      <dl className="grid grid-cols-1 gap-2 border-t border-border pt-3 text-body-sm sm:grid-cols-3">
        <div>
          <dt className="text-body-xs text-ink-muted">Avancé par l&apos;entreprise</dt>
          <dd className="font-label-sm text-ink">{formatFcfa(group.advanced)}</dd>
        </div>
        <div>
          <dt className="text-body-xs text-ink-muted">Facturé aux locataires</dt>
          <dd className="font-label-sm text-ink">{formatFcfa(group.recovered)}</dd>
        </div>
        <div>
          <dt className="text-body-xs text-ink-muted">Écart</dt>
          <dd className="font-label-sm text-ink">
            {group.variance === null ? (
              <span className="text-ink-muted">
                {group.invoices.length === 0
                  ? isCard
                    ? "aucune recharge saisie"
                    : "facture manquante"
                  : "relevés incomplets"}
              </span>
            ) : group.variance < 0 ? (
              <span className="text-danger-fg">{formatFcfa(group.variance)} — à vérifier</span>
            ) : (
              formatFcfa(group.variance)
            )}
          </dd>
        </div>
      </dl>
      {group.variance !== null && group.variance < 0 && (
        <p className="text-body-xs text-danger-fg">
          Les décompteurs mesurent plus que la facture du compteur : c&apos;est presque toujours une erreur
          de relevé ou un index mal repris, pas une vraie perte.
        </p>
      )}
      {group.variance !== null && group.variance > 0 && meter.defaultVarianceBearer && (
        <p className="text-body-xs text-ink-muted">
          Réglage de ce compteur : l&apos;écart est supporté par{" "}
          {meter.defaultVarianceBearer === "proprietaire" ? "le propriétaire" : "les locataires"}
          {meter.defaultVarianceBearer === "locataires"
            ? meter.defaultVarianceSplit === "parts_egales"
              ? ", en parts égales"
              : ", au prorata de la consommation"
            : ""}
          . Sa répartition effective arrive à l&apos;étape suivante du module.
        </p>
      )}
    </section>
  );
}

function InvoiceRow({
  invoice,
  unitOfMeasure,
  accessToken,
  canManage,
  onChanged,
}: {
  invoice: MeterInvoice;
  unitOfMeasure: string;
  accessToken: string | null;
  canManage: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [paying, setPaying] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  async function remove() {
    if (!accessToken) return;
    setBusy(true);
    try {
      await deleteMeterInvoice(accessToken, invoice.id);
      toast.success("Facture supprimée.");
      setConfirmDelete(false);
      onChanged();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Suppression impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-surface-muted px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Receipt size={15} className="shrink-0 text-ink-muted" />
            <span className="font-label-sm text-ink">{formatFcfa(invoice.amount)}</span>
            <Badge variant={invoice.status === "payee" ? "success" : "warning"}>
              {invoice.status === "payee" ? "Réglée" : "À payer"}
            </Badge>
            {invoice.docType === "recharge" && <Badge variant="neutral">Recharge</Badge>}
          </div>
          <p className="break-words text-body-xs text-ink-muted">
            {invoice.invoiceNumber ? `N° ${invoice.invoiceNumber} · ` : ""}
            {invoice.billedConsumption != null ? `${invoice.billedConsumption} ${unitOfMeasure} facturés · ` : ""}
            {invoice.status === "payee" && invoice.paidAt
              ? `réglée le ${invoice.paidAt}${invoice.paymentMethod ? ` (${PAYMENT_METHOD_LABELS[invoice.paymentMethod]})` : ""}`
              : invoice.dueDate
                ? `à payer avant le ${invoice.dueDate}`
                : "pas encore réglée"}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {invoice.documentUrl && (
            <a href={invoice.documentUrl} target="_blank" rel="noreferrer" className="text-body-sm text-primary underline">
              Justificatif
            </a>
          )}
          {canManage && invoice.status === "a_payer" && !paying && (
            <>
              <Button onClick={() => setPaying(true)}>
                <Check size={16} /> Régler
              </Button>
              <Button variant="ghost" aria-label="Supprimer la facture" onClick={() => setConfirmDelete(true)}>
                <Trash2 size={16} />
              </Button>
            </>
          )}
        </div>
      </div>

      {paying && (
        <PayForm
          invoice={invoice}
          accessToken={accessToken}
          onDone={() => { setPaying(false); onChanged(); }}
          onCancel={() => setPaying(false)}
        />
      )}

      <ConfirmDialog
        open={confirmDelete}
        icon={Trash2}
        title="Supprimer cette facture ?"
        description={`${formatFcfa(invoice.amount)} — à n'utiliser qu'en cas d'erreur de saisie. Elle n'a pas encore été réglée, donc rien n'a été sorti de la caisse.`}
        confirmLabel="Supprimer"
        confirmVariant="danger"
        busy={busy}
        onConfirm={remove}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

function PayForm({
  invoice,
  accessToken,
  onDone,
  onCancel,
}: {
  invoice: MeterInvoice;
  accessToken: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [method, setMethod] = React.useState<PaymentMethod>("especes");
  const [paidAt, setPaidAt] = React.useState(todayIso());
  const [busy, setBusy] = React.useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!accessToken) return;
    setBusy(true);
    try {
      await payMeterInvoice(accessToken, invoice.id, { paymentMethod: method, paidAt });
      toast.success("Réglée. La dépense est entrée dans le journal du bien.");
      onDone();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Règlement impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded border border-border-strong bg-surface p-3">
      <p className="text-body-xs text-ink-muted">
        Régler {formatFcfa(invoice.amount)} : l&apos;argent sort vraiment, la dépense est enregistrée au nom du
        bien et sera récupérée chez les locataires d&apos;après les relevés.
      </p>
      <div className="flex flex-col gap-1.5">
        <span className="font-label-sm text-ink">Mode de règlement</span>
        <div className="flex flex-wrap gap-2">
          {PAYMENT_METHODS.map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setMethod(key)}
              className={
                method === key
                  ? "rounded-full border border-primary bg-primary px-3 py-1.5 text-body-sm font-medium text-white"
                  : "rounded-full border border-border-strong bg-surface px-3 py-1.5 text-body-sm text-ink-soft hover:border-primary"
              }
            >
              {PAYMENT_METHOD_LABELS[key]}
            </button>
          ))}
        </div>
      </div>
      <Field label="Date du règlement" htmlFor={`paid-${invoice.id}`} required>
        <Input id={`paid-${invoice.id}`} type="date" value={paidAt} onChange={(e) => setPaidAt(e.target.value)} required />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>{busy ? "Enregistrement…" : "Confirmer le règlement"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Annuler</Button>
      </div>
    </form>
  );
}

function InvoiceForm({
  meter,
  month,
  accessToken,
  onDone,
  onCancel,
}: {
  meter: CycleMeter;
  month: string;
  accessToken: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const isCard = meter.paymentMode === "carte";
  const [amount, setAmount] = React.useState("");
  const [invoiceNumber, setInvoiceNumber] = React.useState("");
  const [indexStart, setIndexStart] = React.useState("");
  const [indexEnd, setIndexEnd] = React.useState("");
  const [dueDate, setDueDate] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const [busy, setBusy] = React.useState(false);

  const consumption =
    indexStart !== "" && indexEnd !== "" && Number(indexEnd) >= Number(indexStart)
      ? Number(indexEnd) - Number(indexStart)
      : null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!accessToken) return;
    setBusy(true);
    try {
      await recordMeterInvoice(
        accessToken,
        meter.id,
        {
          periodMonth: month,
          amount: Number(amount),
          indexStart: isCard || indexStart === "" ? null : Number(indexStart),
          indexEnd: isCard || indexEnd === "" ? null : Number(indexEnd),
          invoiceNumber: invoiceNumber || null,
          dueDate: dueDate || null,
        },
        file,
      );
      toast.success(isCard ? "Recharge enregistrée." : "Facture enregistrée.");
      onDone();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded border border-border-strong bg-surface p-3">
      <p className="text-body-xs text-ink-muted">
        {isCard
          ? `Recharge de ${monthLabel(month)} — notez chaque recharge au fur et à mesure : c'est ce que l'entreprise a sorti pour ce compteur.`
          : `Facture de ${monthLabel(month)} — un seul document par compteur et par mois.`}
      </p>

      <Field label="Montant (FCFA)" htmlFor={`amount-${meter.id}`} required>
        <Input
          id={`amount-${meter.id}`}
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          required
        />
      </Field>

      {!isCard && (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={`Index de début (${meter.unitOfMeasure})`} htmlFor={`is-${meter.id}`} hint="Tel qu'il figure sur la facture">
              <Input id={`is-${meter.id}`} type="number" min={0} step="any" value={indexStart} onChange={(e) => setIndexStart(e.target.value)} />
            </Field>
            <Field label={`Index de fin (${meter.unitOfMeasure})`} htmlFor={`ie-${meter.id}`}>
              <Input id={`ie-${meter.id}`} type="number" min={0} step="any" value={indexEnd} onChange={(e) => setIndexEnd(e.target.value)} />
            </Field>
          </div>
          {consumption !== null && (
            <p className="text-body-xs text-ink-soft">
              La régie facture {consumption} {meter.unitOfMeasure} — c&apos;est ce chiffre qui se compare au
              total des décompteurs.
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Numéro de facture" htmlFor={`no-${meter.id}`}>
              <Input id={`no-${meter.id}`} value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} maxLength={50} />
            </Field>
            <Field label="À payer avant le" htmlFor={`due-${meter.id}`}>
              <Input id={`due-${meter.id}`} type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
            </Field>
          </div>
        </>
      )}

      <Field
        label={isCard ? "Reçu de recharge (optionnel)" : "Facture scannée ou photo (optionnel)"}
        htmlFor={`doc-${meter.id}`}
        hint="PNG, JPEG, WEBP ou PDF, 5 Mo maximum"
      >
        <Input
          id={`doc-${meter.id}`}
          type="file"
          accept="image/png,image/jpeg,image/webp,application/pdf"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
      </Field>

      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || amount === ""}>{busy ? "Enregistrement…" : "Enregistrer"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Annuler</Button>
      </div>
    </form>
  );
}

function SubMeterRow({
  sub,
  reading,
  month,
  accessToken,
  canManage,
  onChanged,
}: {
  sub: CycleMeter;
  reading: MeterReading | undefined;
  month: string;
  accessToken: string | null;
  canManage: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [reading_, setReading] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  // Les relevés se suivent : on ne peut pas en insérer un avant un relevé déjà enregistré, sinon
  // l'index de début du suivant, déjà figé, ne correspondrait plus à rien.
  const blockedByLater = !reading && !!sub.lastReadingMonth && sub.lastReadingMonth >= month;

  async function remove() {
    if (!accessToken || !reading) return;
    setBusy(true);
    try {
      await deleteMeterReading(accessToken, reading.id, "Erreur de saisie");
      toast.success("Relevé supprimé, ainsi que la facture du locataire.");
      setConfirmDelete(false);
      onChanged();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Suppression impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-surface-muted px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <UtilityIcon utilityType={sub.utilityType} />
            <span className="font-label-sm text-ink">{meterTitle(sub)}</span>
            <span className="text-body-xs text-ink-muted">{placeLabel(sub)}</span>
            {reading ? (
              <Badge variant="success">Relevé</Badge>
            ) : blockedByLater ? (
              <Badge variant="neutral">Relevé postérieur</Badge>
            ) : (
              <Badge variant="warning">À relever</Badge>
            )}
          </div>
          {reading ? (
            <p className="break-words text-body-xs text-ink-muted">
              {reading.indexStart} → {reading.indexEnd} {reading.unitOfMeasure} ={" "}
              {reading.consumption} {reading.unitOfMeasure} × {formatFcfa(reading.unitPrice)} ={" "}
              <span className="text-ink">{formatFcfa(reading.amount)}</span>
              {reading.renterName ? ` · ${reading.renterName}` : " · unité vide : rien à facturer"}
              {reading.chargeId
                ? reading.chargeStatus === "payee"
                  ? " · facture réglée"
                  : " · facture envoyée au locataire"
                : ""}
            </p>
          ) : (
            <p className="text-body-xs text-ink-muted">
              {blockedByLater
                ? `Déjà relevé pour ${monthLabel(sub.lastReadingMonth!)} : un relevé ne s'ajoute pas avant un relevé existant.`
                : sub.unitPrice != null
                  ? `${formatFcfa(sub.unitPrice)} / ${sub.unitOfMeasure}`
                  : "prix unitaire à compléter avant de pouvoir relever"}
              {blockedByLater ? "" : sub.renterName ? ` · ${sub.renterName}` : " · unité vide"}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {reading?.photoUrl && (
            <a href={reading.photoUrl} target="_blank" rel="noreferrer" className="text-body-sm text-primary underline">
              Photo
            </a>
          )}
          {canManage && !reading && !reading_ && !blockedByLater && (
            <Button variant="secondary" onClick={() => setReading(true)} disabled={sub.unitPrice == null}>
              <Camera size={16} /> Relever
            </Button>
          )}
          {canManage && reading && (
            <Button variant="ghost" aria-label="Supprimer le relevé" onClick={() => setConfirmDelete(true)}>
              <Trash2 size={16} />
            </Button>
          )}
        </div>
      </div>

      {reading_ && (
        <ReadingForm
          sub={sub}
          month={month}
          accessToken={accessToken}
          onDone={() => { setReading(false); onChanged(); }}
          onCancel={() => setReading(false)}
        />
      )}

      <ConfirmDialog
        open={confirmDelete}
        icon={Trash2}
        title="Supprimer ce relevé ?"
        description="La facture du locataire issue de ce relevé sera supprimée avec lui. Impossible si un règlement, même partiel, a déjà été reçu."
        confirmLabel="Supprimer"
        confirmVariant="danger"
        busy={busy}
        onConfirm={remove}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

function ReadingForm({
  sub,
  month,
  accessToken,
  onDone,
  onCancel,
}: {
  sub: CycleMeter;
  month: string;
  accessToken: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [context, setContext] = React.useState<ReadingContext | null>(null);
  const [indexEnd, setIndexEnd] = React.useState("");
  const [readingDate, setReadingDate] = React.useState(todayIso());
  const [photo, setPhoto] = React.useState<File | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    getReadingContext(accessToken, sub.id, month)
      .then(setContext)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de préparer le relevé."));
  }, [accessToken, sub.id, month]);

  const consumption =
    context && indexEnd !== "" && Number(indexEnd) >= context.indexStart ? Number(indexEnd) - context.indexStart : null;
  const amount = consumption !== null && context?.unitPrice != null ? Math.round(consumption * context.unitPrice) : null;
  const goesBackwards = context && indexEnd !== "" && Number(indexEnd) < context.indexStart;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!accessToken) return;
    setBusy(true);
    try {
      await recordMeterReading(accessToken, sub.id, { periodMonth: month, indexEnd: Number(indexEnd), readingDate }, photo);
      toast.success(
        context?.leaseId
          ? "Relevé enregistré. La facture du locataire est créée."
          : "Relevé enregistré. Unité vide : aucune facture créée.",
      );
      onDone();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  }

  if (error) return <p role="alert" className="text-body-sm text-danger-fg">{error}</p>;
  if (!context) return <p className="text-body-sm text-ink-muted">Préparation…</p>;
  if (context.blockedByLaterReading) {
    return (
      <div className="flex flex-col gap-2 rounded border border-border-strong bg-surface p-3">
        <p className="text-body-sm text-ink">
          Ce décompteur est déjà relevé pour {monthLabel(context.blockedByLaterReading)}. Un relevé ne
          s&apos;ajoute jamais avant un relevé existant : corrigez en partant du plus récent.
        </p>
        <Button type="button" variant="ghost" onClick={onCancel}>Fermer</Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded border border-border-strong bg-surface p-3">
      <p className="text-body-xs text-ink-muted">
        Index de départ : <span className="text-ink">{context.indexStart} {context.unitOfMeasure}</span>
        {context.lastMonth ? ` (relevé de ${monthLabel(context.lastMonth)})` : " (index de pose du compteur)"}. Il est
        repris automatiquement : c&apos;est ce qui garantit qu&apos;aucune consommation n&apos;est comptée deux fois.
      </p>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field
          label={`Index relevé (${context.unitOfMeasure})`}
          htmlFor={`idx-${sub.id}`}
          required
          error={goesBackwards ? "Inférieur au dernier index : vérifiez, ou changez le compteur." : undefined}
        >
          <Input
            id={`idx-${sub.id}`}
            type="number"
            min={0}
            step="any"
            inputMode="decimal"
            value={indexEnd}
            onChange={(e) => setIndexEnd(e.target.value)}
            required
            autoFocus
          />
        </Field>
        <Field label="Date du relevé" htmlFor={`rd-${sub.id}`} required>
          <Input id={`rd-${sub.id}`} type="date" value={readingDate} onChange={(e) => setReadingDate(e.target.value)} required />
        </Field>
      </div>

      {amount !== null && (
        <p className="rounded border border-border bg-surface-muted px-3 py-2 text-body-sm text-ink">
          {consumption} {context.unitOfMeasure} × {formatFcfa(context.unitPrice ?? 0)} ={" "}
          <span className="font-label-sm">{formatFcfa(amount)}</span>
          {context.renterName ? ` dû par ${context.renterName}` : " — unité vide, rien ne sera facturé"}
        </p>
      )}

      <Field label="Photo du compteur (optionnel)" htmlFor={`photo-${sub.id}`} hint="PNG, JPEG ou WEBP, 5 Mo maximum">
        <Input
          id={`photo-${sub.id}`}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          capture="environment"
          onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
        />
      </Field>

      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || indexEnd === "" || !!goesBackwards}>
          {busy ? "Enregistrement…" : "Enregistrer le relevé"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Annuler</Button>
      </div>
    </form>
  );
}
