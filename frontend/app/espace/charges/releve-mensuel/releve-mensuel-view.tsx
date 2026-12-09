"use client";

import * as React from "react";
import { ClipboardList } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import { useAuth } from "@/lib/auth/auth-context";
import { useCan } from "@/lib/auth/use-can";
import { listProperties, type PropertyListItem } from "@/lib/api/properties";
import {
  getMonthReadings,
  saveMonthReadings,
  UTILITY_LABELS,
  type MonthReadings,
  type ReadingLine,
} from "@/lib/api/meters";
import { formatFcfa } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ChargesTabs } from "@/components/charges/charges-tabs";
import { useToast } from "@/lib/toast/toast-context";

/**
 * La tournée du mois : tous les compteurs d'un bien sur un écran (refonte du 2026-12-08).
 *
 * On ne saisit que l'index FINAL. L'index de départ est celui du relevé précédent — le laisser
 * saisir ouvrirait la porte au trou ou au recouvrement entre deux mois, et personne ne le verrait.
 *
 * Le compteur partagé se relève comme les autres, mais ne facture personne : son index donne la
 * consommation totale de l'immeuble. Ce sont ses décomptes qui portent les tarifs.
 */

const currentMonth = () => new Date().toISOString().slice(0, 7);

const COLS = 5;

