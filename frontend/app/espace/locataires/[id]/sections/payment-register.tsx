"use client";

import { SectionTile } from "@/components/ui/section-tile";
import * as React from "react";
import { FileText, Send, Lock, Receipt } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { openAuthenticatedPdf } from "@/lib/api/client";
import {
  receiptPdfPath,
  generateReceiptShareLink,
  receiptShareUrl,
  type Lease,
} from "@/lib/api/renters";
import { buildWhatsAppHref } from "@/lib/validation/auth";
import { formatFcfa, buildReceiptMessage, monthLabelFr } from "@/lib/utils";
import { DocumentDownloadStatus } from "@/components/documents/document-download-status";
import { Badge } from "@/components/ui/badge";
import {
  MonthGroupsToolbar,
  MonthHeaderRow,
  countLabel,
  useMonthGroups,
} from "@/components/ui/month-group";
import { sumBy } from "@/lib/group-by-month";
import { Button } from "@/components/ui/button";
import { CollectionForm } from "./collection-form";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TableAmount,
} from "@/components/ui/table";
import { leasePaymentMonth } from "./balance-snapshots-section";

export function PaymentRegister({
  lease,
  renterFirstName,
  renterPhone,
  accessToken,
  canManage,
  canCollect,
  isDg,
  onRecorded,
}: {
  lease: Lease;
  renterFirstName: string;
  renterPhone: string;
  accessToken: string | null;
  // Lire l'historique et tirer une quittance : locataires OU comptabilite côté serveur — la fiche
  // est consultable par tout employé, mais pas ces actions financières.
  canManage: boolean;
  // Ouvrir la caisse : « loyers_encaisser » OU « charges_enregistrer ». Volontairement DISTINCT de
  // `canManage`, qui ne commande que l'historique : un comptable qui ne tient que les charges doit
  // pouvoir encaisser ici même s'il ne lit pas le registre.
  canCollect: boolean;
  isDg: boolean;
  onRecorded: () => void;
}) {
  const { tenant } = useAuth();
  const [collecting, setCollecting] = React.useState(false);
  const paymentGroups = useMonthGroups(lease.payments, leasePaymentMonth);

  // Mois de départ = prochain mois dû (le serveur enchaîne les mois suivants selon le montant).
  const startMonth = lease.arrears?.nextDueMonth ?? new Date().toISOString().slice(0, 7);
  // Un mois déjà entamé (paiement partiel) se COMPLÈTE d'abord : on propose donc le reste, pas un loyer entier.
  const alreadyPaid = lease.arrears?.paidForNextDueMonth ?? 0;
  const partialRemaining = alreadyPaid > 0 ? Math.max(0, lease.monthlyRent - alreadyPaid) : 0;

  return (
    <SectionTile tone="teal">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-label-sm uppercase tracking-wider text-ink-muted">Registre des paiements</span>
        {canCollect && (
          <Button variant="success" size="sm" onClick={() => setCollecting((v) => !v)}>
            <Receipt size={14} />
            {collecting ? "Fermer" : "Enregistrer un paiement"}
          </Button>
        )}
      </div>

      {/* Un seul endroit où l'argent du locataire entre : loyer, charges, pénalités, impayés
          d'entrée et frais divers, en une opération et un seul reçu. */}
      {canCollect && collecting && (
        <CollectionForm
          leaseId={lease.id}
          renterFirstName={renterFirstName}
          renterPhone={renterPhone}
          accessToken={accessToken}
          onRecorded={onRecorded}
        />
      )}

      {partialRemaining > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning-border bg-warning-bg px-4 py-3">
          <p className="text-body-sm text-warning-fg">
            <span className="font-label-md capitalize">{monthLabelFr(startMonth)}</span> n&apos;est payé qu&apos;en partie :{" "}
            {formatFcfa(alreadyPaid)} sur {formatFcfa(lease.monthlyRent)} — il reste{" "}
            <span className="font-label-md">{formatFcfa(partialRemaining)}</span>.
          </p>
          {canCollect && !collecting && (
            <Button variant="success" size="sm" onClick={() => setCollecting(true)}>
              <Receipt size={14} /> Compléter ({formatFcfa(partialRemaining)})
            </Button>
          )}
        </div>
      )}

      {!canManage ? (
        <p className="flex items-center gap-2 text-body-sm text-ink-muted">
          <Lock size={14} /> Historique des paiements réservé à la comptabilité ou à un employé avec la permission « Locataires ».
        </p>
      ) : lease.payments.length === 0 ? (
        <p className="text-body-sm text-ink-muted">Aucun paiement enregistré pour ce bail.</p>
      ) : (
        <div className="flex flex-col gap-2">
          <MonthGroupsToolbar count={paymentGroups.groups.length} allOpen={paymentGroups.allOpen} onSetAll={paymentGroups.setAll} />
          <Table>
            <TableHeader>
              <tr>
                <TableHead className="text-right">Montant</TableHead>
                <TableHead>Mode</TableHead>
                <TableHead>Date</TableHead>
                <TableHead>Enregistré par</TableHead>
                <TableHead className="text-right">Quittance</TableHead>
              </tr>
            </TableHeader>
            {paymentGroups.groups.map((g, i) => {
              const open = paymentGroups.isOpen(g.month, i);
              const paid = sumBy(g.items, (p) => p.amount);
              const settled = paid >= lease.monthlyRent;
              return (
                <TableBody key={g.month || "sans-date"}>
                  <MonthHeaderRow
                    colSpan={5}
                    noun="Loyer"
                    month={g.month}
                    open={open}
                    onToggle={() => paymentGroups.toggle(g.month, i)}
                    badge={
                      settled ? (
                        <Badge variant="success">Payé</Badge>
                      ) : (
                        <Badge variant="warning">Partiel · reste {formatFcfa(lease.monthlyRent - paid)}</Badge>
                      )
                    }
                    summary={
                      <>
                        {countLabel(g.items.length, "paiement")} ·{" "}
                        <span className="tabular font-label-md text-ink">
                          {formatFcfa(paid)} / {formatFcfa(lease.monthlyRent)}
                        </span>
                      </>
                    }
                  />
                  {open &&
                    g.items.map((p) => (
                      <TableRow key={p.id}>
                        <TableAmount>{formatFcfa(p.amount)}</TableAmount>
                        <TableCell className="text-ink-soft">{p.paymentMethodLabel}</TableCell>
                        <TableCell className="text-ink-soft">{p.paidAt}</TableCell>
                        <TableCell className="text-ink-soft">
                          {p.recordedBy ? `${p.recordedBy.name} (${p.recordedBy.roleLabel})` : "—"}
                        </TableCell>
                        <TableCell className="text-right">
                          {p.receipt && canManage && (
                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => accessToken && openAuthenticatedPdf(receiptPdfPath(lease.id, p.id), accessToken)}
                                className="inline-flex items-center gap-1 font-label-sm text-primary hover:underline"
                              >
                                <FileText size={14} />
                                {p.receipt.number}
                              </button>
                              <DocumentDownloadStatus
                                documentType="quittance"
                                referenceId={p.id}
                                accessToken={accessToken}
                                isDg={isDg}
                              />
                              <ResendReceiptButton
                                leaseId={lease.id}
                                paymentId={p.id}
                                coversMonth={p.coversMonth}
                                amount={p.amount}
                                renterFirstName={renterFirstName}
                                renterPhone={renterPhone}
                                companyName={tenant?.companyName}
                                accessToken={accessToken}
                              />
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                </TableBody>
              );
            })}
          </Table>
        </div>
      )}
    </SectionTile>
  );
}

/**
 * Renvoyer une quittance ANCIENNE (pas seulement celle qui vient d'être
 * générée) — même lien de partage (idempotent), généré à la demande plutôt
 * que pour chaque ligne de l'historique au chargement.
 */
export function ResendReceiptButton({
  leaseId,
  paymentId,
  coversMonth,
  amount,
  renterFirstName,
  renterPhone,
  companyName,
  accessToken,
}: {
  leaseId: number;
  paymentId: number;
  coversMonth: string;
  amount: number;
  renterFirstName: string;
  renterPhone: string;
  companyName?: string | null;
  accessToken: string | null;
}) {
  const [loading, setLoading] = React.useState(false);

  async function handleClick() {
    if (!accessToken || loading) return;
    setLoading(true);
    try {
      const { token } = await generateReceiptShareLink(accessToken, leaseId, paymentId);
      const message = buildReceiptMessage({ renterFirstName, coversMonth, amount, url: receiptShareUrl(token), companyName });
      window.open(buildWhatsAppHref(renterPhone, message), "_blank", "noopener,noreferrer");
    } catch {
      // Best-effort — la quittance reste consultable via le bouton de
      // téléchargement juste à côté même si l'envoi échoue.
    } finally {
      setLoading(false);
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={loading}
      aria-label="Envoyer la quittance par WhatsApp"
      title="Envoyer par WhatsApp"
      className="inline-flex items-center gap-1 text-success-fg hover:underline disabled:opacity-50"
    >
      <Send size={14} />
    </button>
  );
}
