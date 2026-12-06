import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ConsoleRepositoryError } from '@/lib/channel-console/repository';
import {
  consoleNowMs,
  getComposerTemplates,
  getConsoleAccess,
  getConsoleConfig,
  getConsoleThread,
  listConsoleConversations,
} from '@/lib/channel-console/server';
import { AutoRefresh } from '@/components/channel-console/AutoRefresh';
import { ConversationList } from '@/components/channel-console/ConversationList';
import { ConversationThread } from '@/components/channel-console/ConversationThread';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function cargar(tenantId: string, conversationId: string | null) {
  try {
    const [conversations, thread] = await Promise.all([
      listConsoleConversations(tenantId),
      conversationId ? getConsoleThread(tenantId, conversationId) : Promise.resolve(null),
    ]);
    // Plantillas aprobadas de la WABA de ESTA conversación (caché de 60 s).
    const templates = thread
      ? await getComposerTemplates(tenantId, thread.conversation.connectionId).catch(() => ({ ok: false as const, reason: 'unavailable' }))
      : ({ ok: false as const, reason: 'no_connection' });
    return { ok: true as const, conversations, thread, templates };
  } catch (error) {
    if (error instanceof ConsoleRepositoryError) return { ok: false as const };
    throw error;
  }
}

export default async function ConversationsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (!getConsoleConfig().enabled) notFound();
  // Verificación propia: el tenant sale de la sesión, nunca de la URL.
  const access = await getConsoleAccess();
  if (!access.ok) redirect('/conversaciones/login');

  const { c } = await searchParams;
  const pedido = typeof c === 'string' && UUID.test(c) ? c : null;
  const datos = await cargar(access.tenantId, pedido);
  const nowMs = consoleNowMs();

  if (!datos.ok) {
    return (
      <div className="rounded-xl border border-red-600/20 bg-red-50 px-4 py-6 text-sm text-red-800 dark:bg-red-950/30 dark:text-red-300">
        No se pudieron cargar las conversaciones. Vuelve a intentarlo en un momento.
      </div>
    );
  }

  return (
    <>
      <AutoRefresh />
      <div className="mb-5 flex items-baseline justify-between">
        <h1 className="text-xl font-semibold tracking-tight">Conversaciones</h1>
        <span className="text-xs text-zinc-400">WhatsApp · se actualiza solo</span>
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        <div className={pedido ? 'hidden lg:block' : ''}>
          <ConversationList conversations={datos.conversations} selectedId={pedido} nowMs={nowMs} />
        </div>
        <div className={pedido ? '' : 'hidden lg:block'}>
          {datos.thread ? (
            <ConversationThread
              key={datos.thread.conversation.id}
              thread={datos.thread}
              nowMs={nowMs}
              templates={datos.templates}
            />
          ) : (
            <div className="grid min-h-[50vh] place-items-center rounded-xl border border-dashed border-black/10 px-4 text-center text-sm text-zinc-500 dark:border-white/15">
              {pedido ? 'Esta conversación no existe.' : 'Elige una conversación para ver el historial.'}
            </div>
          )}
          {pedido && (
            <Link href="/conversaciones" className="mt-3 inline-block text-sm text-zinc-500 hover:underline lg:hidden">
              ← Todas las conversaciones
            </Link>
          )}
        </div>
      </div>
    </>
  );
}
