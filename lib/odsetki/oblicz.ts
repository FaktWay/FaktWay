/**
 * Odsetki za opóźnienie dla noty odsetkowej (krok 2.9, D37): cienka warstwa
 * nad rejestrem stawek z `lib/flo/interest.ts` (PR1: stawki ze źródłem,
 * luki fail-closed). Tu tylko rodzaj odsetek wynikający z tego, kim jest
 * dłużnik, i odmowa zamiast kwoty, gdy rejestr nie pokrywa całego okresu.
 *
 * Konwencja z SPEC-odsetki pkt 4 (nie przepis): dzień terminu płatności nie
 * jest dniem opóźnienia, `od` to pierwszy dzień opóźnienia (włącznie), `do`
 * to dzień naliczenia (wyłącznie, np. dzień zapłaty), rok ma 365 dni.
 */
import { calculateInterest, type InterestGap, type InterestKind, type InterestPeriod } from '@/lib/flo/interest';

export interface OkresOdsetek {
  od: string;
  do: string;
  dni: number;
  stawka: number;
  kwota: number;
}

export type WynikOdsetek =
  | { ok: true; suma: number; okresy: OkresOdsetek[] }
  | { ok: false; powod: 'zle_dane' | 'brak_opoznienia' | 'okres_poza_rejestrem'; luki: InterestGap[] };

const DATA = /^\d{4}-\d{2}-\d{2}$/;
const numer = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

export function obliczOdsetki(wejscie: { kwota: number; od: string; do: string; rodzaj: InterestKind }): WynikOdsetek {
  if (!Number.isFinite(wejscie.kwota) || wejscie.kwota <= 0 || !DATA.test(wejscie.od) || !DATA.test(wejscie.do)) {
    return { ok: false, powod: 'zle_dane', luki: [] };
  }
  if (Number.isNaN(numer(wejscie.od)) || Number.isNaN(numer(wejscie.do))) return { ok: false, powod: 'zle_dane', luki: [] };
  if (numer(wejscie.do) <= numer(wejscie.od)) return { ok: false, powod: 'brak_opoznienia', luki: [] };

  const wynik = calculateInterest({ principal: wejscie.kwota, from: wejscie.od, to: wejscie.do, kind: wejscie.rodzaj });
  if (!wynik.complete) return { ok: false, powod: 'okres_poza_rejestrem', luki: wynik.uncovered };
  const okresy = wynik.periods.map((p: InterestPeriod) => ({ od: p.from, do: p.to, dni: p.days, stawka: p.rate, kwota: p.amount }));
  return { ok: true, suma: wynik.total, okresy };
}
