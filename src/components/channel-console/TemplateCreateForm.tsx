'use client';

import { useActionState, useState } from 'react';
import { createTemplateAction, type CreateTemplateState } from '@/app/conversaciones/actions';
import { accountErrorText, draftErrorText } from '@/lib/channel-console/template-messages';
import {
  MAX_BODY_TEXT_LENGTH,
  MAX_BUTTON_TEXT_LENGTH,
  MAX_FOOTER_TEXT_LENGTH,
  MAX_HEADER_TEXT_LENGTH,
  scanVariables,
} from '@/lib/channel/templates';

const inicial: CreateTemplateState = { result: null };

const INPUT =
  'mt-1 w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm shadow-sm focus:border-zinc-400 focus:outline-none disabled:opacity-50 dark:border-white/15 dark:bg-zinc-950';
const LABEL = 'block text-sm font-medium text-zinc-700 dark:text-zinc-200';

function Campo({ error, children }: { error?: string; children: React.ReactNode }) {
  return (
    <div>
      {children}
      {error && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{draftErrorText(error)}</p>}
    </div>
  );
}

/** Alta de una plantilla. La validación del servidor es la que vale; esta ayuda. */
export function TemplateCreateForm() {
  const [state, formAction, pending] = useActionState(createTemplateAction, inicial);
  const [body, setBody] = useState('');
  const [header, setHeader] = useState('');
  const [url, setUrl] = useState('');

  const r = state.result;
  const errores = new Map<string, string>();
  if (r && !r.ok && r.reason === 'invalid_draft') for (const e of r.errors) errores.set(e.field, e.code);

  const vars = scanVariables(body);
  const numVars = vars.ok && vars.format === 'POSITIONAL' ? vars.names.length : 0;
  const cabeceraConVariable = /\{\{1\}\}/.test(header);
  const urlDinamica = /\{\{1\}\}$/.test(url.trim());

  return (
    <form action={formAction} className="space-y-4 rounded-xl border border-black/[0.07] bg-white p-5 dark:border-white/10 dark:bg-zinc-900">
      <div>
        <h2 className="text-base font-semibold tracking-tight">Nueva plantilla</h2>
        <p className="mt-0.5 text-xs text-zinc-500">
          WhatsApp la revisa antes de poder usarla (normalmente minutos; a veces horas). Variables: {'{{1}}'}, {'{{2}}'}…
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Campo error={errores.get('name')}>
          <label className={LABEL}>
            Nombre
            <input name="name" required pattern="[a-z0-9_]{1,512}" placeholder="confirmacion_pedido" disabled={pending} className={`${INPUT} font-mono`} />
          </label>
        </Campo>
        <Campo error={errores.get('language')}>
          <label className={LABEL}>
            Idioma
            <input name="language" required defaultValue="es" pattern="[a-z]{2,3}(_[A-Z]{2})?" disabled={pending} className={`${INPUT} font-mono`} />
          </label>
        </Campo>
        <Campo error={errores.get('category')}>
          <label className={LABEL}>
            Categoría
            <select name="category" defaultValue="UTILITY" disabled={pending} className={INPUT}>
              <option value="UTILITY">Utilidad (avisos de un pedido, citas…)</option>
              <option value="MARKETING">Marketing (promociones)</option>
            </select>
          </label>
        </Campo>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Campo error={errores.get('headerText')}>
          <label className={LABEL}>
            Cabecera <span className="font-normal text-zinc-400">(opcional)</span>
            <input name="headerText" value={header} onChange={(e) => setHeader(e.target.value)} maxLength={MAX_HEADER_TEXT_LENGTH} disabled={pending} className={INPUT} />
          </label>
        </Campo>
        {cabeceraConVariable && (
          <Campo error={errores.get('headerExample')}>
            <label className={LABEL}>
              Ejemplo de {'{{1}}'} en la cabecera
              <input name="headerExample" disabled={pending} className={INPUT} />
            </label>
          </Campo>
        )}
      </div>

      <Campo error={errores.get('body')}>
        <label className={LABEL}>
          Cuerpo
          <textarea
            name="body"
            required
            rows={4}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={MAX_BODY_TEXT_LENGTH}
            placeholder="Hola {{1}}, tu pedido {{2}} está listo para recoger."
            disabled={pending}
            className={`${INPUT} resize-y`}
          />
        </label>
        {!vars.ok && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{draftErrorText(vars.code)}</p>}
      </Campo>

      {numVars > 0 && (
        <fieldset className="grid gap-3 sm:grid-cols-2">
          <legend className="mb-1 text-xs text-zinc-500">WhatsApp pide un ejemplo realista por variable.</legend>
          {Array.from({ length: numVars }, (_, i) => (
            <Campo key={i} error={errores.get(`bodyExample:${i + 1}`)}>
              <label className={LABEL}>
                Ejemplo de {`{{${i + 1}}}`}
                <input name={`bodyExample:${i + 1}`} disabled={pending} className={INPUT} />
              </label>
            </Campo>
          ))}
        </fieldset>
      )}
      {errores.get('bodyExamples') && <p className="text-xs text-red-600 dark:text-red-400">{draftErrorText(errores.get('bodyExamples') as string)}</p>}

      <Campo error={errores.get('footer')}>
        <label className={LABEL}>
          Pie <span className="font-normal text-zinc-400">(opcional, sin variables)</span>
          <input name="footer" maxLength={MAX_FOOTER_TEXT_LENGTH} disabled={pending} className={INPUT} />
        </label>
      </Campo>

      <fieldset>
        <legend className={LABEL}>
          Botones de respuesta rápida <span className="font-normal text-zinc-400">(opcional, hasta 3)</span>
        </legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Campo key={i} error={errores.get(`quickReply:${i}`)}>
              <input name={`quickReply:${i}`} maxLength={MAX_BUTTON_TEXT_LENGTH} placeholder={`Botón ${i}`} disabled={pending} className={INPUT} />
            </Campo>
          ))}
        </div>
        {(errores.get('quickReplies') && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{draftErrorText(errores.get('quickReplies') as string)}</p>) || null}
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-3">
        <legend className={`${LABEL} mb-1`}>
          Botón con enlace <span className="font-normal text-zinc-400">(opcional)</span>
        </legend>
        <Campo error={errores.get('urlText')}>
          <input name="urlText" maxLength={MAX_BUTTON_TEXT_LENGTH} placeholder="Ver pedido" disabled={pending} className={INPUT} />
        </Campo>
        <Campo error={errores.get('urlValue')}>
          <input name="urlValue" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://ejemplo.com/pedido/{{1}}" disabled={pending} className={`${INPUT} font-mono`} />
        </Campo>
        {urlDinamica && (
          <Campo error={errores.get('urlExample')}>
            <input name="urlExample" placeholder="Ejemplo del final: A123" disabled={pending} className={`${INPUT} font-mono`} />
          </Campo>
        )}
      </fieldset>

      <div className="flex items-center justify-between gap-3">
        <p role="status" className="text-sm">
          {r?.ok && <span className="text-green-700 dark:text-green-300">Enviada a revisión. Estado: {r.status === 'APPROVED' ? 'aprobada' : 'en revisión'}.</span>}
          {r && !r.ok && r.reason === 'invalid_draft' && <span className="text-red-600 dark:text-red-400">Revisa los campos marcados.</span>}
          {r && !r.ok && r.reason !== 'invalid_draft' && (
            <span className={r.reason === 'outcome_unknown' ? 'text-amber-700 dark:text-amber-300' : 'text-red-600 dark:text-red-400'}>
              {accountErrorText(r.reason, 'message' in r ? r.message : null)}
            </span>
          )}
        </p>
        <button
          type="submit"
          disabled={pending}
          className="shrink-0 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
          {pending ? 'Enviando a revisión…' : 'Crear plantilla'}
        </button>
      </div>
    </form>
  );
}
