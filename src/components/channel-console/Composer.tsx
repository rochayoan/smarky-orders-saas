'use client';

import { useActionState, useState } from 'react';
import { consoleSendAction, type ConsoleSendState } from '@/app/conversaciones/actions';
import type { ConsoleSendResult } from '@/lib/channel-console/service';
import type { ComposerTemplate, ComposerTemplatesResult } from '@/lib/channel-console/templates';
import { accountErrorText, valueErrorText } from '@/lib/channel-console/template-messages';
import type { DeliveryState } from '@/lib/channel-console/view';
import { paramValueError } from '@/lib/channel/templates';

const inicial: ConsoleSendState = { result: null, submittedRequestId: null };

function nuevaClave(): string {
  return crypto.randomUUID();
}

/** Mensaje para la persona. Ninguno sugiere «reintentar» si pudo haber salido. */
function explicar(r: Extract<ConsoleSendResult, { ok: false }>): { tone: 'warn' | 'error'; text: string } {
  switch (r.reason) {
    case 'delivery_unknown':
      return {
        tone: 'warn',
        text: 'WhatsApp no confirmó el envío. Puede haber llegado: compruébalo antes de enviar otro mensaje.',
      };
    case 'record_failed':
      return { tone: 'warn', text: 'El mensaje salió pero no se pudo registrar. No lo reenvíes; avisa a soporte.' };
    case 'in_progress':
      return { tone: 'warn', text: 'Este mismo envío ya está en curso o sin confirmar. No se volvió a enviar.' };
    case 'needs_acknowledgment':
      return { tone: 'warn', text: 'El mensaje anterior no tiene confirmación. Marca la casilla para enviar otro igualmente.' };
    case 'window_closed':
      return { tone: 'error', text: 'La ventana de 24 h está cerrada: solo se pueden enviar plantillas.' };
    case 'previously_failed':
      return { tone: 'error', text: 'Este envío ya falló antes. Cambia el mensaje para intentarlo de nuevo.' };
    case 'provider_rejected':
      return { tone: 'error', text: `WhatsApp rechazó el mensaje${r.detail ? ` (código ${r.detail})` : ''}.` };
    case 'invalid_variables':
      return { tone: 'error', text: 'Revisa las variables marcadas.' };
    case 'template_not_found':
      return { tone: 'error', text: 'La plantilla ya no existe en WhatsApp. No se envió nada.' };
    case 'template_not_approved':
      return { tone: 'error', text: 'La plantilla ya no está aprobada. No se envió nada.' };
    case 'template_unsupported':
      return { tone: 'error', text: 'Esta plantilla no se puede enviar desde la consola.' };
    case 'templates_unavailable':
      return { tone: 'error', text: 'No se pudo comprobar la plantilla con WhatsApp. No se envió nada.' };
    case 'invalid_request':
      return { tone: 'error', text: 'Revisa el mensaje: falta contenido o el formato no es válido.' };
    case 'not_found':
      return { tone: 'error', text: 'La conversación no existe.' };
    case 'connection_unavailable':
    case 'credential_unavailable':
      return { tone: 'error', text: 'El canal de WhatsApp no está disponible. No se envió nada.' };
    default:
      return { tone: 'error', text: 'No se pudo enviar ahora. No se envió nada; inténtalo en un momento.' };
  }
}

const MARCADOR = /\{\{([^{}]*)\}\}/g;

function vistaPrevia(t: ComposerTemplate, valores: Record<string, string>): string {
  const sustituir = (texto: string, componente: 'header' | 'body') =>
    texto.replace(MARCADOR, (todo, n: string) => valores[`${componente}:${n.trim()}`]?.trim() || todo);
  return [t.header ? sustituir(t.header, 'header') : null, sustituir(t.body, 'body'), t.footer]
    .filter((x): x is string => !!x)
    .join('\n\n');
}

const claveDe = (t: ComposerTemplate) => `${t.name}|${t.language}`;

