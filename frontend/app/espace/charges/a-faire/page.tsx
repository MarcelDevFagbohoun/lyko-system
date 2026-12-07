import type { Metadata } from "next";
import { TodoView } from "./todo-view";

export const metadata: Metadata = { title: "Charges — À faire" };

export default function ChargesTodoPage() {
  return <TodoView />;
}
