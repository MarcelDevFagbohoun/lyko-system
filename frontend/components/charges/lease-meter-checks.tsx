"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, Zap, Droplets } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import { getLeaseChecks, CHECK_STATUS_VARIANTS, type LeaseChecks } from "@/lib/api/meterChecks";
import { monthLabel } from "@/lib/api/meterCycle";
import { formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

/**
 * Charges locatives, étape 4/5 — l'historique des compteurs ENREGISTRÉS d'un bail, affiché là où il
 * sert vraiment : au moment de décider si la caution SBEE/SONEB revient au locataire qui part.
 *
 * Sur un compteur enregistré, la dette est due à la régie, pas à l'entreprise : elle n'apparaît
 * nulle part dans les comptes du cabinet. Sans cet encadré, on rendrait une caution de bonne foi à
 * quelqu'un qui laisse derrière lui une facture impayée ou un compteur coupé — et c'est le
 * propriétaire qui paierait le rebranchement.
 *
 * Volontairement AUCUNE retenue automatique : le montant qui fait foi est celui du solde de tout
 * compte de la régie, pas la dernière estimation d'un agent. L'encadré alerte et donne le chiffre
 * connu ; la décision reste humaine.
 */
export function LeaseMeterChecks({ leaseId, accessToken }: { leaseId: number; accessToken: string | null }) {
  const [data, setData] = React.useState<LeaseChecks | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    getLeaseChecks(accessToken, leaseId)
      .then(setData)
      .catch((err) => setError(err instanceof ApiError ? err.message : null));
  }, [accessToken, leaseId]);

  // Discret par principe : un bail sans compteur enregistré ne doit pas voir un encadré de plus, et
  // une erreur de chargement ne doit pas bloquer un état des lieux.
  if (error || !data || data.summaries.length === 0) return null;

  const tone = data.needsAttention
    ? "border-warning bg-warning-subtle"
    : "border-success bg-success-subtle";

  return (
    <div className={`flex flex-col gap-2 rounded-lg border p-3 ${tone}`}>
      <h4 className="flex items-center gap-2 font-label-sm text-ink">
        {data.needsAttention ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
        Compteurs payés par le locataire
      </h4>

      <p className="text-body-sm text-ink">
        {data.needsAttention
          ? "Ce locataire ne laisse pas tous ses compteurs à jour. Demandez-lui une quittance de la régie avant de lui rendre sa caution : la dette est due à la SBEE ou à la SONEB, elle n’apparaît nulle part dans les comptes du cabinet."
          : "Tous ses compteurs étaient à jour à la dernière vérification."}
      </p>

      <ul className="flex flex-col gap-1.5">
        {data.summaries.map((summary) => (
          <li key={summary.meterId} className="flex flex-wrap items-baseline justify-between gap-2 text-body-sm">
            <span className="flex min-w-0 items-center gap-1.5 text-ink">
              {summary.utilityType === "sbee" ? <Zap size={14} /> : <Droplets size={14} />}
              {summary.utilityLabel}
              {summary.meterNumber ? <span className="text-ink-muted">· {summary.meterNumber}</span> : null}
            </span>
            <span className="flex shrink-0 flex-wrap items-center gap-2">
              <Badge variant={CHECK_STATUS_VARIANTS[summary.lastStatus]}>{summary.lastStatusLabel}</Badge>
              <span className="text-body-xs text-ink-muted">
                {monthLabel(summary.lastMonth)}
                {summary.lastAmountDue != null ? ` · ${formatFcfa(summary.lastAmountDue)} dus` : ""}
                {summary.monthsImpaye > 0 ? ` · ${summary.monthsImpaye} mois d’impayé` : ""}
                {summary.monthsCoupe > 0 ? ` · ${summary.monthsCoupe} mois coupé` : ""}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
