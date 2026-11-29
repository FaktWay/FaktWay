import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { mobileFailure } from '@/lib/api/mobile/responses';
import { acceptanceStatesForMobile } from '@/lib/api/mobile/wydatki-akceptacja';

export const dynamic = 'force-dynamic';

/**
 * `GET /api/mobile/v1/wydatki/akceptacja?ids=a,b` (6.2, część 5b): stany akceptacji
 * kosztów z listy telefonu (do 100 naraz). Logika: `lib/api/mobile/wydatki-akceptacja.ts`.
 */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await acceptanceStatesForMobile(caller, request);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
