"use client";

import dynamic from "next/dynamic";


export const LocationPicker = dynamic(() => import("@/components/properties/location-picker"), {
  ssr: false,
  loading: () => <div className="flex h-[280px] items-center justify-center rounded-lg border border-border-strong bg-surface-muted text-body-sm text-ink-muted">Chargement de la carte…</div>,
});

// La longueur d'un numéro de compteur ne regarde pas le logiciel : un avertissement se déclenchait
// dès qu'il ne faisait pas exactement 14 caractères, ce qui criait au loup sur des compteurs
// parfaitement valides. Retiré le 2026-12-10 à la demande de l'utilisateur.

export const UNIT_STATUS_BADGE = {
  libre: { variant: "success" as const, label: "Libre" },
  loue: { variant: "neutral" as const, label: "Loué" },
  reserve: { variant: "warning" as const, label: "Réservé" },
};

