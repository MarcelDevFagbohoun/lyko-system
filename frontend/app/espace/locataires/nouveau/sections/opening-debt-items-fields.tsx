"use client";

import * as React from "react";
import { Input } from "@/components/ui/input";
import {
  OPENING_DEBT_TYPES,
  OPENING_DEBT_TYPE_LABELS,
  OPENING_DEBT_MONTHS_BACK,
  type OpeningDebtType,
} from "@/lib/api/renters";
import { lastNMonths } from "@/lib/dates";
import { monthLabelFr, formatFcfa } from "@/lib/utils";
import type { OpeningDebtItemsState } from "./form-state";

/**
 * Détail des impayés à l'entrée par type + mois (demande utilisateur, 2026-11-12) : remplace le
 * montant unique "Impayés existants à l'entrée" par un sélecteur, pour chaque type (loyer, SBEE,
 * SONEB, poubelle, autres), des 12 derniers mois — un mois sélectionné s'affiche en ROUGE (demande
 * explicite). Le montant du loyer est pré-rempli automatiquement depuis `monthlyRent` à la sélection
 * (reste modifiable), les autres types démarrent à vide (saisie manuelle obligatoire).
 */
export function OpeningDebtItemsFields({
  items,
  setItems,
  monthlyRent,
  startDate,
  error,
}: {
  items: OpeningDebtItemsState;
  setItems: (items: OpeningDebtItemsState) => void;
  monthlyRent: string;
  startDate: string;
  error?: string;
}) {
  const months = React.useMemo(() => lastNMonths(OPENING_DEBT_MONTHS_BACK), []);

  /**
   * Double encaissement du même loyer (bug signalé par l'utilisateur le 2026-11-13) : le suivi normal
   * des loyers de ce bail démarre au mois de son enregistrement (aujourd'hui), ou au mois de la date
   * d'entrée si elle est postérieure. À partir de ce mois-là, le loyer est déjà réclamé par le
   * registre des paiements : le proposer ici en plus le faisait encaisser DEUX fois. Ces mois ne sont
   * donc plus proposés pour le loyer — le serveur les refuse de toute façon
   * (`rentTracking.js` `assertOpeningDebtMonthsNotBilledTwice`). Les autres types (SBEE, SONEB,
   * poubelle, autre) ne sont jamais facturés par le suivi des loyers : ils gardent tous les mois.
   */
  const firstBilledMonth = React.useMemo(() => {
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const startMonth = (startDate || "").slice(0, 7);
    return startMonth > currentMonth ? startMonth : currentMonth;
  }, [startDate]);

  const monthsForType = React.useCallback(
    (type: OpeningDebtType) => (type === "loyer" ? months.filter((m) => m < firstBilledMonth) : months),
    [months, firstBilledMonth],
  );

  // La date d'entrée peut changer APRÈS avoir coché des mois : on retire alors ceux devenus
  // interdits, au lieu de laisser le formulaire silencieusement refusé par le serveur sur un champ
  // que l'agent ne voit plus.
  React.useEffect(() => {
    const stale = Object.keys(items.loyer).filter((m) => m >= firstBilledMonth);
    if (!stale.length) return;
    const next = { ...items.loyer };
    for (const m of stale) delete next[m];
    setItems({ ...items, loyer: next });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstBilledMonth]);
  const totalByType = (type: OpeningDebtType) =>
    Object.values(items[type]).reduce((sum, v) => sum + (Number(v) || 0), 0);
  const grandTotal = OPENING_DEBT_TYPES.reduce((sum, t) => sum + totalByType(t), 0);

  function toggleMonth(type: OpeningDebtType, month: string) {
    const current = items[type];
    const next = { ...current };
    if (month in next) {
      delete next[month];
    } else {
      // Loyer : montant calculé automatiquement à partir du loyer mensuel (reste modifiable juste après).
      next[month] = type === "loyer" ? (monthlyRent || "0") : "";
    }
    setItems({ ...items, [type]: next });
  }

  function setAmount(type: OpeningDebtType, month: string, amount: string) {
    setItems({ ...items, [type]: { ...items[type], [month]: amount.replace(/\D/g, "") } });
  }

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-border bg-surface-muted p-3.5">
      <div>
        <p className="font-label-sm uppercase tracking-wider text-ink-muted">Impayés existants à l&apos;entrée</p>
        <p className="mt-0.5 text-body-xs text-ink-muted">
          Locataire déjà en place avant Africa Immo Management : cochez, pour chaque type, les mois des{" "}
          {OPENING_DEBT_MONTHS_BACK} derniers mois déjà dus et non payés. Chaque mois coché devient un poste
          réglable séparément.
        </p>
      </div>

      {OPENING_DEBT_TYPES.map((type) => (
        <div key={type} className="flex flex-col gap-2 rounded-lg border border-border bg-surface p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-label-sm text-ink">{OPENING_DEBT_TYPE_LABELS[type]}</span>
            {totalByType(type) > 0 && (
              <span className="tabular font-currency-table text-body-sm text-danger-fg">
                {formatFcfa(totalByType(type))}
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {monthsForType(type).map((month) => {
              const selected = month in items[type];
              return (
                <button
                  key={month}
                  type="button"
                  onClick={() => toggleMonth(type, month)}
                  className={
                    selected
                      ? "rounded-full border border-danger-border bg-danger-bg px-2.5 py-1 text-body-xs font-medium text-danger-fg"
                      : "rounded-full border border-border-strong bg-surface px-2.5 py-1 text-body-xs text-ink-soft hover:border-primary"
                  }
                >
                  {monthLabelFr(month)}
                </button>
              );
            })}
          </div>
          {type === "loyer" && (
            <p className="text-body-xs text-ink-muted">
              À partir de {monthLabelFr(firstBilledMonth)}, le loyer est suivi par le registre des paiements
              de ce bail : ces mois s&apos;encaissent depuis « Enregistrer un paiement », pas ici.
            </p>
          )}
          {Object.keys(items[type]).length > 0 && (
            <div className="flex flex-col gap-1.5 pt-1">
              {monthsForType(type)
                .filter((m) => m in items[type])
                .map((month) => (
                  <div key={month} className="flex items-center gap-2">
                    <span className="w-28 shrink-0 text-body-xs font-medium text-danger-fg">{monthLabelFr(month)}</span>
                    <Input
                      inputMode="numeric"
                      value={items[type][month]}
                      onChange={(e) => setAmount(type, month, e.target.value)}
                      placeholder="Montant (FCFA)"
                      className="h-8 text-body-sm"
                    />
                  </div>
                ))}
            </div>
          )}
        </div>
      ))}

      {error && <p className="text-body-sm text-danger-fg">{error}</p>}

      {grandTotal > 0 && (
        <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
          <span className="text-body-sm text-ink-soft">Total impayés déclarés</span>
          <span className="tabular font-currency-table text-body-md text-danger-fg">{formatFcfa(grandTotal)}</span>
        </div>
      )}
    </div>
  );
}
