import {
  handleExceptionProofsRequest,
  type ExceptionProofsDeps,
} from '@/lib/dashboard/proofs-handler';
import { createSupabaseProofsDataSource } from '@/lib/dashboard/proofs-data-source';
import { isRequestAuthorized } from '@/lib/dashboard/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function deps(): ExceptionProofsDeps {
  const source = createSupabaseProofsDataSource();
  return {
    isAuthorized: isRequestAuthorized,
    listExceptions: (now) => source.listExceptions(now),
    now: () => Date.now(),
  };
}

/**
 * Bandeja de EXCEPCIONES de routing (5D.9J).
 *
 * Gemela de `/proofs/unassigned` y con el mismo cableado: la ruta solo inyecta
 * dependencias, la decisión HTTP vive en `proofs-handler.ts` y la consulta en
 * `proofs-data-source.ts`.
 */
export async function GET(request: Request): Promise<Response> {
  return handleExceptionProofsRequest(request, deps());
}
