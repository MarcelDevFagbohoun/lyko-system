"use client";

import * as React from "react";
import Link from "next/link";
import { FileDown, Building2, ChevronDown, ChevronUp, Zap, Droplets } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { ApiError, openAuthenticatedPdf } from "@/lib/api/client";
import { currentMonth, monthLabel, shiftMonth } from "@/lib/api/meterCycle";
import {
  getMonthlyRecap,
  getPropertyRecap,
  recapPdfUrl,
  type MonthlyRecap,
  type PropertyRecap,
} from "@/lib/api/meterRecap";
import type { UtilityKind } from "@/lib/api/meters";
import { formatFcfa } from "@/lib/utils";
import { ChargesTabs } from "@/components/charges/charges-tabs";
import { MonthFilters } from "@/components/charges/month-filters";
import { RequireAuth } from "@/components/auth/require-auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/lib/toast/toast-context";

/**
 * Charges locatives, étape 5/5 — le récapitulatif mensuel (spécification du 2026-12-07).
 *
 * Tout ce module converge vers une seule ligne :
 *
 *     reste à récupérer = avancé − encaissé − écart laissé au propriétaire
 *
 * C'est l'argent du cabinet qui dort dehors. Le reste de l'écran existe pour qu'on puisse descendre
 * de ce chiffre jusqu'au compteur qui l'explique : bien, puis unité, puis compteur.
 */
export function RecapView() {
  return (
    <RequireAuth permission="charges">
      <RecapContent />
    </RequireAuth>
  );
}

