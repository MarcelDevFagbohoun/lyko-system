"use client";

import * as React from "react";
import Link from "next/link";
import { Zap, Droplets, Building2, ChevronDown, ChevronUp } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { useCan } from "@/lib/auth/use-can";
import { ApiError } from "@/lib/api/client";
import { currentMonth } from "@/lib/api/meterCycle";
import {
  listManagedMeters,
  MANAGED_STATE_LABELS,
  MANAGED_STATE_VARIANTS,
  type ManagedMeterRow,
  type ManagedMeterState,
} from "@/lib/api/meterRecap";
import type { UtilityKind } from "@/lib/api/meters";
import { formatFcfa } from "@/lib/utils";
import { MeterMonthPanel } from "@/components/charges/meter-month-panel";
import { ChargesTabs } from "@/components/charges/charges-tabs";
import { MonthFilters } from "@/components/charges/month-filters";
import { RequireAuth } from "@/components/auth/require-auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

/**
 * Charges locatives, étape 5/5 — l'onglet « Compteurs gérés » (spécification du 2026-12-07).
 *
 * L'écran À faire part des BIENS et ne montre que ce qui manque. Celui-ci part des COMPTEURS et les
 * montre tous, y compris ceux dont le mois est fini : c'est la vue qu'on ouvre pour répondre à
 * « où en est tel compteur ? » sans savoir d'avance à quel bien il appartient.
 */

const STATES: { key: string; label: string }[] = [
  { key: "tous", label: "Tous" },
  { key: "facture_manquante", label: "Facture à saisir" },
  { key: "a_regler", label: "À régler" },
  { key: "releves_manquants", label: "Relevés à faire" },
  { key: "a_cloturer", label: "À clôturer" },
  { key: "cloture", label: "Clôturés" },
  { key: "inactif", label: "Sans mouvement" },
];

export function ManagedMetersView() {
  return (
    <RequireAuth permission="charges">
      <ManagedContent />
    </RequireAuth>
  );
}

function ManagedContent() {
  const { accessToken } = useAuth();
  const canManage = useCan("charges_enregistrer");
  const [month, setMonth] = React.useState(currentMonth());
  const [utilityType, setUtilityType] = React.useState<UtilityKind | "tous">("tous");
  const [state, setState] = React.useState("tous");
  const [meters, setMeters] = React.useState<ManagedMeterRow[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [openId, setOpenId] = React.useState<number | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken) return;
    setError(null);
    listManagedMeters(accessToken, month, {
      utilityType: utilityType === "tous" ? null : utilityType,
      state,
    })
      .then((res) => setMeters(res.meters))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger les compteurs."));
  }, [accessToken, month, utilityType, state]);
  React.useEffect(load, [load]);

  const totals = (meters ?? []).reduce(
    (acc, m) => ({ advanced: acc.advanced + m.advanced, recovered: acc.recovered + m.recovered }),
    { advanced: 0, recovered: 0 },
  );

  return (
    <div className="min-h-screen bg-canvas">
      <div className="content-shell flex flex-col gap-6 py-10">
        <div>
          <h1 className="font-display text-headline-xl text-ink">Compteurs gérés</h1>
          <p className="text-body-md text-ink-soft">
            Ceux dont l&apos;entreprise avance la facture puis la récupère chez les locataires.
          </p>
        </div>
        <ChargesTabs />

        <MonthFilters
          month={month}
          onMonthChange={setMonth}
          utilityType={utilityType}
          onUtilityChange={setUtilityType}
          states={STATES}
          state={state}
          onStateChange={setState}
        />

        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {!meters && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {meters && meters.length === 0 && (
          <Card>
            <CardContent className="py-6">
              <p className="text-body-md text-ink-muted">
                Aucun compteur géré ne correspond à ces filtres.
              </p>
            </CardContent>
          </Card>
        )}

        {meters && meters.length > 0 && (
          <>
            <p className="text-body-sm text-ink-muted">
              {meters.length} compteur{meters.length > 1 ? "s" : ""} · avancé {formatFcfa(totals.advanced)} ·
              facturé aux locataires {formatFcfa(totals.recovered)}
            </p>

            <ul className="flex flex-col gap-3">
              {meters.map((meter) => {
                const open = openId === meter.meterId;
                const Icon = meter.utilityType === "sbee" ? Zap : Droplets;
                return (
                  <li key={meter.meterId}>
                    <Card>
                      <CardContent className="flex flex-col gap-3 py-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="flex min-w-0 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <Icon size={16} className="shrink-0 text-ink-muted" />
                              <span className="font-label-sm text-ink">
                                Compteur {meter.meterNumber ?? "sans numéro"}
                              </span>
                              <Badge variant={MANAGED_STATE_VARIANTS[meter.state as ManagedMeterState]}>
                                {MANAGED_STATE_LABELS[meter.state as ManagedMeterState]}
                              </Badge>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-body-xs text-ink-muted">
                              <Building2 size={14} className="shrink-0" />
                              <Link href={`/espace/biens/${meter.propertyId}`} className="hover:underline">
                                {meter.propertyCode}
                              </Link>
                              <span>· {meter.utilityLabel}</span>
                              <span>· {meter.paymentMode === "carte" ? "à carte" : "postpayé"}</span>
                              <span>
                                · {meter.subMeters} décompteur{meter.subMeters > 1 ? "s" : ""}
                              </span>
                            </div>
                            <p className="text-body-xs text-ink-muted">
                              Avancé {formatFcfa(meter.advanced)} · facturé {formatFcfa(meter.recovered)}
                              {meter.settlement && (
                                <>
                                  {" · "}
                                  {meter.settlement.allocated > 0
                                    ? `${formatFcfa(meter.settlement.allocated)} répartis`
                                    : meter.settlement.ownerAmount > 0
                                      ? `${formatFcfa(meter.settlement.ownerAmount)} au propriétaire`
                                      : `${formatFcfa(meter.settlement.carriedOut)} reportés`}
                                </>
                              )}
                            </p>
                          </div>
                          <Button
                            variant="secondary"
                            aria-expanded={open}
                            onClick={() => setOpenId(open ? null : meter.meterId)}
                          >
                            {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                            {open ? "Replier" : "Ouvrir"}
                          </Button>
                        </div>

                        {/* Le panneau du mois, le même que sur la fiche du bien : on travaille là où
                            on regarde, sans aller-retour. */}
                        {open && (
                          <div className="border-t border-border pt-3">
                            <MeterMonthPanel
                              propertyId={meter.propertyId}
                              month={month}
                              accessToken={accessToken}
                              canManage={canManage}
                              onChanged={load}
                            />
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
