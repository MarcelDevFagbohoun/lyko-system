"use client";

import * as React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { monthLabel, shiftMonth, currentMonth } from "@/lib/api/meterCycle";
import type { UtilityKind } from "@/lib/api/meters";
import { Button } from "@/components/ui/button";

/**
 * Charges locatives, étape 5/5 — les filtres partagés des écrans de suivi : le mois, l'énergie, et
 * l'état propre à chaque liste. Un seul composant pour les trois écrans, parce qu'un filtre qui
 * change de place ou de forme d'un onglet à l'autre force à le relire à chaque fois.
 */

const FLUIDS: { key: UtilityKind | "tous"; label: string }[] = [
  { key: "tous", label: "Eau et électricité" },
  { key: "sbee", label: "Électricité" },
  { key: "soneb", label: "Eau" },
];

const PILL_ON = "rounded-full border border-primary bg-primary px-3 py-1.5 text-body-sm font-medium text-white";
const PILL_OFF = "rounded-full border border-border-strong bg-surface px-3 py-1.5 text-body-sm text-ink-soft hover:border-primary";

export function MonthFilters({
  month,
  onMonthChange,
  utilityType,
  onUtilityChange,
  states,
  state,
  onStateChange,
  children,
}: {
  month: string;
  onMonthChange: (month: string) => void;
  utilityType: UtilityKind | "tous";
  onUtilityChange: (value: UtilityKind | "tous") => void;
  /** Les états propres à l'écran ; omis quand il n'y a rien à filtrer. */
  states?: { key: string; label: string; count?: number }[];
  state?: string;
  onStateChange?: (value: string) => void;
  /** Place pour un bouton propre à l'écran (l'export PDF, par exemple). */
  children?: React.ReactNode;
}) {
  const now = currentMonth();

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Button variant="ghost" aria-label="Mois précédent" onClick={() => onMonthChange(shiftMonth(month, -1))}>
            <ChevronLeft size={16} />
          </Button>
          <span className="min-w-[8.5rem] text-center font-label-sm text-ink">{monthLabel(month)}</span>
          <Button
            variant="ghost"
            aria-label="Mois suivant"
            onClick={() => onMonthChange(shiftMonth(month, 1))}
            disabled={month >= now}
          >
            <ChevronRight size={16} />
          </Button>
        </div>
        {children}
      </div>

      <div className="flex flex-wrap gap-2">
        {FLUIDS.map((f) => (
          <button key={f.key} type="button" onClick={() => onUtilityChange(f.key)} className={utilityType === f.key ? PILL_ON : PILL_OFF}>
            {f.label}
          </button>
        ))}
      </div>

      {states && states.length > 0 && onStateChange && (
        <div className="flex flex-wrap gap-2">
          {states.map((s) => (
            <button key={s.key} type="button" onClick={() => onStateChange(s.key)} className={state === s.key ? PILL_ON : PILL_OFF}>
              {s.label}
              {s.count !== undefined && <span className="ml-1.5 opacity-70">{s.count}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
