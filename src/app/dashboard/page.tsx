import Link from "next/link";
import { ORDER_STATUSES } from "@/types";

export const metadata = {
  title: "Dashboard — La Fija Orders",
};

/**
 * Dashboard interno — PLACEHOLDER (Fase 1).
 *
 * La lista real de pedidos, el detalle y los botones de cambio de estado se
 * implementan en la Fase 5, consumiendo `GET /api/orders` y
 * `PATCH /api/orders/[id]`. Esta página estática solo fija la estructura.
 *
 * Auth: se deja sin autenticación en la Fase 1 (IDEA.md §11); el código queda
 * preparado para agregar Supabase Auth más adelante.
 */
export default function DashboardPage() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-12">
      <div className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Pedidos</h1>
          <p className="text-sm text-zinc-500">
            Dashboard interno — próximamente (Fase 5).
          </p>
        </div>
        <Link href="/" className="text-sm text-zinc-500 hover:underline">
          ← Inicio
        </Link>
      </div>

      <div className="overflow-x-auto rounded-lg border border-black/10 dark:border-white/10">
        <table className="w-full text-left text-sm">
          <thead className="bg-black/[0.03] text-xs uppercase tracking-wide text-zinc-500 dark:bg-white/[0.04]">
            <tr>
              <th className="px-4 py-3 font-medium">N.º</th>
              <th className="px-4 py-3 font-medium">Cliente</th>
              <th className="px-4 py-3 font-medium">Teléfono</th>
              <th className="px-4 py-3 font-medium">Entrega</th>
              <th className="px-4 py-3 font-medium">Total</th>
              <th className="px-4 py-3 font-medium">Estado</th>
              <th className="px-4 py-3 font-medium">Hora</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td
                colSpan={7}
                className="px-4 py-10 text-center text-zinc-400"
              >
                Sin datos aún. La lista de pedidos se conectará en la Fase 5.
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p className="mt-6 text-xs text-zinc-400">
        Estados disponibles: {ORDER_STATUSES.join(" · ")}
      </p>
    </main>
  );
}
