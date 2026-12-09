"use client";

import { SectionTile } from "@/components/ui/section-tile";
import * as React from "react";
import {
  getOpeningDebtItems,
  OPENING_DEBT_TYPE_LABELS,
  type Lease,
  type PaymentMethod,
  type OpeningDebtItem,
} from "@/lib/api/renters";
import { formatFcfa, monthLabelFr } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

export const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: "especes", label: "Espèces" },
  { value: "mobile_money", label: "Mobile Money" },
  { value: "virement", label: "Virement" },
  { value: "cheque", label: "Chèque" },
];

/**
 * Impayés existants à l'entrée, EN LECTURE — locataire déjà en place avant Africa Immo Management
 * (voir `leases.opening_debt_amount`). N'affiche rien pour l'immense majorité des baux, qui n'ont
 * aucun impayé déclaré à la création.
 *
 * Le règlement passe depuis le 2026-12-09 par la carte « Encaisser » en haut de la fiche, poste par
 * poste comme ici. Cette section portait jusqu'alors DEUX formulaires pour le même argent — un
 * montant global réparti sur les postes, et un règlement poste par poste — en plus de la caisse :
 * trois chemins, trois façons de se tromper. Il n'en reste qu'un, le plus précis.
 */
export function OpeningDebtSection({
  lease,
  accessToken,
}: {
  lease: Lease;
  accessToken: string | null;
}) {
  const [items, setItems] = React.useState<OpeningDebtItem[] | null>(null);

  React.useEffect(() => {
    if (!accessToken || lease.openingDebtAmount <= 0) return;
    getOpeningDebtItems(accessToken, lease.id)
      .then((res) => setItems(res.items))
      .catch(() => setItems([]));
  }, [accessToken, lease.id, lease.openingDebtAmount]);

  if (lease.openingDebtAmount <= 0) return null;
  if (items === null) return null;

  // Baux d'avant le détail par poste (2026-11-12) : un seul total, sans ventilation.
  if (items.length === 0) {
    const remaining = lease.openingDebtRemaining ?? lease.openingDebtAmount;
    return (
      <SectionTile tone="violet">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-label-sm uppercase tracking-wider text-ink-muted">Impayés existants à l&apos;entrée</span>
          {remaining > 0 ? (
            <Badge variant="warning">Reste dû : {formatFcfa(remaining)}</Badge>
          ) : (
            <Badge variant="success">Soldée</Badge>
          )}
        </div>
        <p className="text-body-sm text-ink-soft">
          Déclarés à la création du bail : {formatFcfa(lease.openingDebtAmount)}.
          {remaining > 0 && " À encaisser depuis la carte « Encaisser », en haut de cette fiche."}
        </p>
      </SectionTile>
    );
  }

  const totalRemaining = items.reduce((sum, i) => sum + i.remaining, 0);

  return (
    <SectionTile tone="violet">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-label-sm uppercase tracking-wider text-ink-muted">Impayés existants à l&apos;entrée</span>
        {totalRemaining > 0 ? (
          <Badge variant="warning">Reste dû : {formatFcfa(totalRemaining)}</Badge>
        ) : (
          <Badge variant="success">Soldée</Badge>
        )}
      </div>
      <div className="flex flex-col gap-2">
        {items.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5">
            <div className="min-w-0">
              <span className="font-label-sm text-danger-fg">{monthLabelFr(item.periodMonth)}</span>
              <span className="ml-2 text-body-sm text-ink-soft">
                {OPENING_DEBT_TYPE_LABELS[item.debtType]}
                {item.label ? ` · ${item.label}` : ""}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="tabular font-currency-table text-body-sm text-ink">{formatFcfa(item.amount)}</span>
              {item.status === "payee" ? (
                <Badge variant="success">Soldé</Badge>
              ) : (
                <Badge variant="warning">Reste {formatFcfa(item.remaining)}</Badge>
              )}
            </div>
          </div>
        ))}
      </div>
      {totalRemaining > 0 && (
        <p className="text-body-xs text-ink-muted">
          À encaisser depuis la carte « Encaisser », en haut de cette fiche.
        </p>
      )}
    </SectionTile>
  );
}
