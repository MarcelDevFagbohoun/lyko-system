"use client";

import { SectionTile } from "@/components/ui/section-tile";
import * as React from "react";
import { listLateFees, type LateFee } from "@/lib/api/renters";
import { formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

/**
 * Pénalités de retard appliquées, EN LECTURE.
 *
 * L'application d'une pénalité vit dans le Centre de relance, à côté de la relance WhatsApp du même
 * locataire. Son règlement, lui, passe depuis le 2026-12-09 par la carte « Encaisser » en haut de
 * cette fiche, avec le loyer et les charges : le locataire donne UNE somme, elle se note en une
 * seule opération et sort un seul reçu. Garder ici un second formulaire aurait laissé deux chemins
 * pour le même argent — c'est ce que cette section ne fait plus.
 */
export function LateFeesSection({ leaseId, accessToken }: { leaseId: number; accessToken: string | null }) {
  const [lateFees, setLateFees] = React.useState<LateFee[] | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    listLateFees(accessToken, leaseId).then((res) => setLateFees(res.lateFees));
  }, [accessToken, leaseId]);

  if (lateFees !== null && lateFees.length === 0) return null;

  return (
    <SectionTile tone="rose">
      <span className="font-label-sm uppercase tracking-wider text-ink-muted">Pénalités de retard appliquées</span>
      {lateFees === null ? (
        <p className="text-body-sm text-ink-muted">Chargement…</p>
      ) : (
        <div className="flex flex-col gap-2">
          {lateFees.map((f) => (
            <LateFeeRow key={f.id} lateFee={f} />
          ))}
        </div>
      )}
    </SectionTile>
  );
}

export const LATE_FEE_STATUS_BADGE = {
  impayee: { variant: "danger" as const, label: "Impayée" },
  partielle: { variant: "warning" as const, label: "Partielle" },
  payee: { variant: "success" as const, label: "Payée" },
};

export function LateFeeRow({ lateFee }: { lateFee: LateFee }) {
  const badge = LATE_FEE_STATUS_BADGE[lateFee.status];

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-label-sm text-ink">{lateFee.reason || "Pénalité de retard"}</p>
          <p className="text-body-xs text-ink-muted">
            Appliquée le {lateFee.appliedAt}
            {lateFee.appliedBy && ` par ${lateFee.appliedBy.name} (${lateFee.appliedBy.roleLabel})`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="tabular font-currency-table text-body-sm text-danger-fg">{formatFcfa(lateFee.amount)}</span>
          <Badge variant={badge.variant}>{badge.label}</Badge>
        </div>
      </div>
      {lateFee.status !== "payee" && (
        <span className="text-body-xs text-ink-soft">
          Reste dû : {formatFcfa(lateFee.remaining)} — à encaisser depuis la carte « Encaisser », en haut de cette fiche.
        </span>
      )}
    </div>
  );
}
