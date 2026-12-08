import type { Metadata } from "next";
import { RegisteredMetersView } from "./registered-view";

export const metadata: Metadata = { title: "Charges — Compteurs enregistrés" };

export default function RegisteredMetersPage() {
  return <RegisteredMetersView />;
}
