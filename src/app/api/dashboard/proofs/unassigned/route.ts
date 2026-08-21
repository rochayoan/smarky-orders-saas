import {
  handleUnassignedProofsRequest,
  type UnassignedProofsDeps,
} from '@/lib/dashboard/proofs-handler';
import { createSupabaseProofsDataSource } from '@/lib/dashboard/proofs-data-source';
import { isRequestAuthorized } from '@/lib/dashboard/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function deps(): UnassignedProofsDeps {
  const source = createSupabaseProofsDataSource();
  return {
    isAuthorized: isRequestAuthorized,
    listUnassigned: (now) => source.listUnassigned(now),
    now: () => Date.now(),
  };
}

export async function GET(request: Request): Promise<Response> {
  return handleUnassignedProofsRequest(request, deps());
}
