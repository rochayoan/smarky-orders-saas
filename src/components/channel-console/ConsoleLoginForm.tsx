'use client';

import { useActionState } from 'react';
import { consoleLoginAction, type ConsoleLoginState } from '@/app/conversaciones/actions';

const initial: ConsoleLoginState = { error: null };

const MENSAJES: Record<string, string> = {
  invalid_credentials: 'Correo o contraseña incorrectos.',
  no_membership: 'Tu usuario no tiene acceso a ningún negocio.',
  multiple_tenants: 'Tu usuario pertenece a varios negocios; todavía no se puede elegir uno aquí.',
  tenant_not_active: 'El negocio no está activo.',
  unavailable: 'El acceso no está disponible ahora. Inténtalo en un momento.',
};

export function ConsoleLoginForm() {
  const [state, formAction, pending] = useActionState(consoleLoginAction, initial);

  return (
    <form action={formAction} className="w-full max-w-sm rounded-2xl border border-black/[0.07] bg-white p-8 shadow-sm dark:border-white/10 dark:bg-zinc-900">
      <div className="mb-6 flex flex-col items-center gap-2">
        <span className="grid h-11 w-11 place-items-center rounded-xl bg-zinc-900 text-base font-bold text-white dark:bg-white dark:text-zinc-900">SM</span>
        <h1 className="text-lg font-semibold tracking-tight">Smarky · Conversaciones</h1>
        <p className="text-sm text-zinc-500">Acceso para el equipo del negocio</p>
      </div>

      <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-200" htmlFor="email">
        Correo
      </label>
      <input
        id="email"
        name="email"
        type="email"
        autoComplete="username"
        required
        disabled={pending}
        className="mt-1 w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm shadow-sm focus:border-zinc-400 focus:outline-none disabled:opacity-50 dark:border-white/15 dark:bg-zinc-950"
      />

      <label className="mt-4 block text-sm font-medium text-zinc-700 dark:text-zinc-200" htmlFor="password">
        Contraseña
      </label>
      <input
        id="password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        disabled={pending}
        className="mt-1 w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm shadow-sm focus:border-zinc-400 focus:outline-none disabled:opacity-50 dark:border-white/15 dark:bg-zinc-950"
      />

      {state.error && (
        <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {MENSAJES[state.error] ?? MENSAJES.unavailable}
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="mt-5 w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"
      >
        {pending ? 'Ingresando…' : 'Ingresar'}
      </button>
    </form>
  );
}
