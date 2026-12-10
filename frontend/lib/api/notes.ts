import { apiFetch, type Actor } from "@/lib/api/client";

export type NoteEntityType = "renter" | "owner" | "property";
/** La nature d'une note porte sa couleur à l'écran. L'ordre est celui du sélecteur. */
export const NOTE_CATEGORIES = ["incident", "paiement", "visite", "rappel", "autre"] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export const NOTE_CATEGORY_LABELS: Record<NoteCategory, string> = {
  incident: "Incident",
  paiement: "Paiement",
  visite: "Visite",
  rappel: "Rappel",
  autre: "Autre",
};

export type EntityNote = {
  id: number;
  title: string | null;
  category: NoteCategory;
  body: string;
  createdAt: string;
  updatedAt: string | null;
  author: Actor;
  /** Qui a corrigé la note. `null` tant qu'elle n'a jamais été modifiée. */
  updatedBy: Actor | null;
  /**
   * Vrai si le lecteur est l'auteur. Seul lui peut corriger ou retirer sa note — le carnet est un
   * registre daté et signé, et ce qu'un collègue a constaté doit rester tel qu'il l'a écrit.
   */
  isMine: boolean;
};

export type NoteInput = { title?: string | null; category?: NoteCategory; body: string };

export function listNotes(accessToken: string, entityType: NoteEntityType, entityId: number) {
  return apiFetch<{ notes: EntityNote[] }>(`/api/notes?entityType=${entityType}&entityId=${entityId}`, { accessToken });
}
export function addNote(accessToken: string, entityType: NoteEntityType, entityId: number, note: NoteInput) {
  return apiFetch<{ notes: EntityNote[] }>("/api/notes", {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entityType, entityId, ...note }),
  });
}

export function updateNote(accessToken: string, id: number, note: Partial<NoteInput>) {
  return apiFetch<{ notes: EntityNote[] }>(`/api/notes/${id}`, {
    method: "PATCH",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(note),
  });
}

/** Retrait logique : la note quitte le carnet, pas la base. */
export function deleteNote(accessToken: string, id: number) {
  return apiFetch<{ notes: EntityNote[] }>(`/api/notes/${id}`, { method: "DELETE", accessToken });
}

export type NoteSheet = {
  content: string;
  /** 0 = fiche jamais enregistrée. À renvoyer tel quel à l'enregistrement (détection des modifications simultanées). */
  version: number;
  updatedAt: string | null;
  updatedBy: Actor;
};
export type SheetEntityType = "renter" | "owner";

export function getNoteSheet(accessToken: string, entityType: SheetEntityType, entityId: number) {
  return apiFetch<{ sheet: NoteSheet; legacyNotes: EntityNote[] }>(`/api/notes/sheet?entityType=${entityType}&entityId=${entityId}`, { accessToken });
}
export function saveNoteSheet(accessToken: string, entityType: SheetEntityType, entityId: number, content: string, version: number) {
  return apiFetch<{ sheet: NoteSheet }>("/api/notes/sheet", {
    method: "PUT",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entityType, entityId, content, version }),
  });
}
/** Fiche courante renvoyée par le serveur quand l'enregistrement est refusé parce que quelqu'un d'autre a écrit entre-temps. */
export function conflictSheet(err: unknown): NoteSheet | null {
  const d = (err as { status?: number; details?: unknown })?.details as { sheet?: NoteSheet } | undefined;
  return (err as { status?: number })?.status === 409 && d?.sheet ? d.sheet : null;
}
