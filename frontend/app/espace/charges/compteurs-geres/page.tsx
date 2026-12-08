import type { Metadata } from "next";
import { ManagedMetersView } from "./managed-view";

export const metadata: Metadata = { title: "Charges — Compteurs gérés" };

export default function ManagedMetersPage() {
  return <ManagedMetersView />;
}
