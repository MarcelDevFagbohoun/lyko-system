"use client";

import * as React from "react";
import { ChevronRight, Table2 } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import { useAuth } from "@/lib/auth/auth-context";
import { RequireAuth } from "@/components/auth/require-auth";
import { getChargeBoard, UTILITY_LABELS, type BoardLine, type ChargeBoard } from "@/lib/api/meters";
import { cn, formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ChargesTabs } from "@/components/charges/charges-tabs";

/**
 * Le tableau des charges locatives : tous les biens, leur configuration et le résultat du mois.
 *
 * Configuration et résultat sur la même ligne — unité, repère, numéro, tarif d'un côté ; index,
 * consommation, montant, encaissé, reste dû de l'autre. C'est en les voyant ensemble qu'on repère
 * un tarif faux ou un compteur oublié : séparés sur deux écrans, personne ne fait le rapprochement.
 */

const COLS = 7;
const currentMonth = () => new Date().toISOString().slice(0, 7);

export function TableauView() {
  // Sans cette garde, un employé sans droit sur les charges atteignait quand même l'écran par
  // l'adresse (il n'est pas dans son menu) : la requête partait, le serveur répondait 403, et
  // l'erreur s'affichait comme une panne. Le refus se dit maintenant avant d'essayer.
  return (
    <RequireAuth permission="charges">
      <Tableau />
    </RequireAuth>
  );
}

