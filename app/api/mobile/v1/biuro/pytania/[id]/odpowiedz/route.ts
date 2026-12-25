import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { answerQuestionFromMobile } from '@/lib/api/mobile/pytania-odpowiedz';
import { mobileFailure } from '@/lib/api/mobile/responses';

export const dynamic = 'force-dynamic';

/** `POST /api/mobile/v1/biuro/pytania/{id}/odpowiedz` (Z-052): odpowiedź klienta. Logika i ponowienie: `lib/api/mobile/pytania-odpowiedz.ts`. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await answerQuestionFromMobile(caller, (await params).id, request);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
