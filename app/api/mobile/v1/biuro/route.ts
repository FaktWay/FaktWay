import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { officeForMobile } from '@/lib/api/mobile/biuro';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `GET /api/mobile/v1/biuro` (Z-053): nazwa i skrót logo biura, które prowadzi firmę. Logika: `lib/api/mobile/biuro.ts`. */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await officeForMobile(caller);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
