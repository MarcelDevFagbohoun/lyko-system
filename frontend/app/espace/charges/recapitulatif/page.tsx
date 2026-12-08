import type { Metadata } from "next";
import { RecapView } from "./recap-view";

export const metadata: Metadata = { title: "Charges — Récapitulatif mensuel" };

export default function RecapPage() {
  return <RecapView />;
}
