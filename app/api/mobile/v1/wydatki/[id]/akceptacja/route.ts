import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { mobileFailure } from '@/lib/api/mobile/responses';
import { acceptanceForMobile } from '@/lib/api/mobile/wydatki-akceptacja';

export const dynamic = 'force-dynamic';

/**
 * `GET /api/mobile/v1/wydatki/{id}/akceptacja` (6.2, część 5b): stan akceptacji jednego
 * kosztu z powodem „Do poprawy” dla firmy. 404: kosztu nie ma w tej firmie; 503: do ponowienia.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    const { id } = await params;
    return await acceptanceForMobile(caller, id);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
