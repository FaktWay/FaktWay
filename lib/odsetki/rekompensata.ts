/**
 * Rekompensata za koszty odzyskiwania należności (krok 2.9, nota odsetkowa;
 * D37 b): 40, 70 albo 100 euro (art. 10 ust. 1 ustawy o przeciwdziałaniu
 * nadmiernym opóźnieniom), przeliczone na złote po średnim kursie euro NBP
 * z ostatniego dnia roboczego miesiąca przed miesiącem, w którym świadczenie
 * stało się wymagalne. Wymagalne jest od dnia po terminie płatności, więc
 * termin 30.06 daje miesiąc wymagalności lipiec i kurs z 30.06.
 *
 * Kurs bierzemy tylko z tabeli opublikowanej w tamtym miesiącu; dziura
 * większa niż `MAX_PUBLICATION_GAP_DAYS` albo brak tabeli to odmowa (bez
 * kursu domyślnego).
 */
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';
import { MAX_PUBLICATION_GAP_DAYS, type NbpRate } from '@/lib/flo/nbp';
import { recoveryCompensationEur } from '@/lib/reminders/pdf-demand-letter';
import { przeliczNaPln } from '@/lib/ksiegowosc/ewidencja';

const NBP_API = 'https://api.nbp.pl/api/exchangerates/rates/a/eur';
const TIMEOUT_MS = 10_000;
const DOBA = 86_400_000;
const DATA = /^\d{4}-\d{2}-\d{2}$/;

const numer = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DOBA);
const dataZNumeru = (n: number) => addDaysToIsoDate('1970-01-01', n) ?? '';

/** Miesiąc przed miesiącem wymagalności: pierwszy i ostatni dzień. */
export function miesiacPrzedWymagalnoscia(terminZaplaty: string): { od: string; do: string } {
  const wymagalne = new Date((numer(terminZaplaty) + 1) * DOBA);
  const rok = wymagalne.getUTCFullYear();
  const miesiac = wymagalne.getUTCMonth(); // 0-11: miesiąc wymagalności
  const pierwszy = Date.UTC(rok, miesiac - 1, 1);
  const ostatni = Date.UTC(rok, miesiac, 0);
  return { od: dataZNumeru(pierwszy / DOBA), do: dataZNumeru(ostatni / DOBA) };
}

export type KursRekompensaty =
  | { found: true; rate: NbpRate }
  | { found: false; reason: 'no_table_before' | 'stale_buffer' | 'bad_date' };

export function wybierzKursRekompensaty(tabele: readonly NbpRate[], terminZaplaty: string): KursRekompensaty {
  if (!DATA.test(terminZaplaty) || Number.isNaN(numer(terminZaplaty))) return { found: false, reason: 'bad_date' };
  const miesiac = miesiacPrzedWymagalnoscia(terminZaplaty);
  const wMiesiacu = tabele
    .filter((t) => t.currency.trim().toUpperCase() === 'EUR' && t.mid > 0 && t.effectiveDate >= miesiac.od && t.effectiveDate <= miesiac.do)
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  const ostatnia = wMiesiacu[wMiesiacu.length - 1];
  if (!ostatnia) return { found: false, reason: 'no_table_before' };
  if (numer(miesiac.do) - numer(ostatnia.effectiveDate) > MAX_PUBLICATION_GAP_DAYS) return { found: false, reason: 'stale_buffer' };
  return { found: true, rate: ostatnia };
}

export type WynikRekompensaty =
  | { ok: true; eur: 40 | 70 | 100; kurs: number; numerTabeli: string; dataTabeli: string; pln: number }
  | { ok: false; powod: 'zle_dane' | 'brak_kursu' };

export function obliczRekompensate(wejscie: {
  /** Wartość świadczenia pieniężnego: kwota brutto faktury. */
  kwotaSwiadczenia: number;
  terminZaplaty: string;
  tabeleEur: readonly NbpRate[];
}): WynikRekompensaty {
  if (!Number.isFinite(wejscie.kwotaSwiadczenia) || wejscie.kwotaSwiadczenia <= 0) return { ok: false, powod: 'zle_dane' };
  const kurs = wybierzKursRekompensaty(wejscie.tabeleEur, wejscie.terminZaplaty);
  if (!kurs.found) return { ok: false, powod: kurs.reason === 'bad_date' ? 'zle_dane' : 'brak_kursu' };
  const eur = recoveryCompensationEur(wejscie.kwotaSwiadczenia);
  return {
    ok: true,
    eur,
    kurs: kurs.rate.mid,
    numerTabeli: kurs.rate.tableNo,
    dataTabeli: kurs.rate.effectiveDate,
    // Euro w groszach (całkowite) razy kurs, połówka grosza od zera, BigInt (NZ-KURS-03).
    pln: przeliczNaPln(eur * 100, kurs.rate.mid) / 100,
  };
}

interface OdpowiedzNbp {
  rates?: Array<{ no?: string; effectiveDate?: string; mid?: number }>;
}

/**
 * Tabele euro z miesiąca przed miesiącem wymagalności. 404 (brak tabel) daje
 * pustą listę, każdy inny błąd rzuca, żeby wywołujący ponowił zamiast zapisać
 * notę bez kursu.
 */
export async function pobierzTabeleEurDlaRekompensaty(terminZaplaty: string): Promise<NbpRate[]> {
  if (!DATA.test(terminZaplaty) || Number.isNaN(numer(terminZaplaty))) return [];
  const m = miesiacPrzedWymagalnoscia(terminZaplaty);
  const odpowiedz = await fetch(`${NBP_API}/${m.od}/${m.do}/?format=json`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (odpowiedz.status === 404) return [];
  if (!odpowiedz.ok) throw new Error(`NBP: HTTP ${odpowiedz.status}`);
  const body = (await odpowiedz.json()) as OdpowiedzNbp;
  return (body.rates ?? [])
    .filter((r) => typeof r.mid === 'number' && r.mid > 0 && typeof r.effectiveDate === 'string' && typeof r.no === 'string')
    .map((r) => ({ currency: 'EUR', mid: r.mid!, tableNo: r.no!, effectiveDate: r.effectiveDate! }));
}
