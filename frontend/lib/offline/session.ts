"use client";

/**
 * Mémoire de la session, pour ne plus déconnecter l'utilisateur quand le réseau tombe.
 *
 * Au chargement, l'application appelle `/api/auth/refresh` pour obtenir son jeton. C'est un POST,
 * et le cache de lecture ne sert que les GET : hors réseau, l'appel échouait, l'application
 * concluait « non authentifié » et renvoyait vers une page de connexion qui, elle, exige le
 * réseau. L'utilisateur se retrouvait dehors, alors que ses données étaient en cache à portée de
 * main. Constaté en production le 2026-12-12 — « le hors-ligne ne marche pas ».
 *
 * On garde donc une empreinte de l'identité (utilisateur, entreprise), relue uniquement quand le
 * refresh échoue FAUTE DE RÉSEAU. Un refus du serveur — 401, session révoquée, mot de passe
 * changé — doit continuer à déconnecter : c'est toute la différence entre « je ne peux pas
 * vérifier » et « j'ai vérifié, c'est non ».
 *
 * Le jeton d'accès n'est JAMAIS enregistré ici. Hors ligne il ne servirait à rien (aucun appel ne
 * part), et sur l'appareil il deviendrait une clé d'entrée vers le serveur. Les lectures passent
 * par le cache, les écritures par la file d'attente.
 *
 * Validité choisie par l'utilisateur le 2026-12-12 : 7 jours, pour un agent souvent hors
 * couverture. Au-delà, l'application redemande une vraie connexion. Ce que cela coûte est à dire
 * en clair : un appareil perdu donne une semaine d'accès aux pages déjà consultées.
 */

const STORAGE_KEY = "lyko-offline-session";
const VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;

export type OfflineSession<U = unknown, T = unknown> = {
  user: U;
  tenant: T;
  savedAt: number;
};

/** Enregistre l'identité après une authentification réussie. Jamais le jeton. */
export function saveOfflineSession(user: unknown, tenant: unknown): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ user, tenant, savedAt: Date.now() }));
  } catch {
    // Stockage refusé (navigation privée stricte) : le hors-ligne sera simplement indisponible.
  }
}

/**
 * Relit l'identité si elle est encore valable. Renvoie `null` au-delà des 7 jours, et efface
 * l'empreinte au passage — une session périmée ne doit pas traîner sur l'appareil.
 */
export function loadOfflineSession<U = unknown, T = unknown>(): OfflineSession<U, T> | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OfflineSession<U, T>;
    if (typeof parsed?.savedAt !== "number" || !parsed.user) return null;
    if (Date.now() - parsed.savedAt > VALIDITY_MS) {
      clearOfflineSession();
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearOfflineSession(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Rien à effacer.
  }
}

/**
 * Distingue « le réseau est injoignable » de « le serveur a répondu non ».
 *
 * C'est le cœur de la correction : seul le premier cas autorise à restaurer une session hors
 * ligne. Une `ApiError` porte un statut HTTP, donc le serveur a parlé ; une erreur de `fetch` sans
 * statut signifie qu'on ne l'a jamais atteint.
 */
export function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  return !(err && typeof err === "object" && "status" in err && typeof (err as { status: unknown }).status === "number");
}
