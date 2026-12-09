"use client";

import { SectionTile } from "@/components/ui/section-tile";
import * as React from "react";
import Link from "next/link";
import { FileText, Plus } from "lucide-react";
import { openAuthenticatedPdf } from "@/lib/api/client";
import { listCharges, type UtilityCharge } from "@/lib/api/charges";
import { UTILITY_TYPE_LABELS, CHARGE_STATUS_LABELS } from "@/lib/constants/charges";
import { formatFcfa, monthLabelFr } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { countLabel } from "@/components/ui/month-group";
import { groupByMonth, sumBy } from "@/lib/group-by-month";
import { Button } from "@/components/ui/button";
import { useCan } from "@/lib/auth/use-can";


/**
 * Charges SONEB/SBEE rattachées à ce bail, EN LECTURE (étape 9). Permission dédiée `charges` —
 * distincte de `locataires` ET de `comptabilite`, par défaut réservée au comptable.
 *
 * Le règlement passe depuis le 2026-12-09 par la carte « Encaisser » en haut de la fiche, avec le
 * loyer et les pénalités. Ici on consulte et on tire la facture, qui dit au locataire d'où vient le
 * montant : index de début et de fin, consommation, tarif — vérifiable sur son compteur.
 */
export function ChargesSection({
  leaseId,
  renterId,
  accessToken,
  readOnly = false,
}: {
  leaseId: number;
  renterId: number;
  accessToken: string | null;
  // Bail archivé (demande utilisateur, 2026-11-06) : charges toujours CONSULTABLES, mais plus aucune
  // nouvelle charge ne peut être créée depuis cette fiche.
  readOnly?: boolean;
}) {
  const canView = useCan("charges");
  const [charges, setCharges] = React.useState<UtilityCharge[] | null>(null);

  const load = React.useCallback(() => {
    if (!accessToken || !canView) return;
    listCharges(accessToken, { leaseId }).then((res) => setCharges(res.charges));
  }, [accessToken, leaseId, canView]);
  React.useEffect(load, [load]);

  if (!canView) return null;

  return (
    <SectionTile tone="cyan">
      <div className="flex items-center justify-between">
        <span className="font-label-sm uppercase tracking-wider text-ink-muted">Charges SONEB & SBEE</span>
        {!readOnly && (
          <Link href={`/espace/charges/nouveau?renterId=${renterId}`}>
            <Button variant="info" size="sm">
              <Plus size={14} />
              Nouvelle charge
            </Button>
          </Link>
        )}
      </div>

      {charges === null ? (
        <p className="text-body-sm text-ink-muted">Chargement…</p>
      ) : charges.length === 0 ? (
        <p className="text-body-sm text-ink-muted">Aucune charge SONEB/SBEE enregistrée pour ce bail.</p>
      ) : (
        <div className="flex flex-col gap-4">
          {groupByMonth(charges, (c) => c.periodStart).map((g) => {
            const remaining = sumBy(g.items, (c) => c.remainingAmount);
            return (
              <div key={g.month || "sans-date"} className="flex flex-col gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-1">
                  <span className="font-label-md capitalize text-ink">{g.month ? monthLabelFr(g.month) : "Sans date"}</span>
                  <span className="text-body-xs text-ink-muted">
                    {countLabel(g.items.length, "facture")} · {formatFcfa(sumBy(g.items, (c) => c.amount))}
                    {remaining > 0 ? ` · reste ${formatFcfa(remaining)}` : " · tout réglé"}
                  </span>
                </div>
                {g.items.map((c) => (
                  <div key={c.id} className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-label-sm text-ink">
                          {UTILITY_TYPE_LABELS[c.utilityType]} — {c.periodStart} → {c.periodEnd}
                        </p>
                        <p className="text-body-xs text-ink-muted">
                          {formatFcfa(c.amount)} · facturé le {c.billedAt}
                          {c.remainingAmount > 0 && c.paidAmount > 0 && ` · reste ${formatFcfa(c.remainingAmount)}`}
                        </p>
                      </div>
                      <Badge variant={c.status === "payee" ? "success" : c.status === "partiellement_payee" ? "info" : "warning"}>
                        {CHARGE_STATUS_LABELS[c.status]}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {/* La facture dit au locataire ce qu'il doit et d'où ça vient : index de
                          début et de fin, consommation, tarif. Il peut vérifier sur son compteur. */}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => accessToken && openAuthenticatedPdf(`/api/charges/${c.id}/invoice.pdf`, accessToken)}
                      >
                        <FileText size={14} /> Facture
                      </Button>
                      <Link href="/espace/charges" className="text-body-xs text-primary hover:underline">
                        Voir dans Factures
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </SectionTile>
  );
}

/**
 * Pénalités de retard déjà appliquées — l'action « Appliquer une pénalité »
 * vit dans le Centre de relance, à côté de la relance WhatsApp du même
 * locataire ; ici, chacune affiche désormais son statut de règlement (étape
 * 44bis : une pénalité peut être réglée totalement ou partiellement, comme
 * les impayés à l'entrée ci-dessous) avec un formulaire pour l'enregistrer.
 */
