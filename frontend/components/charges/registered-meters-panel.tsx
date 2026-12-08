"use client";

import * as React from "react";
import { Zap, Droplets, CheckCircle2, History, AlertTriangle } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  getPropertyChecks,
  getMeterChecks,
  recordMeterCheck,
  CHECK_STATUS_LABELS,
  CHECK_STATUS_VARIANTS,
  type CheckStatus,
  type MeterCheck,
  type PropertyChecks,
  type RegisteredMeter,
} from "@/lib/api/meterChecks";
import { monthLabel } from "@/lib/api/meterCycle";
import { formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { useToast } from "@/lib/toast/toast-context";

/**
 * Charges locatives, étape 4/5 — les compteurs ENREGISTRÉS d'un bien (spécification du 2026-12-07).
 *
 * Ici, l'entreprise ne facture rien : elle constate. L'écran est donc fait pour une seule chose,
 * faite vite, debout devant le compteur — dire dans quel état il est. Trois boutons, et un montant
 * seulement quand il y a une facture impayée, parce que c'est ce chiffre-là qu'on relira le jour où
 * le locataire partira et qu'il faudra décider si sa caution SBEE/SONEB lui revient.
 */

const STATUSES: CheckStatus[] = ["a_jour", "impaye", "coupe"];

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function UtilityIcon({ utilityType }: { utilityType: "sbee" | "soneb" }) {
  const Icon = utilityType === "sbee" ? Zap : Droplets;
  return <Icon size={16} className="shrink-0 text-ink-muted" />;
}

function placeLabel(meter: { unitCode: string | null; unitDesignation: string | null; unitId: number | null }) {
  if (!meter.unitId) return "parties communes";
  return meter.unitDesignation ? `${meter.unitCode} · ${meter.unitDesignation}` : (meter.unitCode ?? "unité");
}

export function RegisteredMetersPanel({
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
  onChanged?: () => void;
}) {
  const [data, setData] = React.useState<PropertyChecks | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken) return;
    setError(null);
    getPropertyChecks(accessToken, month, propertyId)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger les compteurs."));
  }, [accessToken, month, propertyId]);
  React.useEffect(load, [load]);

  const refresh = React.useCallback(() => {
    load();
    onChanged?.();
  }, [load, onChanged]);

  if (error) return <p role="alert" className="text-body-sm text-danger-fg">{error}</p>;
  if (!data) return <p className="text-body-sm text-ink-muted">Chargement…</p>;

  if (data.meters.length === 0) {
    return (
      <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
        Aucun compteur enregistré sur ce bien : tous les compteurs sont payés par l&apos;entreprise et suivis
        dans « Le mois des compteurs gérés ».
      </p>
    );
  }

  const pending = data.meters.filter((m) => !m.check).length;

  return (
    <div className="flex flex-col gap-3">
      {/* Le « quoi » est dit par l'écran qui héberge ce panneau ; ici, seulement le « pourquoi » et
          ce qui reste à faire — sans quoi la même phrase apparaîtrait deux fois à l'écran. */}
      <p className="text-body-xs text-ink-muted">
        Un impayé qu&apos;on laisse courir finit en coupure, et une caution ne devrait pas partir à
        quelqu&apos;un qui laisse une ardoise à la régie.
        {pending > 0 && (
          <span className="text-ink">
            {" "}
            {pending} sur {data.meters.length} reste{pending > 1 ? "nt" : ""} à vérifier pour {monthLabel(month)}.
          </span>
        )}
      </p>

      {data.meters.map((meter) => (
        <MeterRow key={meter.id} meter={meter} month={month} accessToken={accessToken} canManage={canManage} onChanged={refresh} />
      ))}
    </div>
  );
}

