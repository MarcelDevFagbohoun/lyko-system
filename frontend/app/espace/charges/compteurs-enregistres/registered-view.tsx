"use client";

import * as React from "react";
import Link from "next/link";
import { Zap, Droplets, Building2, AlertTriangle } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { ApiError } from "@/lib/api/client";
import { currentMonth, monthLabel } from "@/lib/api/meterCycle";
import { listRegisteredMeters, type RegisteredMeterRow } from "@/lib/api/meterRecap";
import { CHECK_STATUS_VARIANTS, type CheckStatus } from "@/lib/api/meterChecks";
import type { UtilityKind } from "@/lib/api/meters";
import { formatFcfa } from "@/lib/utils";
import { ChargesTabs } from "@/components/charges/charges-tabs";
import { MonthFilters } from "@/components/charges/month-filters";
import { RequireAuth } from "@/components/auth/require-auth";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";

/**
 * Charges locatives, étape 5/5 — l'onglet « Compteurs enregistrés » (spécification du 2026-12-07).
 *
 * Tout le parc payé par les locataires, en une liste. L'ordre n'est pas alphabétique : ce qui va
 * mal passe devant. Un compteur coupé coûte un rebranchement et abîme le logement — il ne doit pas
 * se trouver en page deux.
 */

const ORDER: Record<string, number> = { coupe: 0, impaye: 1, non_verifie: 2, a_jour: 3 };

export function RegisteredMetersView() {
  return (
    <RequireAuth permission="charges">
      <RegisteredContent />
    </RequireAuth>
  );
}

function RegisteredContent() {
  const { accessToken } = useAuth();
  const [month, setMonth] = React.useState(currentMonth());
  const [utilityType, setUtilityType] = React.useState<UtilityKind | "tous">("tous");
  const [state, setState] = React.useState("tous");
  const [data, setData] = React.useState<{ meters: RegisteredMeterRow[]; counts: Record<string, number> } | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    setError(null);
    listRegisteredMeters(accessToken, month, { utilityType: utilityType === "tous" ? null : utilityType, state })
      .then((res) => setData({ meters: res.meters, counts: res.counts as unknown as Record<string, number> }))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger les compteurs."));
  }, [accessToken, month, utilityType, state]);

  const counts = data?.counts ?? {};
  const states = [
    { key: "tous", label: "Tous" },
    { key: "coupe", label: "Coupés", count: counts.coupe },
    { key: "impaye", label: "Impayés", count: counts.impaye },
    { key: "non_verifie", label: "Non vérifiés", count: counts.nonVerifie },
    { key: "a_jour", label: "À jour", count: counts.aJour },
  ];

  const sorted = [...(data?.meters ?? [])].sort((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9));

  return (
    <div className="min-h-screen bg-canvas">
      <div className="content-shell flex flex-col gap-6 py-10">
        <div>
          <h1 className="font-display text-headline-xl text-ink">Compteurs enregistrés</h1>
          <p className="text-body-md text-ink-soft">
            Payés directement par les locataires à la SBEE ou à la SONEB. L&apos;entreprise ne facture rien :
            elle vérifie.
          </p>
        </div>
        <ChargesTabs />

        <MonthFilters
          month={month}
          onMonthChange={setMonth}
          utilityType={utilityType}
          onUtilityChange={setUtilityType}
          states={states}
          state={state}
          onStateChange={setState}
        />

        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {!data && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {data && counts.amountDue > 0 && (
          <p className="flex items-start gap-2 rounded-lg border border-warning bg-warning-subtle p-3 text-body-sm text-ink">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            {formatFcfa(counts.amountDue)} d&apos;impayés constatés chez les régies ce mois-ci. Ces sommes sont
            dues à la SBEE ou à la SONEB, pas au cabinet : elles n&apos;apparaissent dans aucun de ses comptes,
            mais elles finiront en coupures si personne ne relance.
          </p>
        )}

        {data && sorted.length === 0 && (
          <Card>
            <CardContent className="py-6">
              <p className="text-body-md text-ink-muted">Aucun compteur ne correspond à ces filtres.</p>
            </CardContent>
          </Card>
        )}

        {sorted.length > 0 && (
          <ul className="flex flex-col gap-2">
            {sorted.map((meter) => {
              const Icon = meter.utilityType === "sbee" ? Zap : Droplets;
              const stale = !meter.check && meter.lastKnown && meter.lastKnown.status !== "a_jour" ? meter.lastKnown : null;
              return (
                <li key={meter.meterId}>
                  <Card>
                    <CardContent className="flex flex-wrap items-start justify-between gap-3 py-3">
                      <div className="flex min-w-0 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Icon size={16} className="shrink-0 text-ink-muted" />
                          <span className="font-label-sm text-ink">
                            Compteur {meter.meterNumber ?? "sans numéro"}
                          </span>
                          {meter.check ? (
                            <Badge variant={CHECK_STATUS_VARIANTS[meter.check.status as CheckStatus]}>
                              {meter.check.statusLabel}
                            </Badge>
                          ) : (
                            <Badge variant="neutral">Non vérifié</Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-body-xs text-ink-muted">
                          <Building2 size={14} className="shrink-0" />
                          <Link href={`/espace/biens/${meter.propertyId}`} className="hover:underline">
                            {meter.propertyCode}
                          </Link>
                          {meter.unitCode && <span>· {meter.unitCode}</span>}
                          <span>· {meter.utilityLabel}</span>
                          {meter.renterName && <span>· {meter.renterName}</span>}
                        </div>
                        {stale && (
                          <p className="flex items-start gap-1.5 text-body-xs text-danger-fg">
                            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                            Dernier état connu ({monthLabel(stale.periodMonth)}) : {stale.statusLabel.toLowerCase()}
                            {stale.amountDue != null ? `, ${formatFcfa(stale.amountDue)}` : ""}.
                          </p>
                        )}
                      </div>
                      <div className="shrink-0 text-right">
                        {meter.check?.amountDue != null && (
                          <p className="font-label-sm text-ink">{formatFcfa(meter.check.amountDue)}</p>
                        )}
                        {meter.check && <p className="text-body-xs text-ink-muted">le {meter.check.checkedOn}</p>}
                      </div>
                    </CardContent>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