function Tableau() {
  const { accessToken } = useAuth();
  const [month, setMonth] = React.useState(currentMonth());
  const [data, setData] = React.useState<ChargeBoard | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [closed, setClosed] = React.useState<Record<number, boolean>>({});

  React.useEffect(() => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    getChargeBoard(accessToken, month)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : "Chargement impossible."))
      .finally(() => setLoading(false));
  }, [accessToken, month]);

  const t = data?.totals;

  return (
    <div className="flex flex-col gap-4">
      <ChargesTabs />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Table2 size={18} /> Charges locatives
          </CardTitle>
          <CardDescription>
            Tous les biens, leur configuration et le résultat du mois : tarif par unité, repère de décompte,
            numéro de compteur, consommation, montant dû et reste à encaisser.
          </CardDescription>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 sm:max-w-xs">
            <Field label="Mois" htmlFor="tb-month">
              <Input id="tb-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
            </Field>
          </div>

          {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
          {loading && <p className="text-body-sm text-ink-muted">Chargement…</p>}

          {t && !loading && (
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-surface-muted p-3 sm:grid-cols-4">
              <Stat label="Facturé" value={formatFcfa(t.amount)} />
              <Stat label="Encaissé" value={formatFcfa(t.paid)} />
              <Stat label="Reste à encaisser" value={formatFcfa(t.remaining)} strong />
              <Stat
                label="Relevés"
                value={`${t.read} fait${t.read > 1 ? "s" : ""}${t.toRead > 0 ? `, ${t.toRead} à faire` : ""}`}
              />
            </dl>
          )}

          {data && !loading && data.properties.length === 0 && (
            <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
              Aucun compteur configuré. Ouvrez la fiche d&apos;un bien, section Charges, pour déclarer un
              compteur partagé ou le compteur d&apos;une unité.
            </p>
          )}

          {data && !loading && data.properties.length > 0 && (
            <Table>
              <TableHeader>
                <tr>
                  <TableHead>Unité / décompte</TableHead>
                  <TableHead className="hidden lg:table-cell">Locataire</TableHead>
                  <TableHead className="hidden text-right md:table-cell">Tarif</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Consommation</TableHead>
                  <TableHead className="text-right">Montant</TableHead>
                  <TableHead className="hidden text-right lg:table-cell">Encaissé</TableHead>
                  <TableHead className="text-right">Reste dû</TableHead>
                </tr>
              </TableHeader>

              {data.properties.map((p) => {
                const open = !closed[p.propertyId];
                return (
                  <TableBody key={p.propertyId}>
                    <TableRow className="bg-primary-bg/60 hover:bg-primary-bg">
                      <TableCell colSpan={COLS} className="!p-0">
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={() => setClosed((c) => ({ ...c, [p.propertyId]: !c[p.propertyId] }))}
                          className="flex w-full flex-wrap items-center gap-2 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
                        >
                          <ChevronRight size={16} className={cn("shrink-0 text-primary transition-transform", open && "rotate-90")} />
                          <span className="font-label-md text-ink">{p.code}</span>
                          <span className="hidden min-w-0 truncate text-body-sm text-ink-muted sm:inline">· {p.address}</span>
                          <span className="ml-auto flex flex-wrap items-center gap-2 text-body-sm">
                            {p.totals.toRead > 0 && <Badge variant="warning">{p.totals.toRead} à relever</Badge>}
                            <span className="tabular whitespace-nowrap text-ink-muted">
                              reste {formatFcfa(p.totals.remaining)}
                            </span>
                          </span>
                        </button>
                      </TableCell>
                    </TableRow>

                    {open && p.shared.map((line) => <BoardRow key={line.meterId} line={line} />)}
                    {open && p.billable.map((line) => <BoardRow key={line.meterId} line={line} />)}
                    {open && p.shared.length === 0 && p.billable.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={COLS} className="text-body-sm text-ink-muted">
                          Aucun compteur en service sur ce bien.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                );
              })}
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Stat({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-body-xs text-ink-muted">{label}</dt>
      <dd className={cn("tabular", strong ? "font-label-md text-ink" : "text-body-md text-ink-soft")}>{value}</dd>
    </div>
  );
}

function BoardRow({ line }: { line: BoardLine }) {
  const name = line.decompteLabel
    ? `Décompte ${line.decompteLabel}`
    : line.unitCode ?? "Compteur partagé";

  return (
    <TableRow className={cn(line.isShared && "text-ink-muted")}>
      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="font-label-sm text-ink">{name}</span>
          {line.decompteLabel && line.unitCode && (
            <span className="text-body-sm text-ink-muted">{line.unitCode}</span>
          )}
          <span className="text-body-xs text-ink-muted">{UTILITY_LABELS[line.utilityType]}</span>
          {line.isShared && <Badge variant="info">Total immeuble</Badge>}
        </span>
        {line.meterNumber && <span className="block text-body-xs text-ink-muted">{line.meterNumber}</span>}
        {/* Le locataire disparaît des grands écrans sur téléphone : on le remet ici. */}
        {line.renterName && <span className="block text-body-xs text-ink-muted lg:hidden">{line.renterName}</span>}
      </TableCell>

      <TableCell className="hidden lg:table-cell text-ink-soft">
        {line.isShared ? (
          <span className="text-body-xs">ne facture personne</span>
        ) : line.renterName ? (
          line.renterName
        ) : (
          <span className="text-body-xs">unité vide</span>
        )}
      </TableCell>

      <TableCell className="tabular hidden whitespace-nowrap text-right md:table-cell">
        {line.unitPrice != null && line.unitPrice > 0
          ? `${formatFcfa(line.unitPrice)} / ${line.unitOfMeasure}`
          : "—"}
      </TableCell>

      <TableCell className="tabular hidden whitespace-nowrap text-right sm:table-cell">
        {line.consumption == null ? (
          <span className="text-body-xs text-warning-fg">à relever</span>
        ) : (
          `${line.consumption} ${line.unitOfMeasure}`
        )}
      </TableCell>

      <TableCell className="tabular whitespace-nowrap text-right">
        {line.amount == null ? "—" : formatFcfa(line.amount)}
      </TableCell>

      <TableCell className="tabular hidden whitespace-nowrap text-right lg:table-cell">
        {line.paid == null ? "—" : formatFcfa(line.paid)}
      </TableCell>

      <TableCell className="tabular whitespace-nowrap text-right">
        {line.remaining == null ? (
          "—"
        ) : line.remaining === 0 ? (
          <Badge variant="success">Soldé</Badge>
        ) : (
          <span className="font-label-sm text-ink">{formatFcfa(line.remaining)}</span>
        )}
      </TableCell>
    </TableRow>
  );
}
