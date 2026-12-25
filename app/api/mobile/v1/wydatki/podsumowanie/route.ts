import { authenticateMobileRequest } from '@/lib/api/mobile/auth';
import { mobileFailure } from '@/lib/api/mobile/responses';
import { expenseMonthForMobile } from '@/lib/api/mobile/wydatki-podsumowanie';

export const dynamic = 'force-dynamic';

/** `GET /api/mobile/v1/wydatki/podsumowanie` (Z-143): wydatki i VAT do odliczenia miesiąca. Logika: `lib/api/mobile/wydatki-podsumowanie.ts`. */
export async function GET(request: Request) {
  const auth = await authenticateMobileRequest(request, { org: 'required' });
  if (!auth.ok) return auth.response;
  const { caller } = auth;
  try {
    return await expenseMonthForMobile(caller);
  } catch (error) {
    return mobileFailure(error, caller.requestId, caller.headers);
  }
}