function MeterRow({
  meter,
  month,
  accessToken,
  canManage,
  onChanged,
}: {
  meter: RegisteredMeter;
  month: string;
  accessToken: string | null;
  canManage: boolean;
  onChanged: () => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const [showHistory, setShowHistory] = React.useState(false);
  const check = meter.check;

  // Le dernier état connu d'un mois antérieur ne remplace pas la vérification du mois, mais il doit
  // se voir : un compteur coupé en octobre et pas revérifié est une urgence, pas un oubli anodin.
  const stale = !check && meter.lastKnown && meter.lastKnown.status !== "a_jour" ? meter.lastKnown : null;

  return (
    <div className="flex flex-col gap-2 rounded border border-border bg-surface-muted px-3 py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <UtilityIcon utilityType={meter.utilityType} />
            <span className="font-label-sm text-ink">Compteur {meter.meterNumber ?? "sans numéro"}</span>
            <span className="text-body-xs text-ink-muted">
              {meter.utilityLabel} · {placeLabel(meter)}
            </span>
            {check ? (
              <Badge variant={CHECK_STATUS_VARIANTS[check.status]}>{check.statusLabel}</Badge>
            ) : (
              <Badge variant="neutral">À vérifier</Badge>
            )}
          </div>
          <p className="break-words text-body-xs text-ink-muted">
            {check ? (
              <>
                Vérifié le {check.checkedOn}
                {check.amountDue != null ? ` · ${formatFcfa(check.amountDue)} dus à la régie` : ""}
                {check.renterName ? ` · ${check.renterName}` : " · unité vide"}
                {check.notes ? ` · ${check.notes}` : ""}
              </>
            ) : (
              <>
                Pas encore vérifié pour {monthLabel(month)}
                {meter.renterName ? ` · ${meter.renterName}` : " · unité vide"}
              </>
            )}
          </p>
          {stale && (
            <p className="flex items-start gap-1.5 text-body-xs text-danger-fg">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              Dernier état connu ({monthLabel(stale.periodMonth)}) : {stale.statusLabel.toLowerCase()}
              {stale.amountDue != null ? `, ${formatFcfa(stale.amountDue)}` : ""}.
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap gap-2">
          {check?.photoUrl && (
            <a href={check.photoUrl} target="_blank" rel="noreferrer" className="text-body-sm text-primary underline">
              Justificatif
            </a>
          )}
          <Button variant="ghost" aria-label="Historique du compteur" onClick={() => setShowHistory((v) => !v)}>
            <History size={16} />
          </Button>
          {canManage && !editing && (
            <Button variant={check ? "ghost" : "secondary"} onClick={() => setEditing(true)}>
              <CheckCircle2 size={16} /> {check ? "Corriger" : "Vérifier"}
            </Button>
          )}
        </div>
      </div>

      {editing && (
        <CheckForm
          meter={meter}
          month={month}
          existing={check}
          accessToken={accessToken}
          onDone={() => { setEditing(false); onChanged(); }}
          onCancel={() => setEditing(false)}
        />
      )}

      {showHistory && <MeterHistory meterId={meter.id} accessToken={accessToken} />}
    </div>
  );
}

function CheckForm({
  meter,
  month,
  existing,
  accessToken,
  onDone,
  onCancel,
}: {
  meter: RegisteredMeter;
  month: string;
  existing: MeterCheck | null;
  accessToken: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [status, setStatus] = React.useState<CheckStatus>(existing?.status ?? "a_jour");
  const [amountDue, setAmountDue] = React.useState(existing?.amountDue != null ? String(existing.amountDue) : "");
  const [checkedOn, setCheckedOn] = React.useState(existing?.checkedOn ?? todayIso());
  const [notes, setNotes] = React.useState(existing?.notes ?? "");
  const [photo, setPhoto] = React.useState<File | null>(null);
  const [busy, setBusy] = React.useState(false);

  const needsAmount = status === "impaye";
  const blocked = needsAmount && !(Number(amountDue) > 0);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!accessToken) return;
    setBusy(true);
    try {
      await recordMeterCheck(
        accessToken,
        meter.id,
        {
          periodMonth: month,
          status,
          amountDue: needsAmount ? Number(amountDue) : null,
          checkedOn,
          notes: notes || null,
        },
        photo,
      );
      toast.success(existing ? "Vérification corrigée." : "Vérification enregistrée.");
      onDone();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded border border-border-strong bg-surface p-3">
      <div className="flex flex-col gap-1.5">
        <span className="font-label-sm text-ink">Dans quel état est ce compteur ?</span>
        <div className="flex flex-wrap gap-2">
          {STATUSES.map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setStatus(key)}
              className={
                status === key
                  ? "rounded-full border border-primary bg-primary px-3 py-1.5 text-body-sm font-medium text-white"
                  : "rounded-full border border-border-strong bg-surface px-3 py-1.5 text-body-sm text-ink-soft hover:border-primary"
              }
            >
              {CHECK_STATUS_LABELS[key]}
            </button>
          ))}
        </div>
      </div>

      {needsAmount && (
        <Field
          label="Montant dû à la régie (FCFA)"
          htmlFor={`due-${meter.id}`}
          required
          hint="C’est ce chiffre qu’on relira avant de rendre la caution à la sortie du locataire."
        >
          <Input
            id={`due-${meter.id}`}
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={amountDue}
            onChange={(e) => setAmountDue(e.target.value)}
            required
            autoFocus
          />
        </Field>
      )}

      {status === "coupe" && (
        <p className="rounded border border-danger bg-danger-subtle px-3 py-2 text-body-sm text-ink">
          Un compteur coupé abîme le logement et coûte des frais de rebranchement. Prévenez le locataire
          et le propriétaire sans attendre la fin du mois.
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Vérifié le" htmlFor={`on-${meter.id}`} required>
          <Input id={`on-${meter.id}`} type="date" value={checkedOn} onChange={(e) => setCheckedOn(e.target.value)} required />
        </Field>
        <Field label="Remarque (optionnel)" htmlFor={`notes-${meter.id}`}>
          <Input id={`notes-${meter.id}`} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={255} />
        </Field>
      </div>

      <Field
        label="Photo du compteur ou de la facture (optionnel)"
        htmlFor={`photo-${meter.id}`}
        hint="PNG, JPEG, WEBP ou PDF, 5 Mo maximum"
      >
        <Input
          id={`photo-${meter.id}`}
          type="file"
          accept="image/png,image/jpeg,image/webp,application/pdf"
          capture="environment"
          onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
        />
      </Field>

      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || blocked}>{busy ? "Enregistrement…" : "Enregistrer"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Annuler</Button>
      </div>
    </form>
  );
}

function MeterHistory({ meterId, accessToken }: { meterId: number; accessToken: string | null }) {
  const [checks, setChecks] = React.useState<MeterCheck[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    getMeterChecks(accessToken, meterId)
      .then((res) => setChecks(res.checks))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Historique indisponible."));
  }, [accessToken, meterId]);

  if (error) return <p role="alert" className="text-body-sm text-danger-fg">{error}</p>;
  if (!checks) return <p className="text-body-xs text-ink-muted">Chargement de l&apos;historique…</p>;
  if (checks.length === 0) return <p className="text-body-xs text-ink-muted">Aucune vérification enregistrée.</p>;

  return (
    <ul className="flex flex-col gap-1 rounded border border-border bg-surface p-3">
      {checks.map((check) => (
        <li key={check.id} className="flex flex-wrap items-baseline justify-between gap-2 text-body-sm">
          <span className="text-ink">{monthLabel(check.periodMonth)}</span>
          <span className="text-ink-muted">
            {check.statusLabel}
            {check.amountDue != null ? ` · ${formatFcfa(check.amountDue)}` : ""}
            {check.recordedBy ? ` · ${check.recordedBy}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}
