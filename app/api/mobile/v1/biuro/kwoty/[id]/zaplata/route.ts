import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { officeAmountPaymentFromMobile } from '@/lib/api/mobile/kwoty-biura';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `POST /api/mobile/v1/biuro/kwoty/{id}/zaplata` (Z-046): „zapłacone” przy kwocie od biura albo cofnięcie (właściciel, administrator). */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    const { id } = await params;
    return await officeAmountPaymentFromMobile(caller, id, request);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
