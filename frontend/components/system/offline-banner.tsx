"use client";

import { CloudOff } from "lucide-react";

import { useAuth } from "@/lib/auth/auth-context";
import { useOnlineStatus } from "@/lib/offline/use-online-status";

/**
 * Bandeau d'état hors ligne.
 *
 * Sans lui, l'application se comporte normalement en apparence mais affiche des données figées :
 * l'utilisateur encaisse un loyer en croyant qu'il est enregistré, et ne découvre qu'il était hors
 * réseau qu'en cherchant le paiement plus tard. Dire l'état est la moitié du travail hors-ligne.
 *
 * Deux situations distinctes, et elles ne se valent pas :
 *
 * - `offline` (session restaurée depuis l'appareil au démarrage, sans jeton) : les données
 *   affichées sont celles de la dernière visite, elles peuvent avoir vieilli.
 * - réseau perdu en cours de route, session pleine : les données sont celles du chargement, et la
 *   file d'attente prendra les saisies.
 */
export function OfflineBanner() {
  const { status, offline } = useAuth();
  const online = useOnlineStatus();

  if (status !== "authenticated") return null;
  if (online && !offline) return null;

  return (
    <div
      role="status"
      className="flex items-start gap-2.5 border-b border-warning-border bg-warning-bg px-4 py-2.5 text-warning-fg sm:px-6"
    >
      <CloudOff size={16} className="mt-0.5 shrink-0" aria-hidden />
      <p className="text-body-sm">
        <strong className="font-label-sm">Hors ligne.</strong>{" "}
        {offline
          ? "Les informations affichées datent de votre dernière connexion."
          : "Les informations affichées ne se mettent plus à jour."}{" "}
        Vos encaissements et vos plaintes sont enregistrés sur l&apos;appareil et partiront au
        retour du réseau. Les créations (locataire, bien, bail) restent indisponibles.
      </p>
    </div>
  );
}
