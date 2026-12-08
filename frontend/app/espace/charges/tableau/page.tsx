import type { Metadata } from "next";
import { TableauView } from "./tableau-view";

export const metadata: Metadata = { title: "Charges locatives" };

export default function TableauChargesPage() {
  return <TableauView />;
}
