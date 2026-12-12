"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { LogOut } from "lucide-react";
import { useAuth } from "@/lib/auth/auth-context";
import { EspaceSidebar } from "@/components/espace/espace-sidebar";
import { OfflineBanner } from "@/components/system/offline-banner";
import { CardToneProvider } from "@/components/ui/card";
import { SubscriptionGate } from "@/components/billing/subscription-gate";
import { ASSISTANT_ENABLED } from "@/lib/features";
import { AssistantWidget } from "@/components/assistant/assistant-widget";
import { PushNotificationsPrompt } from "@/components/system/push-notifications-prompt";
import { CADRES, cadreForPath } from "@/lib/module-theme";
import { BrandLogo } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import { fetchSubscription } from "@/lib/api/billing";
import { cn } from "@/lib/utils";

/**
 * Coquille commune à tout l'espace connecté (`/espace/**`) : menu vertical
 * fixe + zone de contenu décalée d'autant à partir de `lg` (auparavant, un
 * en-tête horizontal répété individuellement dans chacune des 29 pages —
 * un seul point d'entrée désormais, voir `EspaceSidebar`).
 *
 * Le décalage `lg:pl-sidebar` n'est appliqué qu'une fois authentifié — sinon
 * l'écran de chargement/accès refusé de `RequireAuth` (dans chaque page,
 * centré sur toute la largeur) se retrouverait décalé à droite pendant que
 * `EspaceSidebar` ne rend encore rien.
 *
 * La couleur de fond des cartes et le filet du haut viennent du « cadre » de la page (rubrique du
 * menu — voir `lib/module-theme.ts`).
 *
 * `key={pathname}` sur `<main>` : sans lui, cet élément ne serait monté
 * qu'une fois (il appartient à la coquille, stable entre navigations) et le
 * fondu d'entrée (`animate-page-in`) ne jouerait qu'au premier chargement —
 * la clé force un remontage à chaque changement de page.
 */
export default function EspaceLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { status, user, accessToken, logout } = useAuth();
  const cadre = CADRES[cadreForPath(pathname)];
  // Tant que l'entreprise n'a jamais acheté d'abonnement, aucune partie de l'espace n'est accessible :
  // seul l'écran de choix et de paiement de l'offre s'affiche, sans menu.
  const [firstPlanPending, setFirstPlanPending] = React.useState<boolean | null>(null);
  // L'abonnement ne se lit qu'avec le rôle DG : demandé pour un employé, il répond 403 — à chaque
  // page, et à chaque changement de page. Un employé n'a de toute façon rien à décider ici : si
  // l'abonnement expire, le serveur refuse TOUS ses appels avec un 402
  // (`entitlements.enforceActiveSubscription`), quel que soit son rôle. L'écran n'a donc rien à
  // vérifier de son côté.
  React.useEffect(() => {
    if (status !== "authenticated") return;
    // Session restaurée hors ligne : il n'y a pas de jeton, donc rien à demander au serveur. Sans
    // ce cas, `firstPlanPending` restait indéfini pour toujours et le layout rendait la div vide
    // ci-dessous — l'application s'ouvrait sur un écran blanc hors réseau (constaté le
    // 2026-12-12, vérifié dans un navigateur). On ne bloque pas : un abonnement ne se paie pas
    // sans réseau, et au retour le serveur refuse de toute façon tous les appels en 402 s'il a
    // expiré (`entitlements.enforceActiveSubscription`).
    if (!accessToken) { setFirstPlanPending(false); return; }
    if (user?.role !== "dg") { setFirstPlanPending(false); return; }
    fetchSubscription(accessToken)
      .then((s) => setFirstPlanPending(s.enforced && (s.status === "pending_payment" || s.status === "none")))
      .catch(() => setFirstPlanPending(false));
  }, [status, accessToken, user?.role, pathname]);

  const onBillingPage = pathname.startsWith("/espace/abonnement");
  React.useEffect(() => {
    if (firstPlanPending && !onBillingPage) router.replace("/espace/abonnement");
  }, [firstPlanPending, onBillingPage, router]);

  if (status === "authenticated" && firstPlanPending === null) return <div className="min-h-screen bg-canvas" />;
  if (status === "authenticated" && firstPlanPending) {
    const isDg = user?.role === "dg";
    // Aucune page de l'espace n'est montée (donc aucun appel serveur) tant que l'offre n'est pas payée.
    if (isDg && !onBillingPage) return <div className="min-h-screen bg-canvas" />;
    return (
      <div className="min-h-screen bg-canvas">
        <header className="flex items-center justify-between border-b border-border bg-surface px-4 py-3 sm:px-8">
          <BrandLogo className="h-9" />
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => { await logout(); router.replace("/connexion"); }}
          >
            <LogOut size={14} /> Se déconnecter
          </Button>
        </header>
        {isDg ? (
          <CardToneProvider tone={cadre.tone}><SubscriptionGate>{children}</SubscriptionGate></CardToneProvider>
        ) : (
          <div className="mx-auto flex max-w-md flex-col items-center gap-2 px-4 py-24 text-center">
            <p className="font-label-md text-ink">Votre espace n&apos;est pas encore ouvert</p>
            <p className="text-body-sm text-ink-muted">La direction de votre entreprise doit d&apos;abord choisir et régler une offre. Vous pourrez ensuite vous connecter.</p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-canvas">
      <EspaceSidebar />
      <main key={pathname} className={cn("animate-page-in", status === "authenticated" && "lg:pl-sidebar")}>
        {/* Dire l'état avant tout le reste : sans ce bandeau, l'application paraît normale en
            affichant des données figées, et un encaissement semble enregistré alors qu'il attend
            dans la file (2026-12-12). */}
        <OfflineBanner />
        {/* Filet de la couleur du cadre : dit d'un coup d'œil dans quelle rubrique du menu l'on se trouve. */}
        {status === "authenticated" && <div aria-hidden className={cn("h-1 w-full", cadre.solid)} />}
        <CardToneProvider tone={cadre.tone}>
          <SubscriptionGate>{children}</SubscriptionGate>
        </CardToneProvider>
      </main>
      {ASSISTANT_ENABLED && status === "authenticated" && <AssistantWidget />}
      {status === "authenticated" && <PushNotificationsPrompt />}
    </div>
  );
}
