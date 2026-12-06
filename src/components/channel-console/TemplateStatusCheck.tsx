'use client';

import { useActionState } from 'react';
import { templateStatusAction, type TemplateStatusState } from '@/app/conversaciones/actions';
import { accountErrorText } from '@/lib/channel-console/template-messages';
import { TemplateStatusBadge } from './TemplateStatusBadge';

const inicial: TemplateStatusState = { result: null, key: null };

/** Consulta el estado ACTUAL en WhatsApp (sin caché) de una plantilla. */
export function TemplateStatusCheck({ name, language }: { name: string; language: string }) {
  const [state, formAction, pending] = useActionState(templateStatusAction, inicial);
  const r = state.result;

  return (
    <form action={formAction} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="name" value={name} />
      <input type="hidden" name="language" value={language} />
      <button
        type="submit"
        disabled={pending}
        className="rounded-lg border border-black/10 px-2.5 py-1 text-xs font-medium text-zinc-600 hover:bg-black/[0.04] disabled:opacity-50 dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
      >
        {pending ? 'Consultando…' : 'Consultar estado'}
      </button>
      {r && (
        <span role="status" className="flex items-center gap-1.5 text-xs text-zinc-500">
          {r.ok ? (
            <>
              Ahora: <TemplateStatusBadge status={r.status} />
              {r.rejectedReason && <span>· {r.rejectedReason}</span>}
            </>
          ) : (
            <span className="text-red-600 dark:text-red-400">
              {accountErrorText(r.reason, 'message' in r ? r.message : null)}
            </span>
          )}
        </span>
      )}
    </form>
  );
}
