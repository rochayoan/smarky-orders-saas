'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { consoleLogoutAction } from '@/app/conversaciones/actions';

/**
 * Marco de la consola de canal. Mismo lenguaje visual que `DashboardShell`
 * (sidebar zinc, barra móvil, drawer), pero con marca Smarky y sin navegación
 * al motor comercial: la consola es un módulo aparte.
 */

function Brand() {
  return (
    <div className="flex items-center gap-2.5 px-5 py-5">
      <span className="grid h-9 w-9 place-items-center rounded-xl bg-zinc-900 text-sm font-bold text-white shadow-sm dark:bg-white dark:text-zinc-900">SM</span>
      <span className="flex flex-col leading-tight">
        <span className="text-base font-semibold tracking-tight">Smarky</span>
        <span className="text-[11px] text-zinc-400">Conversaciones</span>
      </span>
    </div>
  );
}

const NAV = [
  { href: '/conversaciones', label: 'Conversaciones', icon: '💬' },
  { href: '/conversaciones/plantillas', label: 'Plantillas', icon: '📝' },
] as const;

function Nav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="flex flex-1 flex-col gap-1 px-3">
      {NAV.map((item) => {
        const active = pathname === item.href;
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition ${
              active
                ? 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-900'
                : 'text-zinc-600 hover:bg-black/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.06]'
            }`}
          >
            <span aria-hidden>{item.icon}</span>
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

function LogoutButton() {
  return (
    <form action={consoleLogoutAction} className="px-3 pb-4">
      <button
        type="submit"
        className="w-full rounded-lg border border-black/10 px-3 py-2 text-sm font-medium text-zinc-600 hover:bg-black/[0.04] dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
      >
        Cerrar sesión
      </button>
    </form>
  );
}

export function ConsoleShell({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="min-h-full">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-black/[0.07] bg-white dark:border-white/10 dark:bg-zinc-950 lg:flex">
        <Brand />
        <Nav />
        <LogoutButton />
      </aside>

      <div className="sticky top-0 z-20 flex items-center justify-between border-b border-black/[0.07] bg-white/90 px-4 py-3 backdrop-blur dark:border-white/10 dark:bg-zinc-950/90 lg:hidden">
        <button type="button" onClick={() => setOpen(true)} aria-label="Abrir menú" className="rounded-lg p-2 text-zinc-600 hover:bg-black/5 dark:text-zinc-300 dark:hover:bg-white/10">☰</button>
        <span className="text-sm font-semibold">Smarky</span>
        <span className="w-9" />
      </div>

      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button type="button" aria-label="Cerrar menú" className="absolute inset-0 bg-black/30" onClick={() => setOpen(false)} />
          <div className="relative flex h-full w-64 flex-col border-r border-black/10 bg-white dark:border-white/10 dark:bg-zinc-950">
            <Brand />
            <Nav onNavigate={() => setOpen(false)} />
            <LogoutButton />
          </div>
        </div>
      )}

      <main className="lg:pl-60">
        <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">{children}</div>
      </main>
    </div>
  );
}
