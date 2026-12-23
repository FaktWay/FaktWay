import 'server-only';

import type { NextResponse } from 'next/server';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { CzescPulpitu, PulpitOdpowiedz, PunktPulpitu, WynikMiesiacaPulpitu } from '@/lib/api/mobile/kontrakt-pulpit';
import { mobileJson } from '@/lib/api/mobile/responses';
import { costOfMonth } from '@/lib/analytics-finance/costs';
import { ANALYTICS_MONTH_OPTIONS, analyticsDataRange, monthKeysEnding, shiftMonthKey } from '@/lib/analytics-finance/months';
import { getSalesInvoices, salesOfMonth, type SaleInvoice } from '@/lib/analytics-finance/sales';
import { getCostsWithKsefPurchases, type CostEntry } from '@/lib/dashboard/costs';
import { customerErrorDetail } from '@/lib/dashboard/customer-error';
import { pulpitMonthlyFigures } from '@/lib/dashboard/sales-history';
import { kontekstDanych, type KontekstStrony } from '@/lib/demo/tryb-danych';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { roundToDecimals, toGrosze } from '@/lib/xml/invoice-calculator';

/**
 * `GET /api/mobile/v1/pulpit` (Z-044): bieżący miesiąc firmy na Pulpit aplikacji.
 * Bez własnego liczenia: przychód, koszty i wynik to te same funkcje i to samo
 * okno danych co pole `wynik` z `GET /analizy` (`lib/api/mobile/analizy.ts`),
 * a liczba faktur to kafel „Faktury w KSeF” strony (`pulpitMonthlyFigures`).
 *
 * Każda część osobno: wyjątek strażnika zabiera swoją część z polskim zdaniem.
 * W trybie `przyklad` `kontekstDanych` daje bazę przykładowej firmy, więc trasa
 * oddaje sam tryb i nie woła loaderów. Klient z tokenem telefonu (RLS), tylko odczyt.
 */

const BLAD_OGOLNY = 'Nie udało się policzyć. Spróbuj ponownie za chwilę.';

async function czesc<T>(kontekst: string, licz: () => Promise<T> | T): Promise<CzescPulpitu<T>> {
  try {
    return { ok: true, dane: await licz() };
  } catch (error) {
    const szczegol = customerErrorDetail(error);
    if (!szczegol) console.error(`[api.mobile.pulpit] ${kontekst}:`, error);
    return { ok: false, blad: szczegol ?? BLAD_OGOLNY };
  }
}

/**
 * Dokumenty okna. Mają jedną datę, `issueDate` (data wystawienia): po niej okno
 * czytają loadery i po niej `salesOfMonth` i `costOfMonth` (ich `inMonth`)
 * przypisują miesiąc, więc dni i miesiące niżej też liczą się po niej. Daty
 * sprzedaży ani daty z KSeF te typy nie mają.
 */
interface Dokumenty {
  sprzedaz: readonly SaleInvoice[];
  koszty: readonly CostEntry[];
}

/** Wynik miesiąca w groszach; sumy do grosza liczą funkcje strony, a wynik to ich różnica (jak `incomeExpenseNet`). */
function wynikMiesiaca({ sprzedaz, koszty }: Dokumenty, miesiac: string): WynikMiesiacaPulpitu {
  const przychodGr = toGrosze(salesOfMonth(sprzedaz, miesiac));
  const kosztyGr = toGrosze(costOfMonth(koszty, miesiac));
  return { przychodGr, kosztyGr, wynikGr: przychodGr - kosztyGr };
}

/**
 * Wynik na koniec każdego dnia od 1. do `dzis`. Dziś bierze cały miesiąc, także
 * dokumenty z późniejszą datą: `GET /analizy` też je liczy, a ostatni punkt ma
 * być równy wynikowi miesiąca.
 */
function wynikNarastajaco({ sprzedaz, koszty }: Dokumenty, dzis: string): PunktPulpitu[] {
  const miesiac = dzis.slice(0, 7);
  return Array.from({ length: Number(dzis.slice(8, 10)) }, (_, i) => {
    const dzien = `${miesiac}-${String(i + 1).padStart(2, '0')}`;
    const doDnia = (d: { issueDate: string }) => dzien === dzis || d.issueDate <= dzien;
    return { dzien, wynikGr: wynikMiesiaca({ sprzedaz: sprzedaz.filter(doDnia), koszty: koszty.filter(doDnia) }, miesiac).wynikGr };
  });
}

/**
 * Średnia zakończonych miesięcy okna. Miesiące sprzed pierwszego dokumentu nie
 * są zerami (firma mogła jeszcze nie działać, a okno tego nie mówi), a pusty
 * miesiąc po nim jest.
 */
function sredniWynik(dokumenty: Dokumenty, biezacy: string): number | null {
  const zDokumentem = new Set([...dokumenty.sprzedaz, ...dokumenty.koszty].map((d) => d.issueDate.slice(0, 7)));
  const zakonczone = monthKeysEnding(shiftMonthKey(biezacy, -1), ANALYTICS_MONTH_OPTIONS);
  const pierwszy = zakonczone.findIndex((miesiac) => zDokumentem.has(miesiac));
  if (pierwszy === -1) return null;
  const pelne = zakonczone.slice(pierwszy);
  const suma = pelne.reduce((razem, miesiac) => razem + wynikMiesiaca(dokumenty, miesiac).wynikGr, 0);
  return roundToDecimals(suma / pelne.length, 0) || 0;
}

export async function pulpitForMobile(caller: MobileCaller, now: Date = new Date()): Promise<NextResponse> {
  if (!caller.org) throw new Error('Trasa pulpitu bez firmy (org: required)');
  // Klient z tokenem telefonu w miejscu klienta z ciasteczek strony (RLS).
  const ctx = await kontekstDanych({ supabase: caller.db as unknown as KontekstStrony['supabase'], tenantId: caller.org.tenantId, user: { id: caller.user.id } }, now);
  const { supabase, tenantId, tryb, nowIso } = ctx;
  if (tryb === 'przyklad') {
    const przyklad: PulpitOdpowiedz = { tryb, miesiac: null, kosztyKsefOd: null, wynik: null, narastajaco: null, srednia: null, fakturyWKsef: null };
    return mobileJson(przyklad, 200, caller.headers);
  }

  const dzis = todayInWarsaw(now);
  const miesiac = dzis.slice(0, 7);
  const okno = analyticsDataRange(now);
  // Jeden odczyt dla trzech części; `czesc` odbiera błąd w każdej z nich.
  const dokumenty: Promise<Dokumenty> = Promise.all([
    getSalesInvoices(supabase, tenantId, okno),
    getCostsWithKsefPurchases(supabase, tenantId, okno),
  ]).then(([sprzedaz, koszty]) => ({ sprzedaz, koszty }));

  const [wynik, narastajaco, srednia, fakturyWKsef] = await Promise.all([
    czesc('wynik', async () => wynikMiesiaca(await dokumenty, miesiac)),
    czesc('narastajaco', async () => wynikNarastajaco(await dokumenty, dzis)),
    czesc('srednia', async () => ({ wynikGr: sredniWynik(await dokumenty, miesiac) })),
    czesc('faktury w KSeF', async () => ({ liczba: (await pulpitMonthlyFigures(supabase, tenantId, nowIso)).acceptedCount })),
  ]);
  const odpowiedz: PulpitOdpowiedz = { tryb, miesiac, kosztyKsefOd: ctx.kosztyKsefOd, wynik, narastajaco, srednia, fakturyWKsef };
  return mobileJson(odpowiedz, 200, caller.headers);
}
