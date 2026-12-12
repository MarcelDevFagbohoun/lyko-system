"use client";

import * as React from "react";
import { apiFetch, ApiError } from "@/lib/api/client";
import {
  saveOfflineSession,
  loadOfflineSession,
  clearOfflineSession,
  isNetworkFailure,
} from "@/lib/offline/session";

export type AuthUser = {
  id: number;
  firstName: string;
  lastName: string;
  phone: string;
  identifier: string | null;
  email: string | null;
  role: "dg" | "comptable" | "agent";
  mustChangePassword: boolean;
  // Intitulé de poste choisi par l'admin à la création du compte (ex. « Secrétaire »).
  jobTitle?: string | null;
  permissions: string[];
  // Cachet personnel (apposé sur les quittances des paiements que cet
  // employé encaisse lui-même) — voir /espace/mon-compte.
  stampUrl: string | null;
  // Photo de profil — purement visuelle dans l'app, jamais sur un document PDF.
  avatarUrl: string | null;
  // Tampon « PAYÉ » sur les quittances/reçus d'entrée délivrés par CET employé (demande utilisateur,
  // 2026-11-11) — visible/réglable uniquement si `permissions` contient `loyers_encaisser`, ou si
  // `role === "dg"`. Par défaut activé.
  showPaidStamp: boolean;
};

export type RoleTitles = { dg: string; comptable: string; agent: string };

export type AuthTenant = {
  id: number;
  companyName: string;
  rccm: string;
  ifu: string;
  contactPhone: string;
  // Pays choisi à l'inscription (demande utilisateur, 2026-10-18) — `null` pour toute entreprise
  // inscrite avant cette étape.
  country: string | null;
  logoUrl: string | null;
  // Nom des 3 postes chez cette entreprise (Réglages) — remplace les
  // libellés fixes "Admin"/"Comptable"/"Agent" partout où un rôle est
  // affiché, y compris le sélecteur de poste à la connexion employé.
  roleTitles: RoleTitles;
  // Paiement en ligne FedaPay activé (liens de paiement, bouton « Payer » du portail).
  onlinePaymentEnabled: boolean;
  // Convention de paiement du loyer par défaut (avance/terme échu) — pré-
  // remplit le formulaire de création de bail (réglable dans Paramètres).
  defaultRentTiming: "avance" | "terme_echu";
  // Prorata d'entrée par défaut (étape 42) — même raisonnement que `defaultRentTiming` ci-dessus.
  defaultEntryProration: "aucun" | "prorata";
  // Cautions supplémentaires activées (étape 43) — même raisonnement : lisible par tout employé qui
  // crée un bail, réglable par le DG dans Paramètres.
  depositSbeeEnabled: boolean;
  depositSonebEnabled: boolean;
  depositPeintureEnabled: boolean;
  // Module Charges (SONEB/SBEE) activé pour cette entreprise (Paramètres) : sinon menus et écrans masqués.
  chargesEnabled: boolean;
};

type AuthStatus = "loading" | "authenticated" | "unauthenticated";

type AuthState = {
  user: AuthUser | null;
  tenant: AuthTenant | null;
  accessToken: string | null;
  status: AuthStatus;
  /**
   * Session restaurée depuis l'appareil parce que le réseau était injoignable au démarrage
   * (2026-12-12). L'identité est connue, mais il n'y a PAS de jeton : les lectures viennent du
   * cache, les écritures vont dans la file. Permet d'afficher un bandeau honnête plutôt que de
   * laisser croire que tout est normal.
   */
  offline: boolean;
};

type AuthContextValue = AuthState & {
  login: (phone: string, password: string) => Promise<void>;
  loginEmployee: (identifier: string, password: string) => Promise<void>;
  // Vérification d'email obligatoire (demande utilisateur, 2026-10-18) : l'inscription ne
  // connecte plus immédiatement — elle renvoie l'email pour lequel un code à 8 chiffres vient
  // d'être envoyé. `verifyEmail`/`resendVerificationCode` complètent le flux.
  register: (formData: FormData) => Promise<{ email: string }>;
  verifyEmail: (email: string, code: string) => Promise<void>;
  resendVerificationCode: (email: string) => Promise<void>;
  logout: () => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string, confirmNewPassword: string) => Promise<void>;
  updateMyProfile: (input: {
    avatar?: File;
    stamp?: File;
    removeAvatar?: boolean;
    removeStamp?: boolean;
    showPaidStamp?: boolean;
  }) => Promise<void>;
  refreshUser: () => Promise<void>;
};

