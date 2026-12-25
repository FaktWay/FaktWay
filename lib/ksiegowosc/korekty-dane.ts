/**
 * Dane dla reguły korekt (Z-076, `korekty.ts`): odpowiedzi klienta, wcześniejsze korekty tej samej faktury, nowa faktura
 * przy błędnym NIP i oznaczenia sprzedaży majątku. Faktury czyta `ewidencja-dane.ts`. Błąd odczytu rzuca:
 * „nie wiem, czy była wcześniejsza korekta” to nie „nie było”.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { klucz as kluczNumeruKsef } from '@/lib/biuro/kontrola-jpk';
import { monthRange } from '@/lib/expenses/month';
import { correctionStateAmounts } from '@/lib/invoices/calculator';
import { correctionLinePairs, renamedAfter } from '@/lib/ksef/fa3-correction-generator';
import { ocenKorekte, odczytajOdpowiedzKorekta, type DaneKorekty, type Kwoty, type OcenaKorekty, type OdpowiedzKorekta, type PierwotnaKorekty, type PrzyczynaKorekty } from '@/lib/ksiegowosc/korekty';
import { wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { czytajOznaczenia } from '@/lib/ksiegowosc/sprzedaz-majatku';
import { toGrosze } from '@/lib/xml/invoice-calculator';
import type { InvoiceLine } from '@/types/invoice-types';

/** Odpowiedzi firmy na pytania o korekty, po `id` korekty. */
export async function czytajOdpowiedziKorekt(client: SupabaseClient, tenantId: string): Promise<Map<string, OdpowiedzKorekta>> {
  const wiersze = await readCompletePagesByKey<{ id: string; dotyczy: string; dotyczy_id: string; odpowiedz: unknown }>('odpowiedzi o korekty', ({ afterId, limit, count, head }) => {
    let q = client
      .from('odpowiedzi_ksiegowe')
      .select('id, dotyczy, dotyczy_id, odpowiedz', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('rodzaj', 'korekta');
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(
    wiersze.flatMap((w) => {
      const o = odczytajOdpowiedzKorekta(w.dotyczy, w.odpowiedz);
      return o.ok ? [[w.dotyczy_id, o.odpowiedz] as const] : [];
    }),
  );
}

/**
 * Co korekta z FaktWay robi z pozycjami (koperta `special_data.correctionData`). Pozycja ze zmienioną nazwą i kwotą może
 * być inną pozycją (`renamedAfter`), więc liczy się jak nowa. Bez koperty i w imporcie: `nieznane`.
 */
export function pozycjeKorekty(koperta: unknown): DaneKorekty['pozycje'] {
  const k = (koperta && typeof koperta === 'object' ? koperta : {}) as { correctionType?: unknown; linesBefore?: unknown; linesAfter?: unknown };
  if (k.correctionType === 'cancellation' || k.correctionType === 'amount_change') return 'zgodne';
  if (k.correctionType !== 'before_after' || !Array.isArray(k.linesBefore) || !Array.isArray(k.linesAfter)) return 'nieznane';
  const przed = k.linesBefore as InvoiceLine[];
  const po = k.linesAfter as InvoiceLine[];
  const kwoty = correctionStateAmounts(przed, po);
  const pary = correctionLinePairs(przed, po);
  const roznice = przed.map((_, i) => {
    const para = pary.pairOf.get(i) ?? null;
    // W groszach: reszta z dodawania ułamków nie jest zmianą pozycji.
    return (para === null ? 0 : toGrosze(kwoty.after[para].netAmount)) - toGrosze(kwoty.before[i].netAmount);
  });
  const zmienioneNazwy = renamedAfter(przed, po, pary.pairOf);
  if (pary.usedAfter.size < po.length || przed.some((_, i) => roznice[i] !== 0 && zmienioneNazwy.has(pary.pairOf.get(i) ?? -1))) return 'nowa';
  return roznice.some((r) => r > 0) && roznice.some((r) => r < 0) ? 'rozne' : 'zgodne';
}

/** Korekta firmy z dowolnego roku. */
export interface KorektaFirmy {
  id: string;
  numer: string;
  dataWystawienia: string;
  dataSprzedazy: string | null;
  /** Chwila przyjęcia w KSeF: kolejność korekt z jednego dnia. Bez niej kolejność jest umowna, a zła daje brak (przyczyna nie zgadza się z kwotami). */
  przyjeta: string;
  kwoty: Kwoty;
  waluta: string;
  przyczyna: PrzyczynaKorekty | null;
  pozycje: DaneKorekty['pozycje'];
  /** Faktura pierwotna; `null`: nieznana albo korekta zbiorcza. */
  pierwotna: (Omit<PierwotnaKorekty, 'majatek'> & { id: string; numerKsef: string | null; nip: string | null; stawki: string }) | null;
  /** Faktury poprawiane według pliku KSeF. */
  zPliku: readonly { numerKsef: string | null }[];
  /** Gdy faktury nie znamy: dni z miesięcy, w których mógł powstać jej przychód. */
  dniNieznanej: readonly string[];
  /** Dzień przychodu, gdy nic go nie zatrzymuje (`dzienPrzychodu` z okresem). */
  dzien: string;
  /** Odpowiedź podaje inną przyczynę niż korekta: ma brak, więc nie wiadomo, kiedy ją ujęto. Pytanie zostaje. */
  sporna: boolean;
  /** Import bez pewnego dnia, kwoty albo rodzaju z pliku. */
  niepewna: boolean;
  /** Korekta ma własne zasady (zaliczka) albo nieznane środowisko KSeF: liczy się tylko jako wcześniejsza. */
  bezOceny: boolean;
}


/** Kandydat na nową fakturę po błędnym NIP. */
export interface NowaFaktura {
  id: string;
  numer: string;
  dataWystawienia: string;
  sprzedaz: string;
  kwoty: Kwoty;
  waluta: string;
  nip: string | null;
  zwykla: boolean;
  /** Netto według stawek ryczałtu z pozycji (`podpisStawek`); pusty: żadna pozycja nie ma własnej. */
  stawki: string;
}

/** Nowa faktura: zwykła, dla innego nabywcy, wystawiona nie wcześniej niż korekta, na te same kwoty i z tym samym dniem sprzedaży. */
const zastepuje = (n: NowaFaktura, k: KorektaFirmy): boolean => {
  const p = k.pierwotna;
  return (
    p !== null && n.zwykla && n.id !== p.id && n.waluta === 'PLN' && n.nip !== p.nip && n.dataWystawienia >= k.dataWystawienia && n.sprzedaz === p.sprzedaz &&
    n.kwoty.netto === p.kwoty.netto && (Boolean(n.kwoty.niepelne || p.kwoty.niepelne) || (n.kwoty.vat === p.kwoty.vat && n.kwoty.brutto === p.kwoty.brutto))
  );
};

/** Dlaczego pasująca nowa faktura nie dowodzi, że przychód się nie zmienił: przy błędnym NIP daje brak zamiast „nic nie zmienia”. */
function roznica(n: NowaFaktura, p: NonNullable<KorektaFirmy['pierwotna']>): string | null {
  if (n.kwoty.niepelne || p.kwoty.niepelne) return 'albo poprawiana nie ma zapisanej kwoty VAT lub brutto';
  return n.stawki === p.stawki ? null : 'ma inne kwoty przy stawkach ryczałtu niż poprawiana';
}

function formaOdSprzedazy(wersje: readonly WersjaProfilu[], od: string, korekta: string): DaneKorekty['forma'] {
  const naPoczatku = wersjaNa(wersje, od);
  if (!naPoczatku) return 'nieznana';
  const koniec = monthRange(korekta.slice(0, 7)).to;
  return wersje.some((w) => w.validFrom > od && w.validFrom <= koniec && w.forma !== naPoczatku.forma) ? 'zmieniona' : 'ta_sama';
}

export interface OcenyKorekt {
  oceny: Map<string, OcenaKorekty>;
  /** Nowe faktury po błędnym NIP, które nie są drugim przychodem: powód po `id`. */
  noweBezPrzychodu: Map<string, string>;
}

/**
 * Oceny wszystkich korekt firmy, niezależnie od czytanego roku: wcześniejsza korekta tej samej faktury bywa z innego roku,
 * a cofnięcie i odpowiedź klienta przenoszą korektę między latami. Do którego roku należy, rozstrzyga dopiero silnik. `noweFaktury` czyta kandydatów na fakturę po błędnym NIP.
 */
export async function ocenyKorekt(
  client: SupabaseClient,
  tenantId: string,
  wszystkie: readonly KorektaFirmy[],
  odpowiedzi: ReadonlyMap<string, OdpowiedzKorekta>,
  wersje: readonly WersjaProfilu[],
  noweFaktury: (korekty: readonly KorektaFirmy[]) => Promise<NowaFaktura[]>,
): Promise<OcenyKorekt> {
  const wynik: OcenyKorekt = { oceny: new Map(), noweBezPrzychodu: new Map() };
  const oceniane = wszystkie.filter((k) => !k.bezOceny);
  if (oceniane.length === 0) return wynik;

  // Każda korekta do zera, bo nowa faktura na te same kwoty przeczy też innej przyczynie niż błędny NIP.
  const zNip = oceniane.filter((k) => k.pierwotna && k.kwoty.netto !== 0 && k.kwoty.netto === -k.pierwotna.kwoty.netto);
  const [oznaczenia, kandydaci] = await Promise.all([czytajOznaczenia(client, tenantId), zNip.length > 0 ? noweFaktury(zNip) : []]);
  const nowePo = new Map(zNip.map((k) => [k.id, kandydaci.flatMap((n) => (zastepuje(n, k) ? [{ id: n.id, numer: n.numer, roznica: roznica(n, k.pierwotna!) }] : []))]));
  const uzycia = new Map<string, number>();
  const blednyNip = (k: KorektaFirmy) => (odpowiedzi.get(k.id)?.przyczyna ?? k.przyczyna) === 'bledny_nip';
  for (const k of zNip) for (const n of blednyNip(k) ? nowePo.get(k.id)! : []) uzycia.set(n.id, (uzycia.get(n.id) ?? 0) + 1);

  const kolejnosc = (k: KorektaFirmy) => `${k.dataWystawienia}|${k.przyjeta}|${k.id}`;
  const poprawia = (k: KorektaFirmy, p: NonNullable<KorektaFirmy['pierwotna']>) =>
    k.pierwotna?.id === p.id || (p.numerKsef !== null && k.zPliku.some((z) => z.numerKsef !== null && kluczNumeruKsef(z.numerKsef) === kluczNumeruKsef(p.numerKsef as string)));

  const ocen = (k: KorektaFirmy): OcenaKorekty => {
    const gotowa = wynik.oceny.get(k.id);
    if (gotowa) return gotowa;
    const p = k.pierwotna;
    // Każda następna jest ściśle wcześniejsza, więc rekurencja się kończy.
    const wczesniejsze = p ? wszystkie.filter((x) => x.id !== k.id && kolejnosc(x) < kolejnosc(k) && poprawia(x, p)) : [];
    // Nowa faktura, którą wyjaśnia już inna korekta z błędnym NIP, nie przeczy przyczynie tej.
    const nowe = (nowePo.get(k.id) ?? []).filter((n) => blednyNip(k) || !uzycia.has(n.id));
    const ocena = ocenKorekte({
      ...k,
      odpowiedz: odpowiedzi.get(k.id) ?? null,
      pierwotna: p && { ...p, majatek: oznaczenia !== null && (oznaczenia.faktury.has(p.id) || oznaczenia.faktury.has(k.id)) },
      ilePoprawia: Math.max(1, k.zPliku.length),
      datyPoprawianych: k.dniNieznanej,
      wczesniejszeNieznane: p ? wszystkie.filter((x) => x.id !== k.id && kolejnosc(x) < kolejnosc(k) && x.dataWystawienia >= p.dataWystawienia && !x.pierwotna && !x.zPliku.some((z) => z.numerKsef)).map((x) => x.numer) : [],
      wczesniejsze: wczesniejsze.map((x) => ({ numer: x.numer, kwoty: x.kwoty, dzien: wczesniejsze.length === 1 ? dzienUjecia(x) : null })),
      // Jedna nowa faktura zastępuje jedną wyzerowaną: gdy pasuje do dwóch, nie wiadomo do której.
      noweFaktury: nowe.length === 1 && (uzycia.get(nowe[0].id) ?? 0) > 1 ? [] : nowe,
      forma: p ? formaOdSprzedazy(wersje, p.dzien < p.sprzedaz ? p.dzien : p.sprzedaz, k.dataWystawienia) : 'nieznana',
    });
    wynik.oceny.set(k.id, ocena);
    return ocena;
  };
  /** Dzień, w którym korektę ujęto w przychodzie; `null`: jeszcze nie wiadomo. */
  const dzienUjecia = (k: KorektaFirmy): string | 'poza' | null => {
    if (k.bezOceny || k.niepewna || k.sporna) return null;
    const w = ocen(k).wynik;
    return w === null ? k.dzien : w.stan === 'dzien' ? w.dzien : w.stan === 'poza' ? 'poza' : null;
  };

  for (const k of oceniane) {
    const { wynik: w } = ocen(k);
    if (w?.stan === 'poza' && !k.sporna) wynik.noweBezPrzychodu.set(nowePo.get(k.id)![0].id, w.powod);
  }
  return wynik;
}