export function ReleveMensuelView() {
  const { accessToken } = useAuth();
  // Saisir un relevé crée des charges : cela demande « charges_enregistrer », pas seulement le
  // droit de consulter. Sans lui, l'écran reste lisible mais sans champ ni bouton — laisser
  // remplir une tournée de sept compteurs pour la refuser à l'envoi serait cruel.
  const canRecord = useCan("charges_enregistrer");
  const toast = useToast();
  const [properties, setProperties] = React.useState<PropertyListItem[] | null>(null);
  const [propertyId, setPropertyId] = React.useState<number | null>(null);
  const [month, setMonth] = React.useState(currentMonth());
  const [data, setData] = React.useState<MonthReadings | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [inputs, setInputs] = React.useState<Record<number, string>>({});

  React.useEffect(() => {
    if (!accessToken) return;
    listProperties(accessToken)
      .then((r) => {
        setProperties(r.properties);
        setPropertyId((id) => id ?? r.properties[0]?.id ?? null);
      })
      .catch(() => setProperties([]));
  }, [accessToken]);

  const load = React.useCallback(() => {
    if (!accessToken || propertyId == null) return;
    setLoading(true);
    setError(null);
    getMonthReadings(accessToken, propertyId, month)
      .then((d) => { setData(d); setInputs({}); })
      .catch((err) => setError(err instanceof ApiError ? err.message : "Chargement impossible."))
      .finally(() => setLoading(false));
  }, [accessToken, propertyId, month]);
  React.useEffect(load, [load]);

  const lines: ReadingLine[] = React.useMemo(() => {
    if (!data) return [];
    return [...data.shared.flatMap((s) => [s, ...s.decomptes]), ...data.personal];
  }, [data]);

  const toSave = lines
    .filter((l) => l.alreadyRead == null && l.blockedByLaterReading == null)
    .map((l) => ({ line: l, raw: inputs[l.meterId] ?? "" }))
    .filter((e) => e.raw.trim() !== "");

  const invalid = toSave.filter((e) => !Number.isFinite(Number(e.raw)) || Number(e.raw) < e.line.indexStart);

  async function save() {
    if (!accessToken || propertyId == null || toSave.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const result = await saveMonthReadings(
        accessToken, propertyId, month,
        toSave.map((e) => ({ meterId: e.line.meterId, indexEnd: Number(e.raw) })),
      );
      setData(result);
      setInputs({});
      toast.success(`Tournée enregistrée : ${toSave.length} relevé${toSave.length > 1 ? "s" : ""}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <ChargesTabs />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ClipboardList size={18} /> Relevé du mois
          </CardTitle>
          <CardDescription>
            Tous les compteurs d&apos;un bien sur un écran. Saisissez l&apos;index relevé ; l&apos;index de départ
            est celui du mois précédent, et le montant dû par chaque locataire est calculé au tarif de son unité.
          </CardDescription>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Bien" htmlFor="rm-property">
              <select
                id="rm-property"
                value={propertyId ?? ""}
                onChange={(e) => setPropertyId(e.target.value ? Number(e.target.value) : null)}
                className="h-[38px] w-full rounded border border-border-strong bg-surface px-3 text-body-md text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {properties === null && <option value="">Chargement…</option>}
                {properties?.map((p) => (
                  <option key={p.id} value={p.id}>{p.code} — {p.address}</option>
                ))}
              </select>
            </Field>
            <Field label="Mois" htmlFor="rm-month">
              <Input id="rm-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
            </Field>
          </div>

          {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
          {loading && <p className="text-body-sm text-ink-muted">Chargement…</p>}

          {data && !loading && lines.length === 0 && (
            <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
              Ce bien n&apos;a aucun compteur en service. Configurez-les depuis sa fiche, section Charges.
            </p>
          )}

          {data && !loading && lines.length > 0 && (
            <>
              <Table>
                <TableHeader>
                  <tr>
                    <TableHead>Compteur</TableHead>
                    <TableHead className="hidden sm:table-cell">Locataire</TableHead>
                    <TableHead className="text-right">Index départ</TableHead>
                    <TableHead className="text-right">Index relevé</TableHead>
                    <TableHead className="hidden text-right md:table-cell">Montant</TableHead>
                  </tr>
                </TableHeader>

                {data.shared.map((s) => (
                  <TableBody key={s.meterId}>
                    <ReadingRow line={s} value={inputs[s.meterId] ?? ""} onChange={(v) => setInputs((i) => ({ ...i, [s.meterId]: v }))} canRecord={canRecord} isHeader />
                    {s.decomptes.map((d) => (
                      <ReadingRow key={d.meterId} line={d} value={inputs[d.meterId] ?? ""} onChange={(v) => setInputs((i) => ({ ...i, [d.meterId]: v }))} canRecord={canRecord} />
                    ))}
                  </TableBody>
                ))}

                {data.personal.length > 0 && (
                  <TableBody>
                    <TableRow className="bg-primary-bg/60">
                      <TableCell colSpan={COLS} className="font-label-md text-ink">Compteurs personnels</TableCell>
                    </TableRow>
                    {data.personal.map((p) => (
                      <ReadingRow key={p.meterId} line={p} value={inputs[p.meterId] ?? ""} onChange={(v) => setInputs((i) => ({ ...i, [p.meterId]: v }))} canRecord={canRecord} />
                    ))}
                  </TableBody>
                )}
              </Table>

              {invalid.length > 0 && (
                <p role="alert" className="text-body-sm text-danger-fg">
                  {invalid.length} index {invalid.length > 1 ? "sont inférieurs" : "est inférieur"} à l&apos;index de
                  départ, ou mal saisi{invalid.length > 1 ? "s" : ""}. Corrigez avant d&apos;enregistrer.
                </p>
              )}

              {!canRecord && (
                <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
                  Vous pouvez consulter les relevés, mais pas les saisir. La saisie demande la permission
                  « Enregistrer les charges ».
                </p>
              )}

              {canRecord && (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Button onClick={save} disabled={toSave.length === 0 || invalid.length > 0 || saving} className="w-full sm:w-auto">
                  {saving
                    ? "Enregistrement…"
                    : toSave.length === 0
                      ? "Enregistrer la tournée"
                      : `Enregistrer ${toSave.length} relevé${toSave.length > 1 ? "s" : ""}`}
                </Button>
                <p className="text-body-xs text-ink-muted">
                  Tout part ensemble : si un index est refusé, rien n&apos;est enregistré.
                </p>
              </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function ReadingRow({
  line,
  value,
  onChange,
  canRecord,
  isHeader = false,
}: {
  line: ReadingLine;
  value: string;
  onChange: (value: string) => void;
  canRecord: boolean;
  isHeader?: boolean;
}) {
  const done = line.alreadyRead != null;
  const blocked = line.blockedByLaterReading;
  const consumption = value.trim() === "" ? null : Number(value) - line.indexStart;
  const amount = consumption != null && Number.isFinite(consumption) && line.unitPrice
    ? Math.round(consumption * line.unitPrice)
    : null;

  return (
    <TableRow className={isHeader ? "bg-primary-bg/60" : undefined}>
      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <span className={isHeader ? "font-label-md text-ink" : "font-label-sm text-ink"}>
            {line.decompteLabel ? `Décompte ${line.decompteLabel}` : line.unitCode ?? "Compteur partagé"}
          </span>
          <span className="text-body-sm text-ink-muted">{UTILITY_LABELS[line.utilityType]}</span>
          {line.isShared && <Badge variant="info">Total immeuble</Badge>}
          {done && <Badge variant="success">Relevé</Badge>}
        </span>
        {line.meterNumber && <span className="block text-body-xs text-ink-muted">{line.meterNumber}</span>}
        {line.unitPrice != null && line.unitPrice > 0 && (
          <span className="block text-body-xs text-ink-muted">
            {formatFcfa(line.unitPrice)} / {line.unitOfMeasure}
          </span>
        )}
      </TableCell>

      <TableCell className="hidden sm:table-cell text-ink-soft">
        {line.isShared ? (
          <span className="text-body-xs text-ink-muted">ne facture personne</span>
        ) : line.renterName ? (
          line.renterName
        ) : (
          <span className="text-body-xs text-ink-muted">unité vide</span>
        )}
      </TableCell>

      <TableCell className="tabular whitespace-nowrap text-right text-ink-soft">
        {line.indexStart} {line.unitOfMeasure}
      </TableCell>

      <TableCell className="text-right">
        {done ? (
          <span className="tabular whitespace-nowrap text-ink">
            {line.alreadyRead!.indexEnd} {line.unitOfMeasure}
          </span>
        ) : blocked ? (
          <span className="text-body-xs text-warning-fg">déjà relevé en {blocked}</span>
        ) : !canRecord ? (
          <span className="text-body-xs text-ink-muted">à relever</span>
        ) : (
          <Input
            inputMode="decimal"
            aria-label={`Index relevé — ${line.decompteLabel ? `décompte ${line.decompteLabel}` : line.unitCode ?? "compteur partagé"}`}
            value={value}
            onChange={(e) => onChange(e.target.value.replace(/[^\d.]/g, ""))}
            className="text-right"
            placeholder="—"
          />
        )}
      </TableCell>

      <TableCell className="tabular hidden whitespace-nowrap text-right md:table-cell">
        {done ? (
          line.alreadyRead!.amount > 0 ? formatFcfa(line.alreadyRead!.amount) : "—"
        ) : amount != null && amount > 0 ? (
          <span className="text-ink-muted">{formatFcfa(amount)}</span>
        ) : (
          "—"
        )}
      </TableCell>
    </TableRow>
  );
}
