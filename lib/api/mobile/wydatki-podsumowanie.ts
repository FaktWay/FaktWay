import 'server-only';

import type { NextResponse } from 'next/server';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { WydatkiPodsumowanieOdpowiedz } from '@/lib/api/mobile/kontrakt-wydatki-podsumowanie';
import { mobileJson } from '@/lib/api/mobile/responses';
import { customerErrorDetail } from '@/lib/dashboard/customer-error';
import { getExpenseMonthTotals } from '@/lib/dashboard/expense-stats';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import type { PageContext } from '@/lib/supabase/page-context';
import { toGrosze } from '@/lib/xml/invoice-calculator';

/**
 * `GET /api/mobile/v1/wydatki/podsumowanie` (Z-143): dwie liczby bieżącego miesiąca nad listą
 * Kosztów. Bez własnego liczenia: ta sama funkcja co kafle „Wydatki w tym miesiącu” i „VAT do
 * odliczenia” na stronie, więc obejmuje wszystkie koszty miesiąca (telefon ma najwyżej 200) i zasady
 * odliczania. Tak jak kafle, czyta prawdziwe koszty także przed potwierdzeniem KSeF.
 *
 * Odmowa strażnika (waluta bez kursu, ten sam dokument dwa razy) zabiera obie liczby i oddaje jego
 * zdanie. Błąd bez zdania dla klienta kończy trasę (`mobileFailure`). Klient z tokenem telefonu (RLS).
 */
export async function expenseMonthForMobile(caller: MobileCaller, now: Date = new Date()): Promise<NextResponse> {
  if (!caller.org) throw new Error('Trasa podsumowania wydatków bez firmy (org: required)');
  const miesiac = todayInWarsaw(now).slice(0, 7);
  let sumy: WydatkiPodsumowanieOdpowiedz['sumy'];
  try {
    const razem = await getExpenseMonthTotals(caller.db as unknown as PageContext['supabase'], caller.org.tenantId, miesiac);
    sumy = { ok: true, dane: { wydatkiGr: toGrosze(razem.gross), vatDoOdliczeniaGr: toGrosze(razem.vatDeductible) } };
  } catch (error) {
    const blad = customerErrorDetail(error);
    if (!blad) throw error;
    sumy = { ok: false, blad };
  }
  const odpowiedz: WydatkiPodsumowanieOdpowiedz = { miesiac, sumy };
  return mobileJson(odpowiedz, 200, caller.headers);
}
