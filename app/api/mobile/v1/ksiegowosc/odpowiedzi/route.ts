import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { answerFromMobile } from '@/lib/api/mobile/ksiegowosc-zapisy';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `POST /api/mobile/v1/ksiegowosc/odpowiedzi` (Z-074): odpowiedź na pytanie programu przy księdze albo VAT. Logika: `lib/api/mobile/ksiegowosc-zapisy.ts`. */
export async function POST(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await answerFromMobile(caller, request);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
