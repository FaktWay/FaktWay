import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { pulpitForMobile } from '@/lib/api/mobile/pulpit';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `GET /api/mobile/v1/pulpit` (Z-044): bieżący miesiąc firmy na Pulpit aplikacji. Logika: `lib/api/mobile/pulpit.ts`. */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await pulpitForMobile(caller);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
