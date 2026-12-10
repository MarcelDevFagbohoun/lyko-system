"use client";

import * as React from "react";
import { NotebookPen, Pencil, Plus, Trash2 } from "lucide-react";
import { ApiError } from "@/lib/api/client";
import {
  addNote,
  deleteNote,
  listNotes,
  updateNote,
  NOTE_CATEGORIES,
  NOTE_CATEGORY_LABELS,
  type EntityNote,
  type NoteCategory,
  type NoteEntityType,
} from "@/lib/api/notes";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useToast } from "@/lib/toast/toast-context";

/**
 * Le carnet (demande utilisateur du 2026-12-09) : des notes distinctes, datées, signées et classées
 * par nature, à la place du document unique.
 *
 * La couleur vient de la NATURE de la note, jamais d'un choix libre : c'est elle qui permet de voir
 * d'un coup d'œil qu'un locataire accumule les incidents, sans rien lire. Une couleur choisie note
 * par note serait jolie et ne voudrait rien dire.
 *
 * Le compteur en tête donne cette lecture immédiate à l'ouverture de la fiche — c'est ce que
 * l'utilisateur appelle « frappante au premier entré sur la page ».
 */

/** Une teinte par nature, prise dans la palette du système — aucune couleur inventée ici. */
const TONES: Record<NoteCategory, { chip: string; card: string; dot: string }> = {
  incident: {
    chip: "border-tint-rose-border bg-tint-rose-bg text-ink",
    card: "border-tint-rose-border bg-tint-rose-bg border-l-4 border-l-tint-rose-solid",
    dot: "bg-tint-rose-solid",
  },
  paiement: {
    chip: "border-tint-teal-border bg-tint-teal-bg text-ink",
    card: "border-tint-teal-border bg-tint-teal-bg border-l-4 border-l-tint-teal-solid",
    dot: "bg-tint-teal-solid",
  },
  visite: {
    chip: "border-tint-blue-border bg-tint-blue-bg text-ink",
    card: "border-tint-blue-border bg-tint-blue-bg border-l-4 border-l-tint-blue-solid",
    dot: "bg-tint-blue-solid",
  },
  rappel: {
    chip: "border-tint-amber-border bg-tint-amber-bg text-ink",
    card: "border-tint-amber-border bg-tint-amber-bg border-l-4 border-l-tint-amber-solid",
    dot: "bg-tint-amber-solid",
  },
  autre: {
    chip: "border-tint-slate-border bg-tint-slate-bg text-ink",
    card: "border-tint-slate-border bg-tint-slate-bg border-l-4 border-l-tint-slate-solid",
    dot: "bg-tint-slate-solid",
  },
};

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "long", year: "numeric" });

