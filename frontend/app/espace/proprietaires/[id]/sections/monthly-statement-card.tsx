"use client";

import { useEffect, useState } from "react";
import { CalendarRange, ChevronDown } from "lucide-react";

import { fetchOwnerStatement, type OwnerStatement, type OwnerStatementMonth } from "@/lib/api/owners";
import { formatFcfa, cn } from "@/lib/utils";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from "@/components/ui/card";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TableAmount,
} from "@/components/ui/table";

/**
 * Relevé MENSUEL du propriétaire — demande du 2026-12-11 : « les sorties pour chaque mois, ce qui
 * reste, les dépenses, les versements, le total ».
 *
 * La fiche n'affichait que des cumuls depuis toujours (recette nette, déjà reversé, détenu). Un
 * propriétaire qui demandait « et en novembre, il est sorti combien ? » n'obtenait rien : il
 * fallait reconstituer à la main depuis l'historique des versements.
 *
 * Huit colonnes ne tiennent pas sur un téléphone. Plutôt que de laisser le tableau déborder — la
 * moitié des chiffres hors écran, et aucun moyen de deviner qu'il faut faire défiler — chaque mois
 * devient une fiche empilée sous 640 px, et le tableau n'apparaît qu'au-dessus.
 */

function Ligne({
  libellé,
  montant,
  signe,
  fort,
}: {
  libellé: string;
  montant: number;
  signe?: "-";
  fort?: boolean;
}) {
  if (montant === 0 && !fort) return null;
  return (
    <div className="flex items-center justify-between gap-3">
      <span className={cn("text-body-sm", fort ? "font-label-sm text-ink" : "text-ink-soft")}>{libellé}</span>
      <span className={cn("tabular text-body-sm", fort ? "font-currency-table text-ink" : "text-ink-soft")}>
        {signe === "-" && montant !== 0 ? "− " : ""}
        {formatFcfa(montant)}
      </span>
    </div>
  );
}

