"use client";

import * as React from "react";
import { ClipboardCheck, ChevronLeft, ChevronRight } from "lucide-react";
import { RegisteredMetersPanel } from "@/components/charges/registered-meters-panel";
import { currentMonth, monthLabel, shiftMonth } from "@/lib/api/meterCycle";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * Charges locatives, étape 4/5 — « Compteurs enregistrés » sur la fiche du bien.
 *
 * Volontairement une carte à part de celle des compteurs gérés : ce sont deux métiers différents.
 * Sur un compteur géré l'entreprise avance de l'argent et le récupère ; sur un compteur enregistré
 * elle ne fait que constater. Les mélanger inviterait à facturer ce qui ne doit pas l'être.
 */
export function RegisteredMetersCard({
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

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <ClipboardCheck size={18} /> Compteurs enregistrés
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
              disabled={month >= now}
            >
              <ChevronRight size={16} />
            </Button>
          </div>
        </div>
        <CardDescription>
          Payés directement par les locataires à la SBEE ou à la SONEB. Vérification mensuelle : à jour,
          facture impayée, ou compteur coupé.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <RegisteredMetersPanel propertyId={propertyId} month={month} accessToken={accessToken} canManage={canManage} />
      </CardContent>
    </Card>
  );
}
