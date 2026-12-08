"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CheckCircle2, Building2 } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { useCan } from "@/lib/auth/use-can";
import { ApiError } from "@/lib/api/client";
import { getMonthTodo, currentMonth, monthLabel, shiftMonth, type MonthTodo } from "@/lib/api/meterCycle";
import { formatFcfa } from "@/lib/utils";
import { MeterMonthPanel } from "@/components/charges/meter-month-panel";
import { RegisteredMetersPanel } from "@/components/charges/registered-meters-panel";
import { RequireAuth } from "@/components/auth/require-auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

/**
 * Charges locatives, étape 2/5 — l'écran « À faire » (spécification du 2026-12-07).
 *
 * C'est l'écran du matin : un bien par ligne, avec exactement ce qui lui manque ce mois-ci (facture
 * de la régie à saisir, facture à régler, décompteurs à relever). Un bien complet disparaît de la
 * liste — la liste vide est le but, pas une page d'erreur.
 *
 * Chaque ligne se déplie sur le travail lui-même, là où il se voit : pas besoin de naviguer vers la
 * fiche du bien pour saisir une facture ou un relevé.
 */
export function TodoView() {
  return (
    <RequireAuth permission="charges">
      <TodoContent />
    </RequireAuth>
  );
}

function TodoContent() {
  const { accessToken } = useAuth();
  const canManage = useCan("charges_enregistrer");
  const now = currentMonth();
  const [month, setMonth] = React.useState(now);
  const [data, setData] = React.useState<MonthTodo | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [openId, setOpenId] = React.useState<number | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken) return;
    setError(null);
    getMonthTodo(accessToken, month)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger la liste."));
  }, [accessToken, month]);
  React.useEffect(load, [load]);

  const totals = (data?.properties ?? []).reduce(
    (acc, p) => ({
      invoicesMissing: acc.invoicesMissing + p.invoicesMissing,
      invoicesToPay: acc.invoicesToPay + p.invoicesToPay,
      readingsMissing: acc.readingsMissing + p.readingsMissing,
      checksMissing: acc.checksMissing + p.checksMissing,
    }),
    { invoicesMissing: 0, invoicesToPay: 0, readingsMissing: 0, checksMissing: 0 },
  );

  return (
    <div className="min-h-screen bg-canvas">
      <div className="content-shell flex flex-col gap-6 py-10">
        <Link href="/espace/charges" className="inline-flex w-fit items-center gap-1.5 text-body-sm text-ink-muted hover:text-ink">
          <ArrowLeft size={16} />
          Retour aux charges
        </Link>

        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
          <div>
            <h1 className="font-display text-headline-xl text-ink">À faire ce mois-ci</h1>
            <p className="text-body-md text-ink-soft">
              Les compteurs gérés : la facture de la régie à saisir et à régler, les décompteurs à
              relever. Les compteurs enregistrés : leur vérification du mois.
            </p>
          </div>
          <div className="flex items-center gap-1">
            <Button variant="ghost" aria-label="Mois précédent" onClick={() => setMonth(shiftMonth(month, -1))}>
              <ChevronLeft size={16} />
            </Button>
            <span className="min-w-[8.5rem] text-center font-label-sm text-ink">{monthLabel(month)}</span>
            <Button variant="ghost" aria-label="Mois suivant" onClick={() => setMonth(shiftMonth(month, 1))} disabled={month >= now}>
              <ChevronRight size={16} />
            </Button>
          </div>
        </div>

        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {!data && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {data && data.properties.length === 0 && (
          <Card>
            <CardContent className="flex items-center gap-3 py-6">
              <CheckCircle2 size={22} className="shrink-0 text-success-fg" />
              <p className="text-body-md text-ink">
                Rien à faire pour {monthLabel(month)} : toutes les factures sont saisies et réglées, tous
                les décompteurs sont relevés, tous les compteurs enregistrés sont vérifiés.
              </p>
            </CardContent>
          </Card>
        )}

        {data && data.properties.length > 0 && (
          <>
            <div className="flex flex-wrap gap-2">
              {totals.invoicesMissing > 0 && (
                <Badge variant="warning">
                  {totals.invoicesMissing} facture{totals.invoicesMissing > 1 ? "s" : ""} à saisir
                </Badge>
              )}
              {totals.invoicesToPay > 0 && (
                <Badge variant="warning">
                  {totals.invoicesToPay} facture{totals.invoicesToPay > 1 ? "s" : ""} à régler
                </Badge>
              )}
              {totals.readingsMissing > 0 && (
                <Badge variant="info">
                  {totals.readingsMissing} décompteur{totals.readingsMissing > 1 ? "s" : ""} à relever
                </Badge>
              )}
              {totals.checksMissing > 0 && (
                <Badge variant="neutral">
                  {totals.checksMissing} compteur{totals.checksMissing > 1 ? "s" : ""} enregistré
                  {totals.checksMissing > 1 ? "s" : ""} à vérifier
                </Badge>
              )}
            </div>

            <ul className="flex flex-col gap-3">
              {data.properties.map((p) => {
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
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {p.invoicesMissing > 0 && (
                                <Badge variant="warning">
                                  {p.invoicesMissing} facture{p.invoicesMissing > 1 ? "s" : ""} à saisir
                                </Badge>
                              )}
                              {p.invoicesToPay > 0 && (
                                <Badge variant="warning">
                                  {p.invoicesToPay} à régler
                                </Badge>
                              )}
                              {p.readingsMissing > 0 && (
                                <Badge variant="info">
                                  {p.readingsMissing} relevé{p.readingsMissing > 1 ? "s" : ""} à faire
                                </Badge>
                              )}
                              {p.checksMissing > 0 && (
                                <Badge variant="neutral">
                                  {p.checksMissing} à vérifier
                                </Badge>
                              )}
                            </div>
                            <p className="text-body-xs text-ink-muted">
                              Avancé {formatFcfa(p.advanced)} · facturé aux locataires {formatFcfa(p.recovered)}
                            </p>
                          </div>
                          <Button
                            variant="secondary"
                            onClick={() => setOpenId(open ? null : p.propertyId)}
                            aria-expanded={open}
                          >
                            {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                            {open ? "Replier" : "Traiter"}
                          </Button>
                        </div>

                        {open && (
                          <div className="flex flex-col gap-4 border-t border-border pt-3">
                            {(p.managedMeters > 0 || p.subMeters > 0) && (
                              <MeterMonthPanel
                                propertyId={p.propertyId}
                                month={month}
                                accessToken={accessToken}
                                canManage={canManage}
                                onChanged={load}
                              />
                            )}
                            {/* Étape 4 : la vérification des compteurs payés par les locataires se
                                fait pendant la même tournée, donc au même endroit. */}
                            {p.registeredMeters > 0 && (
                              <div className="flex flex-col gap-2">
                                <h3 className="font-label-sm text-ink-soft">Compteurs enregistrés</h3>
                                <RegisteredMetersPanel
                                  propertyId={p.propertyId}
                                  month={month}
                                  accessToken={accessToken}
                                  canManage={canManage}
                                  onChanged={load}
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
