"use client";

import { useEffect } from "react";

/**
 * Enregistre le service worker PWA (mise en cache du shell pour un
 * chargement hors-ligne — section 2). La stratégie de synchronisation
 * complète IndexedDB ↔ MySQL est ajoutée à l'étape 11.
 */
export function ServiceWorkerRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (!("serviceWorker" in navigator)) return;

    const register = () => {
      navigator.serviceWorker.register("/sw.js").catch((err) => {
        console.warn("Échec d'enregistrement du service worker", err);
      });
    };

    // `load` est très souvent DÉJÀ passé quand React exécute ses effets : s'abonner à l'événement
    // sans vérifier l'état courant revenait à attendre un train déjà parti. Le service worker
    // n'était donc jamais enregistré, et l'application ne pouvait pas s'ouvrir hors réseau —
    // cause principale du « le hors-ligne ne marche pas » constaté le 2026-12-12. Vérifié dans un
    // vrai navigateur : `document.readyState` valait « complete » à ce moment-là.
    if (document.readyState === "complete") {
      register();
      return;
    }
    window.addEventListener("load", register);
    return () => window.removeEventListener("load", register);
  }, []);

  return null;
}
