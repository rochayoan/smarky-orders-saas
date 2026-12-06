import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { consoleNowMs, getConsoleAccess, getConsoleConfig, listConsoleTemplates } from '@/lib/channel-console/server';
import { accountErrorText, unsupportedText } from '@/lib/channel-console/template-messages';
import { formatMessageTime } from '@/lib/channel-console/view';
import { TemplateCreateForm } from '@/components/channel-console/TemplateCreateForm';
import { TemplateStatusBadge } from '@/components/channel-console/TemplateStatusBadge';
import { TemplateStatusCheck } from '@/components/channel-console/TemplateStatusCheck';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Plantillas — Smarky',
  robots: { index: false, follow: false },
};

const CATEGORIA: Record<string, string> = { MARKETING: 'Marketing', UTILITY: 'Utilidad', AUTHENTICATION: 'Autenticación' };

export default async function TemplatesPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (!getConsoleConfig().enabled) notFound();
  // Verificación propia: tenant y rol salen de la sesión, nunca de la URL.
  const access = await getConsoleAccess();
  if (!access.ok) redirect('/conversaciones/login');

  const { fresh } = await searchParams;
  const r = await listConsoleTemplates(access.tenantId, fresh === '1');
  const nowMs = consoleNowMs();
  const esOwner = access.role === 'owner';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Plantillas</h1>
          <p className="text-xs text-zinc-500">
            Mensajes aprobados por WhatsApp: los únicos que se pueden enviar con la ventana de 24 h cerrada.
          </p>
        </div>
        <Link
          href="/conversaciones/plantillas?fresh=1"
          prefetch={false}
          className="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-black/[0.04] dark:border-white/15 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
        >
          Actualizar desde WhatsApp
        </Link>
      </div>

      {!r.ok ? (
        <div className="rounded-xl border border-red-600/20 bg-red-50 px-4 py-6 text-sm text-red-800 dark:bg-red-950/30 dark:text-red-300">
          {accountErrorText(r.reason, 'message' in r ? r.message : null)}
        </div>
      ) : (
        <section aria-label="Plantillas existentes" className="space-y-2">
          <p className="text-[11px] text-zinc-400">
            Leído de WhatsApp a las {formatMessageTime(new Date(r.fetchedAtMs).toISOString(), nowMs)}
            {r.truncated ? ' · la lista está cortada: hay más plantillas de las que se muestran' : ''}
          </p>
          {r.templates.length === 0 ? (
            <div className="rounded-xl border border-dashed border-black/10 px-4 py-10 text-center text-sm text-zinc-500 dark:border-white/15">
              Todavía no hay plantillas en esta cuenta de WhatsApp.
            </div>
          ) : (
            <ul className="divide-y divide-black/[0.06] overflow-hidden rounded-xl border border-black/[0.07] bg-white dark:divide-white/10 dark:border-white/10 dark:bg-zinc-900">
              {r.templates.map((t) => (
                <li key={t.id} className="space-y-2 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold">{t.name}</span>
                    <span className="text-xs text-zinc-400">{t.language}</span>
                    <span className="text-xs text-zinc-400">· {CATEGORIA[t.category] ?? t.category}</span>
                    <TemplateStatusBadge status={t.status} />
                    {t.qualityScore && <span className="text-[11px] text-zinc-400">Calidad: {t.qualityScore}</span>}
                  </div>
                  {t.body && <p className="whitespace-pre-wrap break-words text-sm text-zinc-600 dark:text-zinc-300">{t.body}</p>}
                  {t.rejectedReason && (
                    <p className="text-xs text-red-600 dark:text-red-400">Motivo del rechazo: {t.rejectedReason}</p>
                  )}
                  {!t.sendable && <p className="text-xs text-amber-700 dark:text-amber-300">{unsupportedText(t.unsupportedReason)}</p>}
                  <TemplateStatusCheck name={t.name} language={t.language} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {esOwner ? (
        r.ok || r.reason === 'provider_rejected' || r.reason === 'unavailable' ? <TemplateCreateForm /> : null
      ) : (
        <p className="text-xs text-zinc-500">Solo el propietario del negocio puede crear plantillas.</p>
      )}
    </div>
  );
}
