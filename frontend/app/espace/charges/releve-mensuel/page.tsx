import type { Metadata } from "next";
import { ReleveMensuelView } from "./releve-mensuel-view";

export const metadata: Metadata = { title: "Relevé du mois" };

export default function ReleveMensuelPage() {
  return <ReleveMensuelView />;
}
