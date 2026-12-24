/**
 * Odczyt odpowiedzi klienta (`odpowiedzi_ksiegowe`, 00260) i okresów faktur
 * dla ewidencji i KPiR (Z-074, reguła R-0039-v4). Zasady są w `pytania.ts`,
 * zapis w `ewidencja-zapis.ts`. Błąd odczytu rzuca: „nie wiem” to nie „bez pytania”.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { firmaMaBiuro } from '@/lib/biuro/widok-kwot';
import {
  kluczOdpowiedzi,
  odczytajOdpowiedzOkres,
  okresFaktury,
  okresKorekty,
  pozaOknem,
  type FakturaDoPytania,
  type OdpowiedzOkres,
  type OkresFaktury,
  type PowodOkresu,
  type Pytanie,
} from '@/lib/ksiegowosc/pytania';

export type OdpowiedziOkresu = ReadonlyMap<string, OdpowiedzOkres>;

/** Zapis wyzwalacza z 00260: faktura była wzorem szablonu i dalej czeka na odpowiedź, choć szablonu już nie ma. */
const CZEKA = 'czeka';

/**
 * Odpowiedzi firmy o okresach i faktury-wzory, zawsze razem: `czytajPodstawyOkresu`. Zapis, którego program nie rozumie, to brak odpowiedzi: pytanie wraca.
 * `dawneWzory`: faktury ze znacznikiem `czeka`, które pytają dalej jak faktury-wzory.
 */