const AuthContext = React.createContext<AuthContextValue | null>(null);

const INITIAL_STATE: AuthState = { user: null, tenant: null, accessToken: null, status: "loading", offline: false };

/**
 * Session d'authentification (étapes 2 et 3). L'access token vit en mémoire
 * (jamais localStorage) ; le refresh token est un cookie httpOnly géré par
 * le backend. Au chargement, on tente un /refresh silencieux pour
 * restaurer la session (« retrouve son espace avec son logo »).
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = React.useState<AuthState>(INITIAL_STATE);
  const accessTokenRef = React.useRef<string | null>(null);
  accessTokenRef.current = state.accessToken;

  React.useEffect(() => {
    let cancelled = false;

    async function restore() {
      try {
        const { accessToken } = await apiFetch<{ accessToken: string }>("/api/auth/refresh", {
          method: "POST",
        });
        const me = await apiFetch<{ user: AuthUser; tenant: AuthTenant }>("/api/auth/me", {
          accessToken,
        });
        if (!cancelled) {
          setState({ user: me.user, tenant: me.tenant, accessToken, status: "authenticated", offline: false });
          saveOfflineSession(me.user, me.tenant);
        }
      } catch (err) {
        // Réseau injoignable : on repart de l'identité mémorisée plutôt que d'expulser
        // l'utilisateur vers une page de connexion qui, elle, exige le réseau (2026-12-12).
        // Un REFUS du serveur (401, session révoquée) passe ici avec un statut HTTP et doit
        // continuer à déconnecter : « je ne peux pas vérifier » n'est pas « j'ai vérifié, c'est
        // non ».
        if (isNetworkFailure(err)) {
          const mémorisée = loadOfflineSession<AuthUser, AuthTenant>();
          if (mémorisée && !cancelled) {
            setState({
              user: mémorisée.user,
              tenant: mémorisée.tenant,
              accessToken: null,
              status: "authenticated",
              offline: true,
            });
            return;
          }
        } else {
          clearOfflineSession();
        }
        if (!cancelled) {
          setState({ user: null, tenant: null, accessToken: null, status: "unauthenticated", offline: false });
        }
      }
    }

    restore();
    return () => {
      cancelled = true;
    };
  }, []);

  // Rafraîchissement automatique du jeton d'accès (audit sécurité/logique,
  // bug corrigé) : `JWT_ACCESS_TTL` côté backend est de 15 minutes, mais rien
  // ne le renouvelait jamais — n'importe quel onglet resté ouvert plus
  // longtemps tombait en erreur « Session invalide ou expirée » sur chaque
  // appel, sans redirection ni récupération automatique (l'utilisateur devait
  // deviner qu'il fallait recharger la page). Rafraîchit silencieusement
  // pendant que la session est active — périodiquement, et aussi dès que
  // l'onglet redevient visible (couvre un ordinateur mis en veille plus
  // longtemps qu'un `setInterval` seul ne peut le détecter, puisqu'il ne
  // tourne pas pendant la veille).
  React.useEffect(() => {
    if (state.status !== "authenticated") return;

    let cancelled = false;
    let refreshing = false;

    async function silentlyRefresh() {
      if (refreshing) return;
      refreshing = true;
      try {
        const { accessToken } = await apiFetch<{ accessToken: string }>("/api/auth/refresh", { method: "POST" });
        // `offline: false` : le réseau est revenu, la session redevient pleine et le bandeau
        // disparaît de lui-même (2026-12-12).
        if (!cancelled) setState((s) => (s.status === "authenticated" ? { ...s, accessToken, offline: false } : s));
      } catch (err) {
        // Le serveur a explicitement rejeté le cookie de refresh (révoqué,
        // expiré) : la session est réellement terminée. Une simple panne
        // réseau passagère (pas une `ApiError`) ne doit jamais déconnecter
        // qui que ce soit — le prochain tick réessaiera.
        if (!cancelled && err instanceof ApiError) {
          setState({ user: null, tenant: null, accessToken: null, status: "unauthenticated", offline: false });
          clearOfflineSession();
        }
      } finally {
        refreshing = false;
      }
    }

    const intervalId = setInterval(silentlyRefresh, 10 * 60 * 1000);
    // Retour du réseau : on ne fait pas attendre l'utilisateur jusqu'au prochain tick de dix
    // minutes pour retrouver une session pleine — c'est le moment où il veut synchroniser sa file.
    window.addEventListener("online", silentlyRefresh);
    function onVisibilityChange() {
      if (document.visibilityState === "visible") silentlyRefresh();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
      window.removeEventListener("online", silentlyRefresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [state.status]);

  const login = React.useCallback(async (phone: string, password: string) => {
    const res = await apiFetch<{ user: AuthUser; tenant: AuthTenant; accessToken: string }>(
      "/api/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone, password }),
      },
    );
    setState({ user: res.user, tenant: res.tenant, accessToken: res.accessToken, status: "authenticated", offline: false });
    saveOfflineSession(res.user, res.tenant);
  }, []);

  const loginEmployee = React.useCallback(
    async (identifier: string, password: string) => {
      const res = await apiFetch<{ user: AuthUser; tenant: AuthTenant; accessToken: string }>(
        "/api/auth/login-employee",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ identifier, password }),
        },
      );
      setState({ user: res.user, tenant: res.tenant, accessToken: res.accessToken, status: "authenticated", offline: false });
    saveOfflineSession(res.user, res.tenant);
    },
    [],
  );

  const register = React.useCallback(async (formData: FormData) => {
    const res = await apiFetch<{ pendingVerification: true; email: string }>("/api/auth/register", {
      method: "POST",
      body: formData,
    });
    return { email: res.email };
  }, []);

  const verifyEmail = React.useCallback(async (email: string, code: string) => {
    const res = await apiFetch<{ user: AuthUser; tenant: AuthTenant; accessToken: string }>(
      "/api/auth/verify-email",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code }),
      },
    );
    setState({ user: res.user, tenant: res.tenant, accessToken: res.accessToken, status: "authenticated", offline: false });
    saveOfflineSession(res.user, res.tenant);
  }, []);

  const resendVerificationCode = React.useCallback(async (email: string) => {
    await apiFetch("/api/auth/resend-verification-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
  }, []);

  const logout = React.useCallback(async () => {
    await apiFetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    setState({ user: null, tenant: null, accessToken: null, status: "unauthenticated", offline: false });
    // L'identité mémorisée pour le hors-ligne part avec le reste : se déconnecter doit vraiment
    // déconnecter, y compris sans réseau.
    clearOfflineSession();
    // Poste potentiellement partagé entre employés : le cache hors-ligne
    // (étape 11) ne doit jamais rester consultable par la session suivante.
    // L'appelant (EspaceSidebar) est responsable d'avertir si des actions de
    // la file d'attente ne sont pas encore synchronisées avant d'appeler ceci.
    const { clearOfflineData } = await import("@/lib/offline/db");
    await clearOfflineData();
  }, []);

  const refreshUser = React.useCallback(async () => {
    const accessToken = accessTokenRef.current;
    if (!accessToken) return;
    const me = await apiFetch<{ user: AuthUser; tenant: AuthTenant }>("/api/auth/me", { accessToken });
    setState((s) => ({ ...s, user: me.user, tenant: me.tenant }));
  }, []);

  const changePassword = React.useCallback(
    async (currentPassword: string, newPassword: string, confirmNewPassword: string) => {
      await apiFetch("/api/auth/change-password", {
        method: "POST",
        accessToken: accessTokenRef.current ?? undefined,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword, confirmNewPassword }),
      });
      await refreshUser();
    },
    [refreshUser],
  );

  const updateMyProfile = React.useCallback(
    async (input: {
      avatar?: File;
      stamp?: File;
      removeAvatar?: boolean;
      removeStamp?: boolean;
      showPaidStamp?: boolean;
    }) => {
      const fd = new FormData();
      if (input.avatar) fd.append("avatar", input.avatar);
      else if (input.removeAvatar) fd.append("removeAvatar", "true");
      if (input.stamp) fd.append("stamp", input.stamp);
      else if (input.removeStamp) fd.append("removeStamp", "true");
      if (input.showPaidStamp !== undefined) fd.append("showPaidStamp", String(input.showPaidStamp));
      await apiFetch("/api/auth/my-profile", {
        method: "PATCH",
        accessToken: accessTokenRef.current ?? undefined,
        body: fd,
      });
      await refreshUser();
    },
    [refreshUser],
  );

  const value = React.useMemo<AuthContextValue>(
    () => ({
      ...state,
      login,
      loginEmployee,
      register,
      verifyEmail,
      resendVerificationCode,
      logout,
      changePassword,
      updateMyProfile,
      refreshUser,
    }),
    [state, login, loginEmployee, register, verifyEmail, resendVerificationCode, logout, changePassword, updateMyProfile, refreshUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = React.useContext(AuthContext);
  if (!ctx) throw new Error("useAuth doit être utilisé à l'intérieur de <AuthProvider>");
  return ctx;
}
