/**
 * Chiffrement du cache hors-ligne — AES-GCM 256 bits via l'API Web Crypto native (aucune
 * dépendance).
 *
 * HISTORIQUE DE LA DÉCISION, parce qu'elle a changé et que le compromis doit rester lisible.
 *
 * À l'audit de sécurité (étape 49/50), deux options ont été présentées à l'utilisateur : clé
 * persistée sur l'appareil, ou clé uniquement en mémoire. Il avait choisi la mémoire, pour que la
 * clé ne touche jamais le disque — protection contre une copie brute du profil du navigateur,
 * appareil volé ou analyse forensique.
 *
 * Conséquence constatée en production le 2026-12-12 : « le hors-ligne ne marche pas ». Et pour
 * cause — une nouvelle clé était générée à CHAQUE chargement de page, donc tout le cache devenait
 * illisible à la réouverture de l'application. Or ouvrir l'application sans réseau, c'est
 * exactement un chargement de page. Le hors-ligne ne pouvait fonctionner que dans un onglet resté
 * ouvert sans interruption, et un paiement mis en file puis suivi d'un rechargement était perdu
 * pour de bon.
 *
 * Mis devant ce constat, l'utilisateur a tranché dans l'autre sens le 2026-12-12 : la clé est
 * désormais PERSISTÉE dans `localStorage`. Ce que cela coûte, en toutes lettres : quiconque accède
 * au profil du navigateur de l'appareil — vol, poste partagé non verrouillé, copie du disque —
 * peut déchiffrer le cache des pages déjà consultées. Ce que cela permet : le hors-ligne
 * fonctionne réellement sur le terrain, et une saisie mise en file survit à un rechargement.
 *
 * Trois garde-fous conservés :
 * - la clé est effacée à la déconnexion, en même temps que le cache (poste partagé) ;
 * - elle n'est jamais envoyée au serveur, ni incluse dans une sauvegarde applicative ;
 * - une clé illisible ou corrompue est remplacée en silence, le cache étant alors traité comme
 *   absent plutôt que comme une erreur.
 */

let sessionKey: CryptoKey | null = null;
let sessionKeyPromise: Promise<CryptoKey> | null = null;

const KEY_STORAGE = "lyko-offline-key";

function isWebCryptoAvailable() {
  return typeof crypto !== "undefined" && !!crypto.subtle;
}

/** `localStorage` peut lever (navigation privée stricte, stockage refusé) : jamais fatal ici. */
function readStoredKey(): string | null {
  try {
    return localStorage.getItem(KEY_STORAGE);
  } catch {
    return null;
  }
}

function writeStoredKey(raw: string): void {
  try {
    localStorage.setItem(KEY_STORAGE, raw);
  } catch {
    // Stockage indisponible : on retombe sur le comportement d'avant — clé en mémoire seule,
    // donc cache perdu au rechargement. Dégradé, mais jamais une erreur pour l'utilisateur.
  }
}

async function importKey(raw: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", base64ToBuf(raw), { name: "AES-GCM" }, true, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * Charge la clé depuis l'appareil, ou en crée une au premier besoin.
 *
 * `extractable: true` est indispensable pour pouvoir l'exporter et la relire au chargement
 * suivant — c'est le prix du choix de persistance, pas un oubli.
 */
function getOrCreateKey(): Promise<CryptoKey> {
  if (sessionKey) return Promise.resolve(sessionKey);
  if (sessionKeyPromise) return sessionKeyPromise;

  sessionKeyPromise = (async () => {
    const stored = readStoredKey();
    if (stored) {
      try {
        const key = await importKey(stored);
        sessionKey = key;
        return key;
      } catch {
        // Clé corrompue : on en refait une. Le cache chiffré avec l'ancienne devient illisible,
        // donc traité comme absent — sans conséquence pour l'utilisateur.
      }
    }
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
      "encrypt",
      "decrypt",
    ]);
    const exported = await crypto.subtle.exportKey("raw", key);
    writeStoredKey(bufToBase64(exported));
    sessionKey = key;
    return key;
  })();

  return sessionKeyPromise;
}

function bufToBase64(buf: ArrayBuffer): string {
  let binary = "";
  new Uint8Array(buf).forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary);
}

function base64ToBuf(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/**
 * Force une NOUVELLE clé au prochain besoin — appelée à la déconnexion
 * (`clearOfflineData`, poste partagé entre employés) : la base est déjà
 * entièrement vidée à ce moment-là, donc rien à re-déchiffrer avec l'ancienne
 * clé, mais on ne réutilise jamais la même clé d'un contexte de session à
 * l'autre par principe (défense en profondeur).
 */
export function resetSessionKey(): void {
  sessionKey = null;
  sessionKeyPromise = null;
  // La clé est maintenant sur l'appareil : l'effacer fait partie de la déconnexion, sans quoi le
  // cache de l'employé précédent resterait déchiffrable par le suivant sur un poste partagé.
  try {
    localStorage.removeItem(KEY_STORAGE);
  } catch {
    // Stockage indisponible : rien à effacer.
  }
}

export type EncryptedPayload = { iv: string; data: string };

/** Chiffre une valeur JSON-sérialisable. IV aléatoire à chaque appel (jamais réutilisé avec la même clé). */
export async function encryptValue(value: unknown): Promise<EncryptedPayload> {
  if (!isWebCryptoAvailable()) throw new Error("Web Crypto indisponible");
  const key = await getOrCreateKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return { iv: bufToBase64(iv.buffer), data: bufToBase64(cipher) };
}

/**
 * Déchiffre une valeur. Renvoie `undefined` (jamais ne lève) si la clé ne correspond pas à celle
 * qui a servi à chiffrer — après une déconnexion, ou si la clé stockée a été effacée.
 */
export async function decryptValue<T = unknown>(payload: EncryptedPayload): Promise<T | undefined> {
  if (!isWebCryptoAvailable()) return undefined;
  try {
    const key = await getOrCreateKey();
    const iv = base64ToBuf(payload.iv);
    const cipher = base64ToBuf(payload.data);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return JSON.parse(new TextDecoder().decode(plaintext)) as T;
  } catch {
    return undefined;
  }
}