export function Notebook({
  entityType,
  entityId,
  accessToken,
  title = "Carnet",
  description,
}: {
  entityType: NoteEntityType;
  entityId: number;
  accessToken: string | null;
  title?: string;
  description?: string;
}) {
  const toast = useToast();
  const [notes, setNotes] = React.useState<EntityNote[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState(false);
  const [editing, setEditing] = React.useState<EntityNote | null>(null);
  const [removing, setRemoving] = React.useState<EntityNote | null>(null);
  const [filter, setFilter] = React.useState<NoteCategory | null>(null);

  React.useEffect(() => {
    if (!accessToken) return;
    listNotes(accessToken, entityType, entityId)
      .then((r) => setNotes(r.notes))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Chargement impossible."));
  }, [accessToken, entityType, entityId]);

  const counts = React.useMemo(() => {
    const base: Record<NoteCategory, number> = { incident: 0, paiement: 0, visite: 0, rappel: 0, autre: 0 };
    for (const n of notes ?? []) base[n.category] += 1;
    return base;
  }, [notes]);

  const shown = filter ? (notes ?? []).filter((n) => n.category === filter) : notes ?? [];

  async function remove() {
    if (!accessToken || !removing) return;
    try {
      setNotes((await deleteNote(accessToken, removing.id)).notes);
      toast.success("Note retirée du carnet.");
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "Suppression impossible.");
    } finally {
      setRemoving(null);
    }
  }

  return (
    <Card accent>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2">
              <NotebookPen size={18} /> {title}
            </CardTitle>
            <CardDescription>
              {description ?? "Chaque action, visite, relance ou incident, daté et signé. La couleur dit la nature."}
            </CardDescription>
          </div>
          {!adding && !editing && (
            <Button onClick={() => setAdding(true)}>
              <Plus size={16} /> Nouvelle note
            </Button>
          )}
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}
        {notes === null && !error && <p className="text-body-sm text-ink-muted">Chargement…</p>}

        {notes !== null && notes.length > 0 && (
          // Le compteur par nature : la lecture immédiate du carnet, avant d'avoir lu une ligne.
          <div className="flex flex-wrap gap-2">
            {NOTE_CATEGORIES.filter((c) => counts[c] > 0).map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={filter === c}
                onClick={() => setFilter((f) => (f === c ? null : c))}
                className={cn(
                  "flex items-center gap-1.5 rounded-full border px-3 py-1 text-body-sm transition",
                  TONES[c].chip,
                  filter === c ? "ring-2 ring-primary ring-offset-1" : "hover:brightness-95",
                )}
              >
                <span className={cn("h-2 w-2 shrink-0 rounded-full", TONES[c].dot)} />
                {NOTE_CATEGORY_LABELS[c]}
                <span className="font-label-sm">{counts[c]}</span>
              </button>
            ))}
            {filter && (
              <button type="button" onClick={() => setFilter(null)} className="text-body-sm text-primary hover:underline">
                Tout voir
              </button>
            )}
          </div>
        )}

        {adding && (
          <NoteForm
            accessToken={accessToken}
            onCancel={() => setAdding(false)}
            onSaved={(list) => { setNotes(list); setAdding(false); toast.success("Note ajoutée."); }}
            save={(token, values) => addNote(token, entityType, entityId, values)}
          />
        )}

        {editing && (
          <NoteForm
            note={editing}
            accessToken={accessToken}
            onCancel={() => setEditing(null)}
            onSaved={(list) => { setNotes(list); setEditing(null); toast.success("Note corrigée."); }}
            save={(token, values) => updateNote(token, editing.id, values)}
          />
        )}

        {notes !== null && notes.length === 0 && !adding && (
          <p className="rounded-lg border border-border bg-surface-muted px-3 py-2.5 text-body-sm text-ink-muted">
            Aucune note pour l&apos;instant. Notez ici les visites, les relances, les incidents — tout ce qu&apos;un
            collègue devrait savoir en reprenant ce dossier.
          </p>
        )}

        <ol className="flex flex-col gap-3">
          {shown.map((note) => (
            <li key={note.id} className={cn("rounded-lg border p-3.5", TONES[note.category].card)}>
              {/* `flex-1` sur le bloc de texte : un titre long le fait passer à la ligne, au lieu
                  de repousser les boutons de correction sous la date. */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className={cn("h-2 w-2 shrink-0 rounded-full", TONES[note.category].dot)} />
                    <span className="font-label-md text-ink">{note.title ?? NOTE_CATEGORY_LABELS[note.category]}</span>
                    <span className="text-body-xs uppercase tracking-wider text-ink-muted">
                      {NOTE_CATEGORY_LABELS[note.category]}
                    </span>
                  </p>
                  <p className="text-body-xs text-ink-muted">
                    {formatDate(note.createdAt)}
                    {note.author?.name ? ` · ${note.author.name}` : ""}
                    {/* Une correction se dit : une note retouchée ne se lit pas comme l'originale. */}
                    {note.updatedAt && ` · corrigée${note.updatedBy?.name ? ` par ${note.updatedBy.name}` : ""}`}
                  </p>
                </div>
                {/* Une note appartient à qui l'a écrite : le carnet est un registre daté et signé,
                    ce qu'un collègue a constaté doit rester tel qu'il l'a écrit. Le serveur le
                    refuse aussi — l'écran se contente de ne pas proposer l'impossible. */}
                {note.isMine && (
                  <div className="flex shrink-0 gap-1">
                    <button
                      type="button"
                      aria-label={`Corriger la note ${note.title ?? ""}`.trim()}
                      onClick={() => { setAdding(false); setEditing(note); }}
                      className="rounded p-1.5 text-ink-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label={`Retirer la note ${note.title ?? ""}`.trim()}
                      onClick={() => setRemoving(note)}
                      className="rounded p-1.5 text-ink-muted hover:text-danger-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
              </div>
              <p className="mt-2 whitespace-pre-wrap break-words text-body-md text-ink-soft">{note.body}</p>
            </li>
          ))}
        </ol>

        {notes !== null && notes.length > 0 && shown.length === 0 && (
          <p className="text-body-sm text-ink-muted">Aucune note de cette nature.</p>
        )}
      </CardContent>

      <ConfirmDialog
        open={removing !== null}
        icon={Trash2}
        title="Retirer cette note ?"
        description="Elle disparaît du carnet. Elle reste conservée en base, consultable en cas de litige."
        confirmLabel="Retirer"
        onConfirm={remove}
        onCancel={() => setRemoving(null)}
      />
    </Card>
  );
}

function NoteForm({
  note,
  accessToken,
  save,
  onSaved,
  onCancel,
}: {
  note?: EntityNote;
  accessToken: string | null;
  save: (token: string, values: { title: string | null; category: NoteCategory; body: string }) =>
    Promise<{ notes: EntityNote[] }>;
  onSaved: (notes: EntityNote[]) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = React.useState(note?.title ?? "");
  const [category, setCategory] = React.useState<NoteCategory>(note?.category ?? "autre");
  const [body, setBody] = React.useState(note?.body ?? "");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!accessToken || body.trim() === "") return;
    setSubmitting(true);
    setError(null);
    try {
      const r = await save(accessToken, { title: title.trim() || null, category, body: body.trim() });
      onSaved(r.notes);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Enregistrement impossible.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-3.5">
      <p className="font-label-sm uppercase tracking-wider text-ink-muted">
        {note ? "Corriger la note" : "Nouvelle note"}
      </p>

      <div className="flex flex-col gap-1.5">
        <span className="font-label-sm text-ink">Nature</span>
        <div className="flex flex-wrap gap-2">
          {NOTE_CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setCategory(c)}
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-body-sm transition",
                TONES[c].chip,
                category === c ? "ring-2 ring-primary ring-offset-1 font-medium" : "opacity-70 hover:opacity-100",
              )}
            >
              <span className={cn("h-2 w-2 shrink-0 rounded-full", TONES[c].dot)} />
              {NOTE_CATEGORY_LABELS[c]}
            </button>
          ))}
        </div>
      </div>

      <Field label="Titre" htmlFor="note-title" hint="Facultatif — trois mots suffisent.">
        <Input
          id="note-title"
          value={title}
          maxLength={120}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Ex. Visite de contrôle"
        />
      </Field>

      <Field label="Note" htmlFor="note-body" required>
        <textarea
          id="note-body"
          value={body}
          rows={5}
          onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setBody(e.target.value)}
          placeholder="Ce qui s'est passé, ce qui a été dit, ce qui reste à faire."
          className="w-full rounded border border-border-strong bg-surface px-3 py-2 text-body-md text-ink placeholder:text-ink-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        />
      </Field>

      {error && <p role="alert" className="text-body-sm text-danger-fg">{error}</p>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="submit" disabled={body.trim() === "" || submitting} className="w-full sm:w-auto">
          {submitting ? "Enregistrement…" : note ? "Enregistrer la correction" : "Ajouter au carnet"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} className="w-full sm:w-auto">
          Annuler
        </Button>
      </div>
    </form>
  );
}
