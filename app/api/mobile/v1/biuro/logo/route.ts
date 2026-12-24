import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { officeLogoForMobile } from '@/lib/api/mobile/biuro';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `GET /api/mobile/v1/biuro/logo` (Z-053): obrazek logo biura. Logika: `lib/api/mobile/biuro.ts`. */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await officeLogoForMobile(caller, request);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