function RecapContent() {
  const { accessToken } = useAuth();
  const toast = useToast();
  const [month, setMonth] = React.useState(currentMonth());
  const [utilityType, setUtilityType] = React.useState<UtilityKind | "tous">("tous");
  const [recap, setRecap] = React.useState<MonthlyRecap | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [openId, setOpenId] = React.useState<number | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    setError(null);
    getMonthlyRecap(accessToken, month, { utilityType: utilityType === "tous" ? null : utilityType })
      .then(setRecap)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger le récapitulatif."));
  }, [accessToken, month, utilityType]);

  async function exportPdf() {
    if (!accessToken) return;
    try {
      await openAuthenticatedPdf(
        recapPdfUrl(month, { utilityType: utilityType === "tous" ? null : utilityType }),
        accessToken,
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Impossible de générer le PDF.");
    }
  }

  const t = recap?.totals;

  return (
    <div className="min-h-screen bg-canvas">
      <div className="content-shell flex flex-col gap-6 py-10">
        <div>
          <h1 className="font-display text-headline-xl text-ink">Récapitulatif mensuel</h1>
          <p className="text-body-md text-ink-soft">
            Ce que l&apos;entreprise a avancé sur les compteurs, ce qu&apos;elle a revu, et ce qui reste dehors.
          </p>
        </div>
        <ChargesTabs />

        <MonthFilters month={month} onMonthChange={setMonth} utilityType={utilityType} onUtilityChange={setUtilityType}>
          <Button variant="secondary" onClick={exportPdf} disabled={!recap}>
            <FileDown size={18} /> Exporter en PDF
          </Button>
        </MonthFilters>

        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {!recap && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {recap && t && (
          <>
            <Card>
              <CardContent className="flex flex-col gap-3 py-5">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
                  <Figure label="Avancé par l'entreprise" value={formatFcfa(t.advanced)} />
                  <Figure label="Facturé aux locataires" value={formatFcfa(t.billed)} />
                  <Figure label="Encaissé" value={formatFcfa(t.collected)} tone="success" />
                  <Figure
                    label="Reste à récupérer"
                    value={formatFcfa(t.outstanding)}
                    tone={t.outstanding > 0 ? "danger" : "success"}
                    strong
                  />
                </dl>
                <p className="text-body-xs text-ink-muted">
                  Reste à récupérer = avancé − encaissé − écarts laissés aux propriétaires (
                  {formatFcfa(t.ownerAmount)}).
                  {/* Le reporté est SIGNÉ : positif, c'est de l'avance pas encore récupérée (du crédit
                      sur une carte) ; négatif, les locataires ont déjà payé plus que l'avancé. Les
                      deux se disent très différemment. */}
                  {t.carriedOut > 0 && (
                    <>
                      {" "}
                      Les {formatFcfa(t.carriedOut)} reportés sur {monthLabel(shiftMonth(month, 1))} n&apos;en
                      sont pas déduits : ils ne sont pas récupérés non plus, ils attendent.
                    </>
                  )}
                  {t.carriedOut < 0 && (
                    <>
                      {" "}
                      Les locataires ont réglé {formatFcfa(-t.carriedOut)} de plus que ce qui a été avancé ce
                      mois-ci ; ce surplus est repris sur {monthLabel(shiftMonth(month, 1))}.
                    </>
                  )}
                </p>
                {t.registeredAmountDue > 0 && (
                  <p className="text-body-xs text-ink-muted">
                    En plus, {formatFcfa(t.registeredAmountDue)} d&apos;impayés constatés sur les compteurs que
                    les locataires paient eux-mêmes — dus à la régie, pas au cabinet.
                  </p>
                )}
              </CardContent>
            </Card>

            {recap.properties.length === 0 ? (
              <Card>
                <CardContent className="py-6">
                  <p className="text-body-md text-ink-muted">Aucun bien avec des compteurs sur cette période.</p>
                </CardContent>
              </Card>
            ) : (
              <ul className="flex flex-col gap-3">
                {recap.properties.map((p) => {
                  const open = openId === p.propertyId;
                  return (
                    <li key={p.propertyId}>
                      <Card>
                        <CardContent className="flex flex-col gap-3 py-4">
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="flex min-w-0 flex-col gap-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <Building2 size={16} className="shrink-0 text-ink-muted" />
                                <Link href={`/espace/biens/${p.propertyId}`} className="font-label-sm text-ink hover:underline">
                                  {p.propertyCode}
                                </Link>
                                {p.propertyAddress && (
                                  <span className="break-words text-body-xs text-ink-muted">{p.propertyAddress}</span>
                                )}
                                {p.registered.trouble > 0 && (
                                  <Badge variant="warning">
                                    {p.registered.trouble} compteur{p.registered.trouble > 1 ? "s" : ""} en souffrance
                                  </Badge>
                                )}
                              </div>
                              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
                                <Figure label="Avancé" value={formatFcfa(p.advanced)} small />
                                <Figure label="Facturé" value={formatFcfa(p.billed)} small />
                                <Figure label="Encaissé" value={formatFcfa(p.collected)} small tone="success" />
                                <Figure
                                  label="Reste"
                                  value={formatFcfa(p.outstanding)}
                                  small
                                  tone={p.outstanding > 0 ? "danger" : "success"}
                                />
                              </dl>
                            </div>
                            <Button
                              variant="secondary"
                              aria-expanded={open}
                              onClick={() => setOpenId(open ? null : p.propertyId)}
                            >
                              {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                              {open ? "Replier" : "Détail"}
                            </Button>
                          </div>

                          {open && (
                            <PropertyDetail
                              propertyId={p.propertyId}
                              month={month}
                              utilityType={utilityType === "tous" ? null : utilityType}
                              accessToken={accessToken}
                            />
                          )}
                        </CardContent>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Figure({
  label,
  value,
  tone,
  strong,
  small,
}: {
  label: string;
  value: string;
  tone?: "success" | "danger";
  strong?: boolean;
  small?: boolean;
}) {
  return (
    <div>
      <dt className="text-body-xs text-ink-muted">{label}</dt>
      <dd
        className={`${small ? "text-body-sm" : strong ? "font-label-lg" : "font-label-sm"} ${
          tone === "danger" ? "text-danger-fg" : tone === "success" ? "text-success-fg" : "text-ink"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

/** Le détail du bien : unité par unité, compteur par compteur, plus son solde depuis toujours. */
function PropertyDetail({
  propertyId,
  month,
  utilityType,
  accessToken,
}: {
  propertyId: number;
  month: string;
  utilityType: UtilityKind | null;
  accessToken: string | null;
}) {
  const [detail, setDetail] = React.useState<PropertyRecap | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    getPropertyRecap(accessToken, month, propertyId, { utilityType })
      .then(setDetail)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Détail indisponible."));
  }, [accessToken, month, propertyId, utilityType]);

  if (error) return <p role="alert" className="text-body-sm text-danger-fg">{error}</p>;
  if (!detail) return <p className="text-body-sm text-ink-muted">Chargement du détail…</p>;

  const b = detail.balance;

  return (
    <div className="flex flex-col gap-4 border-t border-border pt-3">
      {detail.units.map((unit) => (
        <section key={unit.unitId ?? "commun"} className="flex flex-col gap-1.5">
          <h3 className="font-label-sm text-ink-soft">
            {unit.unitId === null
              ? "Parties communes"
              : `${unit.unitCode}${unit.unitDesignation ? ` · ${unit.unitDesignation}` : ""}`}
            {unit.renterName && <span className="font-normal text-ink-muted"> — {unit.renterName}</span>}
          </h3>
          <ul className="flex flex-col gap-1">
            {unit.meters.map((m) => {
              const Icon = m.utilityType === "sbee" ? Zap : Droplets;
              return (
                <li
                  key={m.meterId}
                  className="flex flex-wrap items-baseline justify-between gap-2 rounded border border-border bg-surface-muted px-3 py-2 text-body-sm"
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-ink">
                    <Icon size={14} className="shrink-0 text-ink-muted" />
                    {m.kind === "decompteur" ? "Décompteur" : "Compteur"} {m.meterNumber ?? ""}
                    {!m.managed && <Badge variant="neutral">Enregistré</Badge>}
                  </span>
                  <span className="shrink-0 text-right text-body-xs text-ink-muted">
                    {/* Le séparateur n'apparaît que s'il y a bien quelque chose après lui. */}
                    {m.advanced > 0 && (
                      <>
                        avancé {formatFcfa(m.advanced)}
                        {m.reading || m.check ? " · " : ""}
                      </>
                    )}
                    {m.reading && (
                      <>
                        {m.reading.consumption} consommés · facturé {formatFcfa(m.reading.chargeAmount ?? m.reading.amount)}
                        {m.reading.lossShare > 0 ? ` (dont ${formatFcfa(m.reading.lossShare)} d'écart)` : ""} ·
                        réglé {formatFcfa(m.reading.paid)}
                      </>
                    )}
                    {m.check && (
                      <>
                        {m.check.statusLabel.toLowerCase()}
                        {m.check.amountDue != null ? ` · ${formatFcfa(m.check.amountDue)} dus à la régie` : ""}
                      </>
                    )}
                    {!m.reading && !m.check && m.advanced === 0 && "rien ce mois-ci"}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ))}

      {/* Le solde du bien : cumulé depuis toujours, pas seulement ce mois-ci. */}
      <div className="rounded-lg border border-border-strong bg-surface p-3">
        <h3 className="font-label-sm text-ink">Solde du bien, depuis le début</h3>
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
          <Figure label="Avancé en tout" value={formatFcfa(b.advanced)} small />
          <Figure label="Encaissé en tout" value={formatFcfa(b.collected)} small tone="success" />
          <Figure label="Laissé au propriétaire" value={formatFcfa(b.ownerAmount)} small />
          <Figure
            label="Reste dehors"
            value={formatFcfa(b.outstanding)}
            small
            tone={b.outstanding > 0 ? "danger" : "success"}
          />
        </dl>
        <p className="mt-2 text-body-xs text-ink-muted">
          Dont {formatFcfa(b.unpaidByRenters)} encore dus par les locataires.
          {/* Le report est signé : avance pas encore récupérée d'un côté, trop-perçu de l'autre. */}
          {b.carried > 0 && <> {formatFcfa(b.carried)} d&apos;avance restent reportés sur le mois suivant.</>}
          {b.carried < 0 && (
            <> {formatFcfa(-b.carried)} ont été réglés au-delà de l&apos;avance, et sont repris sur le mois suivant.</>
          )}
        </p>
      </div>
    </div>
  );
}
