import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { officeQuestionsForMobile } from '@/lib/api/mobile/pytania';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `GET /api/mobile/v1/biuro/pytania` (Z-007): pytania od biura, które czekają na odpowiedź klienta. Logika: `lib/api/mobile/pytania.ts`. */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await officeQuestionsForMobile(caller);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
