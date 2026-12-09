"use client";

import * as React from "react";
import { ChevronRight, Gauge, Plus, Droplets, Zap } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  listPropertyMeters,
  PAYMENT_MODE_LABELS,
  UTILITY_LABELS,

  type Meter,
  type PropertyMeters,
  type UtilityKind,
} from "@/lib/api/meters";
import { cn, formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { MeterForm } from "./meter-form";
import { SharedMeterForm } from "./shared-meter-form";

const COLS = 5;

/**
 * Section « Compteurs et décomptes » de la fiche du bien, en tableau (demande utilisateur du
 * 2026-12-08 : « un tableau comme celui des recettes et de la trésorerie, qui s'ouvre au clic »).
 *
 * Même motif que les mois dans Recettes : une ligne d'en-tête par groupe, chevron, fond teinté, et
 * les compteurs du groupe en lignes de tableau en dessous. Un groupe par unité, plus celui des
 * parties communes du bien.
 *
 * L'ajout se fait au bout de la ligne de l'unité concernée : l'unité est alors déjà choisie, et le
 * formulaire s'ouvre juste en dessous, dans le tableau. Il disparaît quand l'unité a déjà son
 * électricité et son eau — une unité ne porte qu'un seul compteur en service par énergie.
 *
 * Les compteurs GÉRÉS passent en premier (spécification) : ce sont ceux dont l'entreprise avance la
 * facture, donc ceux qui lui coûtent de l'argent tant qu'elle ne l'a pas récupérée.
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
  // `null` = aucun formulaire ouvert ; `0` = parties communes du bien ; sinon l'id de l'unité.
  const [addingFor, setAddingFor] = React.useState<number | null>(null);
  // Groupes repliés par l'utilisateur. Tout est ouvert par défaut : une fiche de bien compte
  // quelques unités, pas des dizaines de mois — il n'y a rien à aller chercher.
  const [closed, setClosed] = React.useState<Record<number, boolean>>({});
  const [addingShared, setAddingShared] = React.useState(false);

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

  // Un groupe dont le formulaire est ouvert reste déplié : sinon le formulaire disparaîtrait sous
  // le clic qui vient de l'ouvrir.
  const isOpen = (key: number) => addingFor === key || !closed[key];
  const toggle = (key: number) => setClosed((c) => ({ ...c, [key]: !c[key] }));
  const openForm = (key: number) => setAddingFor(key);
  const closeForm = () => setAddingFor(null);

  return (
    <Card>
      <CardHeader>
        {/* « Compteurs et décomptes », et non « Charges » : cette carte ne contient aucune charge,
            elle déclare les appareils. La fiche du bien porte déjà « Charges SONEB / SBEE », qui
            liste les factures — deux cartes nommées « Charges » pour deux choses différentes
            obligeaient à ouvrir les deux pour savoir laquelle on cherchait. */}
        <CardTitle className="flex items-center gap-2">
          <Gauge size={18} /> Compteurs et décomptes
        </CardTitle>
        <CardDescription>
          Les appareils de ce bien, pas les factures. {managedCount > 0
            ? `${managedCount} compteur${managedCount > 1 ? "s" : ""} géré${managedCount > 1 ? "s" : ""} : l'entreprise en paie la facture puis récupère l'argent chez les locataires.`
            : "Un compteur appartient à l'unité, ou au bien s'il est partagé — jamais au locataire."}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {!data && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {data && canManage && !addingShared && addingFor === null && (
          <div>
            <Button variant="secondary" onClick={() => setAddingShared(true)}>
              <Plus size={16} /> Compteur partagé
            </Button>
            <p className="mt-1.5 text-body-xs text-ink-muted">
              Un compteur de la régie branché à plusieurs unités, chacune avec son décompte et son tarif.
            </p>
          </div>
        )}

        {data && addingShared && (
          <SharedMeterForm
            propertyId={propertyId}
            units={data.units.map((u) => ({ id: u.id, code: u.code, designation: u.designation, status: "" }))}
            takenByUnit={Object.fromEntries(
              data.units.map((u) => [u.id, u.meters.filter((m) => m.status === "actif").map((m) => m.utilityType)]),
            )}
            accessToken={accessToken}
            onCreated={() => { setAddingShared(false); load(); }}
            onCancel={() => setAddingShared(false)}
          />
        )}

        {data && (
          <>
            <Table>
              <TableHeader>
                <tr>
                  <TableHead>Énergie</TableHead>
                  <TableHead>Numéro</TableHead>
                  <TableHead className="hidden sm:table-cell">Suivi</TableHead>
                  {/* Sur téléphone le tableau déborderait, et l'en-tête de groupe — donc le bouton
                      « Ajouter » — partirait hors écran. Le mode et l'index sont du détail : ils
                      cèdent la place, et restent lisibles dès la tablette. */}
                  <TableHead className="hidden md:table-cell">Mode</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Index de départ</TableHead>
                </tr>
              </TableHeader>

              {/* Parties communes : la règle « un seul compteur par énergie » ne s'y applique pas,
                  un bien peut légitimement en avoir plusieurs (deux cages d'escalier, une pompe). */}
              <MeterGroup
                label="Parties communes du bien"
                sublabel="compteurs partagés"
                meters={data.propertyMeters}
                open={isOpen(0)}
                onToggle={() => toggle(0)}
                canAdd={canManage}
                adding={addingFor === 0}
                onAdd={() => openForm(0)}
                emptyLabel="Aucun compteur partagé sur ce bien."
                form={
                  <MeterForm
                    propertyId={propertyId}
                    unitId={null}
                    accessToken={accessToken}
                    onCreated={() => { closeForm(); load(); }}
                    onCancel={closeForm}
                  />
                }
              />

              {data.units.map((unit) => {
                const taken = unit.meters.filter((m) => m.status === "actif").map((m) => m.utilityType);
                const complete = taken.includes("sbee") && taken.includes("soneb");
                return (
                  <MeterGroup
                    key={unit.id}
                    label={unit.code}
                    sublabel={unit.designation}
                    meters={unit.meters}
                    open={isOpen(unit.id)}
                    onToggle={() => toggle(unit.id)}
                    canAdd={canManage && !complete}
                    completeNote={canManage && complete ? "Électricité et eau pourvues" : undefined}
                    adding={addingFor === unit.id}
                    onAdd={() => openForm(unit.id)}
                    emptyLabel="Aucun compteur sur cette unité."
                    form={
                      <MeterForm
                        propertyId={propertyId}
                        unitId={unit.id}
                        unitLabel={unit.code}
                        takenUtilities={taken}
                        accessToken={accessToken}
                        onCreated={() => { closeForm(); load(); }}
                        onCancel={closeForm}
                      />
                    }
                  />
                );
              })}
            </Table>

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

/**
 * Un groupe du tableau : sa ligne d'en-tête dépliante, ses compteurs, et le formulaire d'ajout
 * quand il est ouvert. Un `<TableBody>` par groupe, pour que les rayures zébrées repartent à zéro
 * à chaque unité — même convention que les mois dans Recettes.
 */
function MeterGroup({
  label,
  sublabel,
  meters,
  open,
  onToggle,
  canAdd,
  completeNote,
  adding,
  onAdd,
  emptyLabel,
  form,
}: {
  label: string;
  sublabel?: string;
  meters: Meter[];
  open: boolean;
  onToggle: () => void;
  canAdd: boolean;
  completeNote?: string;
  adding: boolean;
  onAdd: () => void;
  emptyLabel: string;
  form: React.ReactNode;
}) {
  const active = meters.filter((m) => m.status === "actif").length;
  return (
    <TableBody>
      <TableRow className="bg-primary-bg/60 hover:bg-primary-bg">
        <TableCell colSpan={COLS} className="!p-0">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-2">
            <button
              type="button"
              aria-expanded={open}
              onClick={onToggle}
              className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <ChevronRight
                size={16}
                className={cn("shrink-0 text-primary transition-transform", open && "rotate-90")}
              />
              {/* Pas de troncature : un code d'unité coupé (« A1 » → « A. ») ne désigne plus rien.
                  Sur téléphone le libellé passe à la ligne, c'est moins grave que d'être illisible. */}
              <span className="font-label-md text-ink">{label}</span>
              {sublabel && <span className="hidden min-w-0 truncate text-body-sm text-ink-muted sm:inline">· {sublabel}</span>}
              <span className="shrink-0 whitespace-nowrap text-body-sm text-ink-muted sm:ml-auto">
                {active === 0 ? "aucun compteur" : `${active} compteur${active > 1 ? "s" : ""}`}
              </span>
            </button>
            {canAdd && !adding && (
              <Button variant="ghost" size="sm" onClick={onAdd}>
                <Plus size={14} /> Ajouter
              </Button>
            )}
            {/* Sur téléphone, l'absence du bouton « Ajouter » dit déjà que l'unité est pourvue. */}
            {completeNote && (
              <span className="hidden whitespace-nowrap px-1 text-body-xs text-ink-muted sm:inline">{completeNote}</span>
            )}
          </div>
        </TableCell>
      </TableRow>

      {open && meters.length === 0 && !adding && (
        <TableRow>
          <TableCell colSpan={COLS} className="text-body-sm text-ink-muted">{emptyLabel}</TableCell>
        </TableRow>
      )}

      {open && meters.map((meter) => <MeterRow key={meter.id} meter={meter} />)}

      {adding && (
        <TableRow>
          <TableCell colSpan={COLS} className="bg-surface">{form}</TableCell>
        </TableRow>
      )}
    </TableBody>
  );
}

const UTILITY_ICON: Record<UtilityKind, typeof Zap> = { sbee: Zap, soneb: Droplets };
/** Sur téléphone, « Électricité (SBEE) » mangerait la largeur du tableau : l'icône porte déjà le sens. */
const UTILITY_SHORT: Record<UtilityKind, string> = { sbee: "Électricité", soneb: "Eau" };

function MeterRow({ meter }: { meter: Meter }) {
  const replaced = meter.status === "remplace";
  const Icon = UTILITY_ICON[meter.utilityType];
  return (
    <TableRow className={cn(replaced && "opacity-60")}>
      <TableCell>
        <span className="flex items-center gap-2 whitespace-nowrap">
          <Icon size={16} className="shrink-0 text-ink-muted" />
          <span className="sm:hidden">{UTILITY_SHORT[meter.utilityType]}</span>
          <span className="hidden sm:inline">{UTILITY_LABELS[meter.utilityType]}</span>
        </span>
      </TableCell>

      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="font-label-sm text-ink">{meter.meterNumber || "Sans numéro"}</span>
          {/* Le repère prime sur le mot « décompteur » : c'est lui que l'agent lit sur le mur. */}
          {meter.kind === "decompteur" && (
            <Badge variant="neutral">
              {meter.decompteLabel ? `Décompte ${meter.decompteLabel}` : "Décompteur"}
            </Badge>
          )}
          {/* La colonne « Suivi » n'a pas la place sur téléphone : son badge se replie ici. */}
          <span className="sm:hidden">
            {replaced ? (
              <Badge variant="neutral">Remplacé</Badge>
            ) : (
              <Badge variant={meter.managed ? "info" : "neutral"}>{meter.managed ? "Géré" : "Enregistré"}</Badge>
            )}
          </span>
          {!meter.meterNumber && !replaced && <Badge variant="warning">Numéro à compléter</Badge>}
        </span>
        {(meter.parentMeterNumber || (meter.kind === "decompteur" && meter.unitPrice != null)) && (
          <span className="block break-words text-body-xs text-ink-muted">
            {meter.parentMeterNumber ? `rattaché à ${meter.parentMeterNumber}` : ""}
            {meter.kind === "decompteur" && meter.unitPrice != null
              ? `${meter.parentMeterNumber ? " · " : ""}${formatFcfa(meter.unitPrice)} / ${meter.unitOfMeasure}`
              : ""}
          </span>
        )}
        {meter.notes && <span className="block break-words text-body-xs text-warning-fg">{meter.notes}</span>}
      </TableCell>

      <TableCell className="hidden sm:table-cell">
        {replaced ? (
          <Badge variant="neutral">Remplacé</Badge>
        ) : (
          <Badge variant={meter.managed ? "info" : "neutral"}>{meter.managed ? "Géré" : "Enregistré"}</Badge>
        )}
        {/* Plus de ligne « écart » : la différence entre un compteur partagé et la somme de ses
            décomptes n'est plus répartie (décision du 2026-12-08). L'afficher annoncerait un
            mécanisme qui ne s'applique plus. */}
      </TableCell>

      <TableCell className="hidden whitespace-nowrap text-ink-soft md:table-cell">
        {meter.paymentMode ? PAYMENT_MODE_LABELS[meter.paymentMode] : "—"}
      </TableCell>

      <TableCell className="tabular hidden whitespace-nowrap text-right text-ink-soft sm:table-cell">
        {meter.startIndex} {meter.unitOfMeasure}
      </TableCell>
    </TableRow>
  );
}
