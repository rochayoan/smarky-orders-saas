'use server';

import { redirect } from 'next/navigation';
import { refresh } from 'next/cache';
import type { ConsoleSendResult } from '@/lib/channel-console/service';
import {
  consoleLogin,
  consoleLogout,
  getConsoleAccess,
  sendConsoleMessage,
} from '@/lib/channel-console/server';

/**
 * Acciones de la consola. Cada una es un punto de entrada POST público: TODAS
 * verifican la sesión por su cuenta (la comprobación del layout no las cubre)
 * y toman el tenant de la sesión, nunca del formulario.
 */

export type ConsoleLoginState = { error: string | null };

export async function consoleLoginAction(_prev: ConsoleLoginState, formData: FormData): Promise<ConsoleLoginState> {
  const r = await consoleLogin(String(formData.get('email') ?? ''), String(formData.get('password') ?? ''));
  if (!r.ok) {
    // Credenciales malas y usuario sin membresía se distinguen solo para
    // quien YA demostró la contraseña; el resto ve un mensaje genérico.
    return { error: r.reason === 'invalid_input' ? 'invalid_credentials' : r.reason };
  }
  redirect('/conversaciones');
}

export async function consoleLogoutAction(): Promise<void> {
  await consoleLogout();
  redirect('/conversaciones/login');
}

export type ConsoleSendState = { result: ConsoleSendResult | null; submittedRequestId: string | null };

export async function consoleSendAction(_prev: ConsoleSendState, formData: FormData): Promise<ConsoleSendState> {
  const access = await getConsoleAccess();
  const requestId = String(formData.get('clientRequestId') ?? '');
  if (!access.ok) {
    return { result: { ok: false, reason: 'unavailable', detail: 'unauthorized' }, submittedRequestId: requestId };
  }

  const result = await sendConsoleMessage(access.tenantId, {
    conversationId: String(formData.get('conversationId') ?? ''),
    clientRequestId: requestId,
    kind: String(formData.get('kind') ?? ''),
    body: String(formData.get('body') ?? ''),
    templateName: String(formData.get('templateName') ?? ''),
    templateLanguage: String(formData.get('templateLanguage') ?? ''),
    acknowledgeUnknown: formData.get('acknowledgeUnknown') === 'yes',
  });

  // El hilo se vuelve a leer con el mensaje nuevo y su estado.
  refresh();
  return { result, submittedRequestId: requestId };
}