async function czytajOdpowiedziOkresu(client: SupabaseClient, tenantId: string): Promise<{ odpowiedzi: OdpowiedziOkresu; dawneWzory: string[] }> {
  // `odpowiedzi_ksiegowe` dojdzie do types/database.ts po wgraniu 00260 (typy z produkcji).
  const wiersze = await readCompletePagesByKey<{ id: string; dotyczy: string; dotyczy_id: string; odpowiedz: unknown }>('odpowiedzi o okres faktur', ({ afterId, limit, count, head }) => {
    let q = client
      .from('odpowiedzi_ksiegowe')
      .select('id, dotyczy, dotyczy_id, odpowiedz', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('rodzaj', 'okres_uslugi');
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const mapa = new Map<string, OdpowiedzOkres>();
  const dawneWzory: string[] = [];
  for (const w of wiersze) {
    const o = odczytajOdpowiedzOkres(w.dotyczy, w.odpowiedz);
    if (o.ok) mapa.set(kluczOdpowiedzi(w.dotyczy as 'faktura' | 'szablon', w.dotyczy_id), o.odpowiedz);
    else if (w.dotyczy === 'faktura' && (w.odpowiedz as { okres?: unknown } | null)?.okres === CZEKA) dawneWzory.push(w.dotyczy_id);
  }
  return { odpowiedzi: mapa, dawneWzory };
}

/** Faktury-wzory szablonów cyklicznych, obecne i dawne: też są cykliczne, choć powiązania z szablonem nie mają. */
export type Wzory = ReadonlySet<string>;

async function czytajObecneWzory(client: SupabaseClient, tenantId: string): Promise<string[]> {
  const wiersze = await readCompletePagesByKey<{ id: string; template_invoice_id: string }>('wzory faktur cyklicznych', ({ afterId, limit, count, head }) => {
    let q = client.from('recurring_invoices').select('id, template_invoice_id', count ? { count: 'exact', head } : undefined).eq('tenant_id', tenantId);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  // `template_invoice_id` jest NOT NULL (00154).
  return wiersze.map((w) => w.template_invoice_id);
}

/** Podstawy okresu. Dawny wzór jest w tym samym zbiorze co obecne, więc wołający nie może go zgubić. */
export async function czytajPodstawyOkresu(client: SupabaseClient, tenantId: string): Promise<{ odpowiedzi: OdpowiedziOkresu; wzory: Wzory }> {
  const [{ odpowiedzi, dawneWzory }, obecne] = await Promise.all([czytajOdpowiedziOkresu(client, tenantId), czytajObecneWzory(client, tenantId)]);
  return { odpowiedzi, wzory: new Set([...obecne, ...dawneWzory]) };
}

/** Które faktury trzeba przeczytać, żeby policzyć rok: spełniające choć jeden warunek z `fakturaRoku`. */
export interface ZakresFaktur {
  wystawioneOd: string;
  wystawioneDo: string;
  /** Wystawione wcześniej, ale ze sprzedażą nie wcześniejszą niż ten dzień. */
  sprzedazOd: string;
  /** Wystawione później, ale ze sprzedażą nie późniejszą niż ten dzień. */
  sprzedazDo: string;
}

/**
 * Okno `miesiaceMozliwe` sięga roku na dwa sposoby: przez datę wystawienia (abonament z poprzedniego roku na cały ten,
 * czynsz ze stycznia za grudzień) i przez datę sprzedaży z innego roku niż wystawienie. Rok czytany tylko po dacie
 * wystawienia zgubiłby takie faktury z obu lat.
 */
export const zakresFaktur = (rok: number): ZakresFaktur => ({
  wystawioneOd: `${rok - 1}-01-01`,
  wystawioneDo: `${rok + 1}-01-31`,
  sprzedazOd: `${rok}-01-01`,
  sprzedazDo: `${rok}-12-31`,
});

/** Warunek zapytania o faktury roku, słowo w słowo; niezmiennik w teście sprawdza, że obejmuje każde okno. */
export function fakturaRoku(f: { dataWystawienia: string; dataSprzedazy: string | null }, z: ZakresFaktur): boolean {
  const { dataWystawienia: w, dataSprzedazy: s } = f;
  return (w >= z.wystawioneOd && w <= z.wystawioneDo) || (s !== null && ((w < z.sprzedazOd && s >= z.sprzedazOd) || (w > z.sprzedazDo && s <= z.sprzedazDo)));
}

/**
 * Faktura sprzedaży w postaci, której potrzebuje pytanie. `faktura`: zwykła, bez zaliczek, paragonów i niepewnego
 * importu; `korekta`: bez odnalezionej faktury pierwotnej; `null`: ma własne zasady.
 */
export interface DokumentOkresu extends FakturaDoPytania {
  id: string;
  rodzaj: 'faktura' | 'korekta' | null;
  najem: boolean;
  szablon: string | null;
  okresCykliczny: string | null;
  okresZPliku: { od: string; do: string } | null;
}

export interface KorektaOkresu {
  id: string;
  dataWystawienia: string;
  bladRachunkowy: boolean;
  pierwotna: string;
}

export interface OkresyFaktur {
  /** Po `id` faktury albo korekty; bez wpisu dzień przychodu wynika z dat. */
  okresy: Map<string, OkresFaktury>;
  pytania: Pytanie[];
}

const BEZ_OKRESOW = (): OkresyFaktur => ({ okresy: new Map(), pytania: [] });

/**
 * Czyje jest pytanie: szablonu tylko przy fakturze miesięcznej wystawionej z niego. Kwartalna, roczna i po usunięciu
 * szablonu pyta o siebie. Faktura-wzór też: klient może zmienić wzór na fakturę sprzed miesięcy, a odpowiedź szablonu
 * przeniosłaby wtedy jej przychód bez pytania.
 */
function czegoDotyczy(d: DokumentOkresu, wlasna: boolean): { dotyczy: 'faktura' | 'szablon'; id: string } {
  const zSzablonu = d.szablon !== null && /^\d{4}-\d{2}$/.test(d.okresCykliczny ?? '');
  return zSzablonu && !wlasna ? { dotyczy: 'szablon', id: d.szablon as string } : { dotyczy: 'faktura', id: d.id };
}

function powod(d: DokumentOkresu, wzory: Wzory): PowodOkresu | null {
  if (d.szablon || d.okresCykliczny || wzory.has(d.id)) return 'cykliczna';
  if (d.najem) return 'najem';
  if (d.okresZPliku) return 'import';
  return d.dataSprzedazy && d.dataSprzedazy.slice(0, 7) > d.dataWystawienia.slice(0, 7) ? 'sprzedaz_pozniej' : null;
}

/**
 * Okresy faktur i korekt oraz pytania do klienta. Odpowiedź obowiązuje także
 * wtedy, gdy powód zniknął (np. wyłączony najem), żeby kwota nie wróciła po cichu
 * do dat. Firma prowadzona przez biuro pytań nie dostaje i liczy się z samych dat:
 * podatek liczy program biura. Biuro sprawdzamy tylko, gdy jest o co pytać.
 *
 * `przeczytane`: zakres, z którego wołający wziął faktury roku `rok`. Węższy niż `zakresFaktur` rzuca. Faktura pierwotna korekty musi być w `dokumenty` także spoza zakresu.
 */
export async function okresyFaktur(
  tenantId: string,
  { rok, przeczytane }: { rok: number; przeczytane: ZakresFaktur },
  dokumenty: readonly DokumentOkresu[],
  korekty: readonly KorektaOkresu[],
  odpowiedzi: OdpowiedziOkresu,
  wzory: Wzory,
): Promise<OkresyFaktur> {
  const z = zakresFaktur(rok);
  if (przeczytane.wystawioneOd > z.wystawioneOd || przeczytane.wystawioneDo < z.wystawioneDo || przeczytane.sprzedazOd > z.sprzedazOd || przeczytane.sprzedazDo < z.sprzedazDo) {
    throw new Error(`okresy faktur ${rok}: za wąski zakres ${JSON.stringify(przeczytane)}, potrzebny ${JSON.stringify(z)}`);
  }
  const zapisana = (d: DokumentOkresu, dotyczy: 'faktura' | 'szablon', id: string) => {
    const o = odpowiedzi.get(kluczOdpowiedzi(dotyczy, id)) ?? null;
    return o && !pozaOknem(o, d, dotyczy) ? o : null;
  };
  const zPowodem = dokumenty.flatMap((d) => {
    if (d.rodzaj !== 'faktura') return [];
    const cel = czegoDotyczy(d, zapisana(d, 'faktura', d.id) !== null);
    const odpowiedz = zapisana(d, cel.dotyczy, cel.id);
    const p = powod(d, wzory) ?? (odpowiedz ? 'najem' : null);
    return p ? [{ d, cel, odpowiedz, powod: p }] : [];
  });
  // Korekta nie wie, którą fakturę poprawia: gdy firma ma usługi za okres, to może być jedna z nich. Odpowiedzi i szablony
  // są z całej firmy, nie z czytanego roku: inaczej korekta z grudnia za styczeń wypadłaby z obu lat.
  const uslugiZaOkres = zPowodem.length > 0 || odpowiedzi.size > 0 || wzory.size > 0;
  const korektyBezFaktury = dokumenty.flatMap((d) =>
    d.rodzaj === 'korekta' && (d.najem || uslugiZaOkres)
      ? [{ d, cel: { dotyczy: 'faktura' as const, id: d.id }, odpowiedz: zapisana(d, 'faktura', d.id), powod: 'korekta' as const }]
      : [],
  );
  const doPytania = [...zPowodem, ...korektyBezFaktury];
  if (doPytania.length === 0 || (await firmaMaBiuro(tenantId))) return BEZ_OKRESOW();

  const wynik = BEZ_OKRESOW();
  const pytania = new Map<string, Pytanie>();
  for (const { d, cel, odpowiedz, powod: p } of doPytania) {
    const wedlugOkresu = okresFaktury(d, p, odpowiedz, cel.dotyczy);
    const okres = d.rodzaj === 'korekta' && wedlugOkresu?.stan === 'dzien' ? okresKorekty({ dataWystawienia: d.dataWystawienia, bladRachunkowy: false }, wedlugOkresu) : wedlugOkresu;
    if (okres) wynik.okresy.set(d.id, okres);
    const zDat = (d.dataSprzedazy && d.dataSprzedazy < d.dataWystawienia ? d.dataSprzedazy : d.dataWystawienia).slice(0, 7);
    pytania.set(d.id, {
      rodzaj: 'okres_uslugi',
      dotyczy: cel.dotyczy,
      dotyczyId: cel.id,
      faktura: { numer: d.numer, dataWystawienia: d.dataWystawienia, dataSprzedazy: d.dataSprzedazy },
      okresZPliku: d.okresZPliku,
      ...(d.rodzaj === 'korekta' ? { korekta: true as const } : {}),
      odpowiedz,
      miesiace: okres?.stan === 'dzien' ? [zDat, okres.dzien.slice(0, 7)] : okres ? [...okres.miesiace] : [zDat],
    });
  }
  for (const k of korekty) {
    const okres = okresKorekty(k, wynik.okresy.get(k.pierwotna) ?? null);
    if (!okres) continue;
    wynik.okresy.set(k.id, okres);
    if (okres.stan !== 'dzien') pytania.get(k.pierwotna)?.miesiace.push(...okres.miesiace);
  }
  wynik.pytania = [...pytania.values()];
  return wynik;
}
