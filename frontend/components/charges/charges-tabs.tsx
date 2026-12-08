"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * Charges locatives, étape 5/5 — la navigation du module (spécification du 2026-12-07).
 *
 * La spécification demande quatre onglets : À faire, Compteurs gérés, Compteurs enregistrés,
 * Récapitulatif mensuel. Il y en a cinq ici, parce que « Factures » existait avant ce module et
 * reste l'écran où l'on encaisse les règlements des locataires : le retirer casserait le travail
 * quotidien. Il passe donc en tête, et les quatre onglets demandés suivent dans l'ordre de la
 * spécification.
 *
 * Les deux écrans de l'ancien cycle — « Le point des charges » et « Relevés par immeuble » — ne sont
 * pas des onglets : ils servent l'autre modèle de gestion, celui où le PROPRIÉTAIRE règle la facture
 * de la régie. Ils restent accessibles depuis l'écran Factures.
 */

const TABS = [
  { href: "/espace/charges", label: "Factures", exact: true },
  { href: "/espace/charges/tableau", label: "Charges locatives" },
  { href: "/espace/charges/releve-mensuel", label: "Relevé du mois" },
];

export function ChargesTabs() {
  const pathname = usePathname();

  return (
    // `overflow-x-auto` seul, sans barre visible : sur téléphone les onglets ne tiennent pas, et
    // les empiler ferait descendre le contenu de plusieurs lignes à chaque écran.
    //
    // Pas de marge négative : `-mx-1` faisait dépasser la barre de 4 px de chaque côté de son
    // conteneur, donc 4 px de défilement horizontal sur toute la page. Le `px-1` suffit à laisser
    // respirer l'anneau de focus du premier et du dernier onglet.
    <nav aria-label="Sections des charges" className="overflow-x-auto px-1">
      <ul className="flex w-max min-w-full gap-1 border-b border-border">
        {TABS.map((tab) => {
          const active = tab.exact ? pathname === tab.href : pathname.startsWith(tab.href);
          return (
            <li key={tab.href}>
              <Link
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={
                  active
                    ? "block whitespace-nowrap border-b-2 border-primary px-3 py-2 text-body-sm font-medium text-primary"
                    : "block whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-body-sm text-ink-muted hover:text-ink"
                }
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