const INPUT =
  'w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm shadow-sm focus:border-zinc-400 focus:outline-none disabled:opacity-50 dark:border-white/15 dark:bg-zinc-950';

export function Composer({
  conversationId,
  windowOpen,
  pendingState,
  templates,
}: {
  conversationId: string;
  windowOpen: boolean;
  /** Estado del último saliente si no tiene desenlace (`sending`/`unknown`). */
  pendingState: DeliveryState | null;
  /** Plantillas APROBADAS de la WABA de esta conversación. */
  templates: ComposerTemplatesResult;
}) {
  const [kind, setKind] = useState<'text' | 'template'>(windowOpen ? 'text' : 'template');
  const [body, setBody] = useState('');
  const [elegida, setElegida] = useState('');
  const [valores, setValores] = useState<Record<string, string>>({});
  // La clave de petición vive mientras el borrador no cambie: pulsar «Enviar»
  // dos veces con lo mismo NUNCA produce dos mensajes.
  const [requestId, setRequestId] = useState(nuevaClave);
  const [ack, setAck] = useState(false);

  const [state, formAction, pending] = useActionState(async (prev: ConsoleSendState, formData: FormData) => {
    const next = await consoleSendAction(prev, formData);
    if (next.result?.ok) {
      // Éxito: borrador limpio y clave nueva para el siguiente mensaje. Solo
      // aquí: tras cualquier fallo la clave se conserva, así que reintentar
      // el mismo borrador nunca envía dos veces.
      setBody('');
      setValores({});
      setAck(false);
      setRequestId(nuevaClave());
    }
    return next;
  }, inicial);

  const resultado = state.result;
  const enviadoConEstaClave = state.submittedRequestId === requestId;

  // Cambiar el contenido después de un intento = mensaje NUEVO = clave nueva.
  const editar = (fn: () => void) => {
    fn();
    if (enviadoConEstaClave) setRequestId(nuevaClave());
  };

  const lista = templates.ok ? templates.templates : [];
  const plantilla = lista.find((t) => claveDe(t) === elegida) ?? null;
  const modo = windowOpen ? kind : 'template';
  const pideConfirmacion =
    pendingState !== null || (resultado !== null && !resultado.ok && resultado.reason === 'needs_acknowledgment');
  const aviso = resultado && !resultado.ok && enviadoConEstaClave ? explicar(resultado) : null;

  const erroresServidor = new Map(
    resultado && !resultado.ok && enviadoConEstaClave ? (resultado.errors ?? []).map((e) => [e.key, e.code]) : [],
  );
  const errorLocal = (key: string, kindSlot: 'text' | 'url_suffix', max: number) => {
    const v = valores[key];
    return v === undefined || v === '' ? null : paramValueError(v, kindSlot, max);
  };
  const plantillaIncompleta =
    !plantilla || plantilla.slots.some((s) => paramValueError(valores[s.key] ?? '', s.kind, s.maxLength) !== null);
  const vacio = modo === 'text' ? body.trim() === '' : plantillaIncompleta;

  return (
    <form action={formAction} className="border-t border-black/[0.06] px-4 py-3 dark:border-white/10">
      <input type="hidden" name="conversationId" value={conversationId} />
      <input type="hidden" name="clientRequestId" value={requestId} />
      <input type="hidden" name="kind" value={modo} />

      <div className="mb-2 flex items-center gap-1" role="tablist" aria-label="Tipo de mensaje">
        {(['text', 'template'] as const).map((k) => {
          const deshabilitado = k === 'text' && !windowOpen;
          return (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={modo === k}
              disabled={deshabilitado || pending}
              onClick={() => editar(() => setKind(k))}
              title={deshabilitado ? 'Ventana de 24 h cerrada: solo plantillas' : undefined}
              className={`rounded-lg px-3 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                modo === k
                  ? 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-900'
                  : 'text-zinc-600 hover:bg-black/[0.04] dark:text-zinc-300 dark:hover:bg-white/[0.06]'
              }`}
            >
              {k === 'text' ? 'Texto' : 'Plantilla'}
            </button>
          );
        })}
      </div>

      {modo === 'text' ? (
        <textarea
          name="body"
          value={body}
          onChange={(e) => editar(() => setBody(e.target.value))}
          rows={2}
          maxLength={4096}
          placeholder="Escribe una respuesta…"
          disabled={pending}
          className={`${INPUT} resize-y`}
        />
      ) : !templates.ok ? (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/30 dark:text-red-300">
          {accountErrorText(templates.reason)}
        </p>
      ) : lista.length === 0 ? (
        <p className="rounded-lg bg-zinc-100 px-3 py-2 text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
          No hay plantillas aprobadas que se puedan enviar desde aquí. Créalas en «Plantillas».
        </p>
      ) : (
        <div className="space-y-2">
          <input type="hidden" name="templateName" value={plantilla?.name ?? ''} />
          <input type="hidden" name="templateLanguage" value={plantilla?.language ?? ''} />
          <select
            aria-label="Plantilla aprobada"
            value={elegida}
            disabled={pending}
            onChange={(e) =>
              editar(() => {
                setElegida(e.target.value);
                setValores({});
              })
            }
            className={INPUT}
          >
            <option value="">Elige una plantilla aprobada…</option>
            {lista.map((t) => (
              <option key={claveDe(t)} value={claveDe(t)}>
                {t.name} · {t.language} · {t.category === 'MARKETING' ? 'Marketing' : t.category === 'UTILITY' ? 'Utilidad' : t.category}
              </option>
            ))}
          </select>

          {plantilla && (
            <>
              {plantilla.slots.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {plantilla.slots.map((s) => {
                    const error = erroresServidor.get(s.key) ?? errorLocal(s.key, s.kind, s.maxLength);
                    return (
                      <label key={s.key} className="block text-xs text-zinc-600 dark:text-zinc-300">
                        {s.label}
                        <input
                          name={`tv:${s.key}`}
                          value={valores[s.key] ?? ''}
                          maxLength={s.maxLength}
                          disabled={pending}
                          aria-invalid={error ? true : undefined}
                          onChange={(e) => editar(() => setValores((v) => ({ ...v, [s.key]: e.target.value })))}
                          className={`${INPUT} mt-1 ${error ? 'border-red-400 dark:border-red-500' : ''}`}
                        />
                        {error && <span className="mt-0.5 block text-red-600 dark:text-red-400">{valueErrorText(error)}</span>}
                      </label>
                    );
                  })}
                </div>
              )}
              <div className="rounded-lg bg-zinc-50 px-3 py-2 text-sm dark:bg-zinc-950/40" aria-label="Vista previa">
                <span className="mb-1 block text-[10px] font-medium uppercase tracking-wide text-zinc-400">Vista previa</span>
                <p className="whitespace-pre-wrap break-words">{vistaPrevia(plantilla, valores)}</p>
              </div>
            </>
          )}
        </div>
      )}

      {pideConfirmacion && (
        <label className="mt-2 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <input
            type="checkbox"
            name="acknowledgeUnknown"
            value="yes"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            {pendingState === 'sending'
              ? 'El mensaje anterior todavía se está enviando.'
              : 'El mensaje anterior no tiene confirmación de WhatsApp y puede haber llegado.'}{' '}
            Entiendo que, si envío otro, el cliente podría recibir los dos.
          </span>
        </label>
      )}

      <div className="mt-2 flex items-center justify-between gap-3">
        <p
          role="status"
          className={`text-xs ${aviso ? (aviso.tone === 'warn' ? 'text-amber-700 dark:text-amber-300' : 'text-red-600 dark:text-red-400') : 'text-zinc-400'}`}
        >
          {aviso ? aviso.text : modo === 'template' ? 'Solo se listan plantillas aprobadas por WhatsApp.' : ' '}
        </p>
        <button
          type="submit"
          disabled={pending || vacio || (pideConfirmacion && !ack)}
          className="shrink-0 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-white dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
          {pending ? 'Enviando…' : 'Enviar'}
        </button>
      </div>
    </form>
  );
}