/** Une fiche par mois : la forme lisible sur téléphone. */
function FicheMois({ m, commissionAtCollection }: { m: OwnerStatementMonth; commissionAtCollection: boolean }) {
  const [ouvert, setOuvert] = useState(false);
  const resteNégatif = m.monthRemaining < 0;

  return (
    <div className="rounded-lg border border-border bg-surface">
      <button
        type="button"
        onClick={() => setOuvert((v) => !v)}
        aria-expanded={ouvert}
        className="flex w-full items-center justify-between gap-3 px-3 py-3 text-left"
      >
        <div className="min-w-0">
          <p className="font-label-md text-ink">{m.label}</p>
          <p className="text-body-xs text-ink-muted">
            Encaissé {formatFcfa(m.collected)} · Versé {formatFcfa(m.paidOut)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div className="text-right">
            <p className="text-body-xs uppercase tracking-wider text-ink-muted">Solde</p>
            <p className="tabular font-currency-table text-body-sm text-ink">{formatFcfa(m.balance)}</p>
          </div>
          <ChevronDown size={16} className={cn("text-ink-muted transition-transform", ouvert && "rotate-180")} />
        </div>
      </button>

      {ouvert && (
        <div className="flex flex-col gap-1.5 border-t border-border px-3 py-3">
          <Ligne libellé="Loyers encaissés" montant={m.rent} />
          <Ligne libellé="Dette initiale réglée" montant={m.openingDebt} />
          <Ligne libellé="Prorata d'entrée" montant={m.prorata} />
          <Ligne libellé="Charges créditées au solde" montant={m.chargeCredits} />
          <Ligne libellé="Dépenses sur ses Biens" montant={m.expenses} signe="-" />
          <Ligne
            libellé={commissionAtCollection ? "Commission du cabinet" : "Commission (au reversement)"}
            montant={m.commission}
            signe={commissionAtCollection ? "-" : undefined}
          />
          <div className="my-1 border-t border-border" />
          <Ligne libellé="Lui revient" montant={m.ownerShare} fort />
          <Ligne libellé="Versé ce mois-ci" montant={m.paidOut} signe="-" fort />
          <div className="flex items-center justify-between gap-3">
            <span className="font-label-sm text-ink">Reste pour ce mois</span>
            <span
              className={cn(
                "tabular font-currency-table text-body-sm",
                resteNégatif ? "text-warning-fg" : "text-ink",
              )}
            >
              {formatFcfa(m.monthRemaining)}
            </span>
          </div>
          {resteNégatif && (
            <p className="text-body-xs text-ink-muted">
              Plus versé qu&apos;encaissé ce mois-ci : un arriéré d&apos;un mois précédent a été soldé.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function MonthlyStatementCard({
  ownerId,
  accessToken,
}: {
  ownerId: number;
  accessToken: string | null;
}) {
  const [relevé, setRelevé] = useState<OwnerStatement | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [chargement, setChargement] = useState(true);

  useEffect(() => {
    if (!accessToken) return;
    let annulé = false;
    setChargement(true);
    fetchOwnerStatement(accessToken, ownerId)
      .then((r) => { if (!annulé) { setRelevé(r); setErreur(null); } })
      .catch((e: Error) => { if (!annulé) setErreur(e.message); })
      .finally(() => { if (!annulé) setChargement(false); });
    return () => { annulé = true; };
  }, [accessToken, ownerId]);

  return (
    <Card tone="violet" accent>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <CalendarRange size={18} className="text-primary" />
          Relevé mois par mois
        </CardTitle>
        <CardDescription>
          Ce qui est entré, ce qui en est sorti et ce qui reste, pour chaque mois. Le solde de la
          première ligne est celui du compte séquestre.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {chargement && <p className="text-body-sm text-ink-muted">Chargement du relevé…</p>}

        {erreur && <p className="text-body-sm text-danger-fg">{erreur}</p>}

        {relevé && relevé.months.length === 0 && (
          <p className="text-body-sm text-ink-muted">
            Aucun mouvement enregistré pour ce propriétaire — le relevé se remplira au premier loyer
            encaissé sur l&apos;un de ses Biens.
          </p>
        )}

        {relevé && relevé.months.length > 0 && (
          <>
            {!relevé.commissionAtCollection && (
              <p className="mb-3 rounded-lg border border-border bg-surface-muted px-3 py-2 text-body-xs text-ink-soft">
                La commission du cabinet est prélevée au moment du reversement : elle est indiquée
                pour information, mais n&apos;est pas déduite de la colonne « Lui revient ».
              </p>
            )}

            {/* Téléphone : une fiche dépliable par mois. */}
            <div className="flex flex-col gap-2 sm:hidden">
              {relevé.months.map((m) => (
                <FicheMois key={m.ym} m={m} commissionAtCollection={relevé.commissionAtCollection} />
              ))}
            </div>

            {/* Tablette et ordinateur : le tableau complet. */}
            <div className="hidden sm:block">
              <Table>
                <TableHeader>
                  <tr>
                    <TableHead>Mois</TableHead>
                    <TableHead className="text-right">Encaissé</TableHead>
                    <TableHead className="text-right">Dépenses</TableHead>
                    <TableHead className="text-right">Commission</TableHead>
                    <TableHead className="text-right">Lui revient</TableHead>
                    <TableHead className="text-right">Versé</TableHead>
                    <TableHead className="text-right">Reste du mois</TableHead>
                    <TableHead className="text-right">Solde cumulé</TableHead>
                  </tr>
                </TableHeader>
                <TableBody>
                  {relevé.months.map((m) => (
                    <TableRow key={m.ym}>
                      <TableCell className="whitespace-nowrap font-label-sm text-ink">{m.label}</TableCell>
                      <TableAmount>{formatFcfa(m.collected)}</TableAmount>
                      <TableAmount className={m.expenses > 0 ? "text-ink-soft" : "text-ink-muted"}>
                        {m.expenses > 0 ? `− ${formatFcfa(m.expenses)}` : formatFcfa(0)}
                      </TableAmount>
                      <TableAmount className="text-ink-soft">
                        {m.commission > 0 && relevé.commissionAtCollection
                          ? `− ${formatFcfa(m.commission)}`
                          : formatFcfa(m.commission)}
                      </TableAmount>
                      <TableAmount>{formatFcfa(m.ownerShare)}</TableAmount>
                      <TableAmount className="text-ink-soft">
                        {m.paidOut > 0 ? `− ${formatFcfa(m.paidOut)}` : formatFcfa(0)}
                      </TableAmount>
                      <TableAmount className={m.monthRemaining < 0 ? "text-warning-fg" : undefined}>
                        {formatFcfa(m.monthRemaining)}
                      </TableAmount>
                      <TableAmount>{formatFcfa(m.balance)}</TableAmount>
                    </TableRow>
                  ))}
                  <TableRow className="border-t-2 border-border">
                    <TableCell className="font-label-sm text-ink">Total</TableCell>
                    <TableAmount>{formatFcfa(relevé.totals.collected)}</TableAmount>
                    <TableAmount className="text-ink-soft">
                      {relevé.totals.expenses > 0 ? `− ${formatFcfa(relevé.totals.expenses)}` : formatFcfa(0)}
                    </TableAmount>
                    <TableAmount className="text-ink-soft">{formatFcfa(relevé.totals.commission)}</TableAmount>
                    <TableAmount>{formatFcfa(relevé.totals.ownerShare)}</TableAmount>
                    <TableAmount className="text-ink-soft">{formatFcfa(relevé.totals.paidOut)}</TableAmount>
                    <TableCell />
                    <TableAmount>{formatFcfa(relevé.balance)}</TableAmount>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
