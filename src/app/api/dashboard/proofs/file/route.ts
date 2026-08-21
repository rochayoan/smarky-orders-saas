import { handleProofFileRequest, type ProofFileDeps } from '@/lib/dashboard/proofs-handler';
import {
  createSupabaseProofsDataSource,
  openProofStream,
} from '@/lib/dashboard/proofs-data-source';
import { isRequestAuthorized } from '@/lib/dashboard/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function deps(): ProofFileDeps {
  const source = createSupabaseProofsDataSource();
  return {
    isAuthorized: isRequestAuthorized,
    findProof: (proofId) => source.findProofForFile(proofId),
    openStream: openProofStream,
    now: () => Date.now(),
  };
}

export async function GET(request: Request): Promise<Response> {
  return handleProofFileRequest(request, deps());
}
