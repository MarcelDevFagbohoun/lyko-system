"use client";

import * as React from "react";
import { Gauge, Plus, Droplets, Zap } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  listPropertyMeters,
  PAYMENT_MODE_LABELS,
  UTILITY_LABELS,
  VARIANCE_BEARER_LABELS,
  type Meter,
  type PropertyMeters,
} from "@/lib/api/meters";
import { formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { MeterForm } from "./meter-form";

/**
 * Charges locatives, étape 1/5 — section « Charges » de la fiche du bien (spécification du
 * 2026-12-07) : les compteurs du bien (partagés, parties communes), puis chaque unité avec ses
 * compteurs et décompteurs, et un bouton « Ajouter une charge » sur le bien comme sur chaque unité.
 *
 * Les compteurs GÉRÉS sont mis en avant : ce sont ceux dont l'entreprise avance la facture, donc
 * ceux qui lui coûtent de l'argent tant qu'elle ne l'a pas récupérée (la spécification demande
 * qu'ils passent toujours en premier).
 */
export function MetersCard({
  propertyId,
  accessToken,
  canManage,
}: {
  propertyId: number;
  accessToken: string | null;
  canManage: boolean;
}) {
  const [data, setData] = React.useState<PropertyMeters | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // `null` = aucun formulaire ouvert ; `0` = compteur des parties communes ; sinon l'id de l'unité.
  const [addingFor, setAddingFor] = React.useState<number | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken) return;
    listPropertyMeters(accessToken, propertyId)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Impossible de charger les compteurs."));
  }, [accessToken, propertyId]);
  React.useEffect(load, [load]);

  const total = data ? data.propertyMeters.length + data.units.reduce((n, u) => n + u.meters.length, 0) : 0;
  const managedCount = data
    ? [...data.propertyMeters, ...data.units.flatMap((u) => u.meters)].filter((m) => m.managed && m.status === "actif").length
    : 0;

  function openForm(key: number) {
    setAddingFor(key);
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <Gauge size={18} /> Charges
          </CardTitle>
          {canManage && addingFor === null && (
            <Button variant="secondary" onClick={() => openForm(0)}>
              <Plus size={16} /> Ajouter une charge
            </Button>
          )}
        </div>
        <CardDescription>
          Compteurs et décompteurs de ce bien. {managedCount > 0
            ? `${managedCount} compteur${managedCount > 1 ? "s" : ""} géré${managedCount > 1 ? "s" : ""} : l'entreprise en paie la facture puis récupère l'argent chez les locataires.`
            : "Un compteur appartient à l'unité, ou au bien s'il est partagé — jamais au locataire."}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {!data && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {data && (
          <>
            <section className="flex flex-col gap-2">
              <h3 className="font-label-sm text-ink">Compteurs du bien</h3>
              {data.propertyMeters.length === 0 ? (
                <p className="text-body-sm text-ink-muted">
                  Aucun compteur partagé (parties communes) sur ce bien.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {data.propertyMeters.map((m) => (
                    <MeterRow key={m.id} meter={m} />
                  ))}
                </ul>
              )}
              {canManage && addingFor === 0 && (
                <MeterForm
                  propertyId={propertyId}
                  unitId={null}
                  accessToken={accessToken}
                  onCreated={() => { setAddingFor(null); load(); }}
                  onCancel={() => setAddingFor(null)}
                />
              )}
            </section>

            {data.units.map((unit) => {
              // Une unité ne porte qu'un seul compteur en service par énergie : quand les deux sont
              // pourvues, il n'y a plus rien à ajouter ici, et proposer le bouton serait un piège.
              const taken = unit.meters.filter((m) => m.status === "actif").map((m) => m.utilityType);
              const complete = taken.includes("sbee") && taken.includes("soneb");
              return (
              <section key={unit.id} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-label-sm text-ink">
                    {unit.code} <span className="font-normal text-ink-muted">· {unit.designation}</span>
                  </h3>
                  {canManage && addingFor !== unit.id && !complete && (
                    <Button variant="ghost" onClick={() => openForm(unit.id)}>
                      <Plus size={16} /> Ajouter une charge
                    </Button>
                  )}
                  {canManage && complete && (
                    <span className="text-body-xs text-ink-muted">Électricité et eau déjà pourvues.</span>
                  )}
                </div>
                {unit.meters.length === 0 ? (
                  <p className="text-body-sm text-ink-muted">Aucun compteur sur cette unité.</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {unit.meters.map((m) => (
                      <MeterRow key={m.id} meter={m} />
                    ))}
                  </ul>
                )}
                {canManage && addingFor === unit.id && (
                  <MeterForm
                    propertyId={propertyId}
                    unitId={unit.id}
                    unitLabel={unit.code}
                    takenUtilities={taken}
                    accessToken={accessToken}
                    onCreated={() => { setAddingFor(null); load(); }}
                    onCancel={() => setAddingFor(null)}
                  />
                )}
              </section>
              );
            })}

            {total === 0 && (
              <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
                Commencez par le compteur de la régie (celui de l&apos;abonnement SBEE ou SONEB), puis ajoutez
                les décompteurs de chaque unité.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function MeterRow({ meter }: { meter: Meter }) {
  const replaced = meter.status === "remplace";
  return (
    <li
      className={`flex flex-col gap-1 rounded-lg border px-3 py-2.5 ${
        replaced ? "border-border bg-surface-muted opacity-70" : "border-border bg-surface"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {meter.utilityType === "sbee" ? (
          <Zap size={16} className="shrink-0 text-ink-muted" />
        ) : (
          <Droplets size={16} className="shrink-0 text-ink-muted" />
        )}
        <span className="font-label-sm text-ink">
          {meter.kind === "decompteur" ? "Décompteur" : "Compteur"}
          {meter.meterNumber ? ` ${meter.meterNumber}` : ""}
        </span>
        {replaced ? (
          <Badge variant="neutral">Remplacé</Badge>
        ) : (
          <Badge variant={meter.managed ? "info" : "neutral"}>{meter.managed ? "Géré" : "Enregistré"}</Badge>
        )}
        {!meter.meterNumber && !replaced && <Badge variant="warning">Numéro à compléter</Badge>}
      </div>
      <p className="break-words text-body-xs text-ink-muted">
        {UTILITY_LABELS[meter.utilityType]}
        {meter.paymentMode ? ` · ${PAYMENT_MODE_LABELS[meter.paymentMode]}` : ""}
        {meter.kind === "decompteur" && meter.unitPrice != null
          ? ` · ${formatFcfa(meter.unitPrice)} / ${meter.unitOfMeasure}`
          : ""}
        {meter.parentMeterNumber ? ` · rattaché à ${meter.parentMeterNumber}` : ""}
        {` · index de départ ${meter.startIndex} ${meter.unitOfMeasure}`}
        {meter.kind === "compteur" && meter.managed && meter.defaultVarianceBearer
          ? ` · écart : ${VARIANCE_BEARER_LABELS[meter.defaultVarianceBearer].toLowerCase()}`
          : ""}
      </p>
      {meter.notes && <p className="break-words text-body-xs text-warning-fg">{meter.notes}</p>}
    </li>
  );
}
