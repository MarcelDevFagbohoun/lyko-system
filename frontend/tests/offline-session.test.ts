import { test } from "node:test";
import assert from "node:assert/strict";

import {
  saveOfflineSession,
  loadOfflineSession,
  clearOfflineSession,
  isNetworkFailure,
} from "../lib/offline/session.ts";

/**
 * Session hors ligne — « le hors-ligne ne marche pas », constaté en production le 2026-12-12.
 *
 * Au chargement, l'application appelle `/api/auth/refresh`. C'est un POST, et le cache de lecture
 * ne sert que les GET : sans réseau l'appel échouait, l'application concluait « non authentifié »
 * et renvoyait vers une page de connexion qui, elle, exige le réseau. L'utilisateur se retrouvait
 * dehors alors que ses données étaient en cache.
 *
 * La distinction vérifiée ici est le cœur de la correction : « je ne peux pas vérifier » n'est pas
 * « j'ai vérifié, c'est non ». Un 401 doit continuer à déconnecter, sinon une session révoquée
 * survivrait sept jours sur l'appareil.
 */

/** Sous Node, `navigator` existe déjà en lecture seule : on redéfinit la propriété. */
function définirEnLigne(valeur: boolean) {
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: valeur },
    configurable: true,
    writable: true,
  });
}

/** `localStorage` minimal : ces tests tournent sous Node, sans navigateur. */
function installerStockage() {
  const données = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => (données.has(k) ? données.get(k)! : null),
    setItem: (k: string, v: string) => void données.set(k, v),
    removeItem: (k: string) => void données.delete(k),
    clear: () => données.clear(),
  };
  return données;
}

test("l'identité est relue après une coupure réseau", () => {
  installerStockage();
  saveOfflineSession({ id: 3, role: "dg" }, { id: 1, name: "Demo Immo" });

  const session = loadOfflineSession<{ id: number; role: string }, { name: string }>();
  assert.equal(session?.user.id, 3);
  assert.equal(session?.tenant.name, "Demo Immo");
});

test("le jeton d'accès n'est jamais enregistré sur l'appareil", () => {
  const données = installerStockage();
  saveOfflineSession({ id: 3, accessToken: undefined }, { id: 1 });

  // Un jeton persisté deviendrait une clé d'entrée vers le serveur sur un appareil perdu.
  const brut = [...données.values()].join(" ");
  assert.ok(!brut.includes("accessToken"), "aucune trace de jeton ne doit figurer dans le stockage");
});

test("au-delà de 7 jours, la session n'est plus restaurée et s'efface", () => {
  const données = installerStockage();
  saveOfflineSession({ id: 3 }, { id: 1 });

  // On vieillit l'empreinte de 8 jours.
  const stockée = JSON.parse(données.get("lyko-offline-session")!);
  stockée.savedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  données.set("lyko-offline-session", JSON.stringify(stockée));

  assert.equal(loadOfflineSession(), null);
  assert.equal(données.get("lyko-offline-session"), undefined, "une session périmée ne doit pas traîner");
});

test("à 6 jours, elle est encore valable", () => {
  const données = installerStockage();
  saveOfflineSession({ id: 3 }, { id: 1 });
  const stockée = JSON.parse(données.get("lyko-offline-session")!);
  stockée.savedAt = Date.now() - 6 * 24 * 60 * 60 * 1000;
  données.set("lyko-offline-session", JSON.stringify(stockée));

  assert.ok(loadOfflineSession(), "un agent hors couverture depuis six jours doit encore entrer");
});

test("se déconnecter efface vraiment l'identité", () => {
  const données = installerStockage();
  saveOfflineSession({ id: 3 }, { id: 1 });
  clearOfflineSession();

  assert.equal(loadOfflineSession(), null);
  assert.equal(données.size, 0);
});

test("un refus du serveur déconnecte, une panne réseau non", () => {
  définirEnLigne(true);

  // Le serveur a répondu : il a vérifié, c'est non.
  assert.equal(isNetworkFailure({ status: 401, message: "Session invalide" }), false);
  assert.equal(isNetworkFailure({ status: 403 }), false);
  assert.equal(isNetworkFailure({ status: 500 }), false);

  // `fetch` n'a jamais atteint le serveur : on ne sait rien, on ne déconnecte pas.
  assert.equal(isNetworkFailure(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkFailure(undefined), true);
});

test("navigateur déclaré hors ligne : même un objet à statut compte comme panne réseau", () => {
  définirEnLigne(false);
  // Le navigateur sait qu'il n'y a pas de réseau : inutile de supposer que le serveur a parlé.
  assert.equal(isNetworkFailure({ status: 401 }), true);
});

test("un stockage illisible ne fait jamais échouer l'application", () => {
  const données = installerStockage();
  données.set("lyko-offline-session", "{ceci n'est pas du JSON");
  assert.equal(loadOfflineSession(), null);

  données.set("lyko-offline-session", JSON.stringify({ user: null, savedAt: Date.now() }));
  assert.equal(loadOfflineSession(), null, "une empreinte sans utilisateur ne vaut rien");
});
