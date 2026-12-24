import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { officeAmountsForMobile } from '@/lib/api/mobile/kwoty-biura';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `GET /api/mobile/v1/biuro/kwoty` (Z-046): kwoty wysłane przez biuro na ekran „Do zapłaty”. Logika: `lib/api/mobile/kwoty-biura.ts`. */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await officeAmountsForMobile(caller, request);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
