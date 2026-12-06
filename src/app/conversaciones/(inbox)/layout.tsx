import { notFound, redirect } from 'next/navigation';
import { getConsoleAccess, getConsoleConfig } from '@/lib/channel-console/server';
import { ConsoleShell } from '@/components/channel-console/ConsoleShell';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Conversaciones — Smarky',
  robots: { index: false, follow: false },
};

export default async function InboxLayout({ children }: { children: React.ReactNode }) {
  if (!getConsoleConfig().enabled) notFound();
  // El layout NO protege por sí solo: la página y cada acción vuelven a
  // verificar el acceso. Esto solo decide a dónde mandar al visitante.
  if (!(await getConsoleAccess()).ok) redirect('/conversaciones/login');
  return <ConsoleShell>{children}</ConsoleShell>;
}
