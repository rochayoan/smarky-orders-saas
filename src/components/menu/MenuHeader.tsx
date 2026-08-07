/**
 * Encabezado comercial de la tienda (hero compacto). Server Component sin
 * interactividad. El bloque redondo es el espacio reservado para el logo:
 * reemplazar el emoji por `<Image src="/menu/logo.webp" ... />` cuando exista.
 *
 * No muestra estado abierto/cerrado, horarios, tiempos de entrega, descuentos ni
 * promociones: esos datos no existen en el modelo y no deben inventarse.
 */
export function MenuHeader() {
  return (
    <header className="relative overflow-hidden bg-[#0b3d2e] px-4 pt-[max(1.25rem,env(safe-area-inset-top))] pb-5 text-white">
      {/* Acento de marca (gradiente). Deja espacio para un banner real más adelante. */}
      <div
        className="pointer-events-none absolute -top-10 -right-16 h-48 w-48 rounded-full bg-emerald-400/20 blur-2xl"
        aria-hidden
      />
      <div
        className="pointer-events-none absolute -bottom-14 -left-10 h-40 w-40 rounded-full bg-lime-300/10 blur-2xl"
        aria-hidden
      />

      {/* Contenido centrado en desktop para alinear con el catálogo. */}
      <div className="relative mx-auto max-w-5xl">
        <div className="flex items-center gap-3">
          <div
            className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-white/10 text-3xl ring-1 ring-white/20"
            aria-hidden
          >
            🍔
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-2xl leading-tight font-bold tracking-tight">La Fija</h1>
            <p className="mt-0.5 truncate text-sm font-medium text-emerald-100/90">
              Hamburguesas a la parrilla · Santa Cruz
            </p>
          </div>
        </div>

        <p className="mt-3 max-w-prose text-sm leading-relaxed text-emerald-50/80">
          Elige tus hamburguesas, arma tu carrito y termina el pedido por WhatsApp.
        </p>
      </div>
    </header>
  );
}
