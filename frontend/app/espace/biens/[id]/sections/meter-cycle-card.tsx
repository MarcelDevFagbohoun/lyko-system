"use client";

import * as React from "react";
import { CalendarClock, ChevronLeft, ChevronRight } from "lucide-react";
import { MeterMonthPanel } from "@/components/charges/meter-month-panel";
import { currentMonth, monthLabel, shiftMonth } from "@/lib/api/meterCycle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * Charges locatives, étape 2/5 — « Le mois en cours » sur la fiche du bien (spécification du
 * 2026-12-07). La section « Charges » juste au-dessus tient le PARC (quels compteurs existent) ;
 * celle-ci tient le TRAVAIL DU MOIS : la facture de la régie à saisir puis régler, et les relevés
 * des décompteurs qui créent ce que doivent les locataires.
 *
 * Le sélecteur de mois ne va jamais au-delà du mois en cours : une facture ou un relevé d'un mois
 * futur n'existe pas encore.
 */
export function MeterCycleCard({
  propertyId,
  accessToken,
  canManage,
}: {
  propertyId: number;
  accessToken: string | null;
  canManage: boolean;
}) {
  const now = currentMonth();
  const [month, setMonth] = React.useState(now);
  const atCurrentMonth = month >= now;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <CalendarClock size={18} /> Le mois des compteurs gérés
          </CardTitle>
          <div className="flex items-center gap-1">
            <Button variant="ghost" aria-label="Mois précédent" onClick={() => setMonth(shiftMonth(month, -1))}>
              <ChevronLeft size={16} />
            </Button>
            <span className="min-w-[8.5rem] text-center font-label-sm text-ink">{monthLabel(month)}</span>
            <Button
              variant="ghost"
              aria-label="Mois suivant"
              onClick={() => setMonth(shiftMonth(month, 1))}
              disabled={atCurrentMonth}
            >
              <ChevronRight size={16} />
            </Button>
          </div>
        </div>
        <CardDescription>
          Ce que l&apos;entreprise a avancé à la régie et ce qu&apos;elle récupère chez les locataires d&apos;après les
          relevés. Les compteurs payés directement par les locataires ne sont pas ici.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <MeterMonthPanel propertyId={propertyId} month={month} accessToken={accessToken} canManage={canManage} />
      </CardContent>
    </Card>
  );
}
