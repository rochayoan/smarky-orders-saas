import { notFound, redirect } from 'next/navigation';
import { getConsoleAccess, getConsoleConfig } from '@/lib/channel-console/server';
import { ConsoleLoginForm } from '@/components/channel-console/ConsoleLoginForm';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Ingresar — Smarky Conversaciones',
  robots: { index: false, follow: false },
};

export default async function ConsoleLoginPage() {
  // Sin canal Meta encendido la consola no existe.
  if (!getConsoleConfig().enabled) notFound();
  if ((await getConsoleAccess()).ok) redirect('/conversaciones');
  return (
    <main className="mx-auto flex min-h-full max-w-lg flex-1 items-center justify-center px-6 py-16">
      <ConsoleLoginForm />
    </main>
  );
}
