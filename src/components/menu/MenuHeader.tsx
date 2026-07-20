/**
 * Encabezado de la tienda: marca, estado y descripción.
 *
 * Server Component (no tiene interactividad). El bloque redondo es el espacio
 * reservado para el logo: reemplazar el emoji por
 * `<Image src="/menu/logo.webp" ... />` cuando exista el archivo.
 */
export function MenuHeader() {
  return (
    <header className="bg-[#0b3d2e] px-4 pt-[max(1.25rem,env(safe-area-inset-top))] pb-6 text-white">
      <div className="flex items-center gap-3">
        <div
          className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-white/10 text-3xl ring-1 ring-white/20"
          aria-hidden
        >
          ⚽
        </div>
        <div className="min-w-0">
          <h1 className="truncate text-2xl leading-tight font-bold tracking-tight">
            La Fija
          </h1>
          <p className="mt-1 inline-flex items-center gap-1.5 rounded-full bg-emerald-400/15 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden />
            Recibiendo pedidos
          </p>
        </div>
      </div>

      <p className="mt-4 text-sm leading-relaxed text-emerald-50/80">
        Hamburguesas a la parrilla en Santa Cruz. Elige lo tuyo, arma tu carrito
        y termina el pedido por WhatsApp.
      </p>
    </header>
  );
}
