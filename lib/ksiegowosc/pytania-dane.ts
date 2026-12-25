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
  odczytajOdpowiedzNoclegi,
  odczytajOdpowiedzOkres,
  okresFaktury,
  okresKorekty,
  pozaOknem,
  type Okno,
  type FakturaDoPytania,
  type OdpowiedzNoclegi,
  type OdpowiedzOkres,
  type OkresFaktury,
  type PowodOkresu,
  type Pytanie,
  type PytanieNoclegi,
} from '@/lib/ksiegowosc/pytania';

export type OdpowiedziOkresu = ReadonlyMap<string, OdpowiedzOkres>;

/**
 * Odpowiedzi firmy o okresach i faktury-wzory, zawsze razem: `czytajPodstawyOkresu`. Zapis, którego program nie rozumie, to brak odpowiedzi: pytanie wraca.
 * `dawneWzory`: faktury ze znacznikiem `czeka` (wyzwalacz z 00260: były wzorem szablonu, którego już nie ma)
 * i z zapisem nie do odczytania; pytają dalej jak faktury-wzory.
 */
async function czytajOdpowiedziOkresu(client: SupabaseClient, tenantId: string): Promise<{ odpowiedzi: OdpowiedziOkresu; dawneWzory: string[]; noclegi: OdpowiedzNoclegi | null }> {
  // `odpowiedzi_ksiegowe` dojdzie do types/database.ts po wgraniu 00260 (typy z produkcji).
  const wiersze = await readCompletePagesByKey<{ id: string; rodzaj: string; dotyczy: string; dotyczy_id: string; odpowiedz: unknown }>('odpowiedzi o okres faktur', ({ afterId, limit, count, head }) => {
    let q = client
      .from('odpowiedzi_ksiegowe')
      .select('id, rodzaj, dotyczy, dotyczy_id, odpowiedz', count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .in('rodzaj', ['okres_uslugi', 'noclegi']);
    if (afterId !== null) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const mapa = new Map<string, OdpowiedzOkres>();
  const dawneWzory: string[] = [];
  let noclegi: OdpowiedzNoclegi | null = null;
  for (const w of wiersze) {
    if (w.rodzaj === 'noclegi') {
      const n = odczytajOdpowiedzNoclegi(w.dotyczy, w.odpowiedz);
      if (n.ok && w.dotyczy_id === tenantId) noclegi = n.odpowiedz;
      continue;
    }
    const o = odczytajOdpowiedzOkres(w.dotyczy, w.odpowiedz);
    if (o.ok) mapa.set(kluczOdpowiedzi(w.dotyczy as 'faktura' | 'szablon', w.dotyczy_id), o.odpowiedz);
    else if (w.dotyczy === 'faktura') dawneWzory.push(w.dotyczy_id);
  }
  return { odpowiedzi: mapa, dawneWzory, noclegi };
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
export async function czytajPodstawyOkresu(client: SupabaseClient, tenantId: string): Promise<{ odpowiedzi: OdpowiedziOkresu; wzory: Wzory; noclegi: OdpowiedzNoclegi | null }> {
  const [{ odpowiedzi, dawneWzory, noclegi }, obecne] = await Promise.all([czytajOdpowiedziOkresu(client, tenantId), czytajObecneWzory(client, tenantId)]);
  return { odpowiedzi, wzory: new Set([...obecne, ...dawneWzory]), noclegi };
}

/**
 * Czy firma ma usługi za okres, w dowolnym roku: tylko wtedy korekta bez odnalezionej faktury może poprawiać jedną
 * z nich. Z całej firmy, nie z czytanego roku, bo ta sama korekta musi mieć w obu latach ten sam stan.
 */
export async function firmaMaUslugiZaOkres(client: SupabaseClient, tenantId: string, podstawy: { odpowiedzi: OdpowiedziOkresu; wzory: Wzory }, wersje: readonly { najem: boolean }[]): Promise<boolean> {
  if (podstawy.odpowiedzi.size > 0 || podstawy.wzory.size > 0 || wersje.some((w) => w.najem)) return true;
  for (const kolumna of ['recurring_period', 'fa3_data->saleDates->period']) {
    const { count, error } = await client.from('invoices').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('direction', 'outgoing').not(kolumna, 'is', null);
    if (error || typeof count !== 'number') throw new Error(`Nie można sprawdzić, czy firma ma usługi za okres: ${error?.message ?? 'brak licznika'}`);
    if (count > 0) return true;
  }
  return false;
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

/** Warunek odczytu faktury roku; niezmiennik w teście sprawdza, że obejmuje każde okno. Korekta: `korektaRoku`. */
export function fakturaRoku(f: { dataWystawienia: string; dataSprzedazy: string | null }, z: ZakresFaktur): boolean {
  const { dataWystawienia: w, dataSprzedazy: s } = f;
  return (w >= z.wystawioneOd && w <= z.wystawioneDo) || (s !== null && ((w < z.sprzedazOd && s >= z.sprzedazOd) || (w > z.sprzedazDo && s <= z.sprzedazDo)));
}

/**
 * Warunek odczytu korekty: jak faktura, do tego błąd rachunkowy wystawiony dowolnie później (wraca do okresu faktury)
 * i korekta faktury z tego roku wystawiona przed jego zakresem.
 */
export const korektaRoku = (k: { dataWystawienia: string; bladRachunkowy: boolean }, pierwotna: { dataWystawienia: string; dataSprzedazy: string | null } | null, z: ZakresFaktur): boolean =>
  fakturaRoku({ dataWystawienia: k.dataWystawienia, dataSprzedazy: null }, z) ||
  (k.bladRachunkowy && k.dataWystawienia >= z.sprzedazOd) ||
  (pierwotna !== null && k.dataWystawienia < z.wystawioneOd && fakturaRoku(pierwotna, z));

/**
 * Faktura sprzedaży w postaci, której potrzebuje pytanie. `faktura`: zwykła, bez zaliczek, paragonów i niepewnego
 * importu; `korekta`: bez odnalezionej faktury pierwotnej (błąd rachunkowy bez niej zatrzymuje odczyt wcześniej); `null`: ma własne zasady.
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
  /** Pierwsza faktura łańcucha, która nie jest korektą; musi być w `dokumenty`. */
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
 * `przeczytane`: zakres, z którego wołający wziął faktury roku `rok`. Węższy niż `zakresFaktur` rzuca.  Tak samo faktura pierwotna,
 * której nie ma w `dokumenty` (także spoza zakresu) albo która sama jest korektą. `uslugiZaOkres`: `firmaMaUslugiZaOkres`.
 *
 * `noclegi` (Z-132): faktury, o które program pytałby tylko ze względu na stawkę najmu, mają najpierw jedno pytanie na
 * firmę. Bez odpowiedzi mają brak, po „tak” dzień z dat, a po „nie” własne pytania. Własna odpowiedź faktury wygrywa.
 */
export async function okresyFaktur(
  tenantId: string,
  { rok, przeczytane, uslugiZaOkres, noclegi = null }: { rok: number; przeczytane: ZakresFaktur; uslugiZaOkres: boolean; noclegi?: OdpowiedzNoclegi | null },
  dokumenty: readonly DokumentOkresu[],
  korekty: readonly KorektaOkresu[],
  odpowiedzi: OdpowiedziOkresu,
  wzory: Wzory,
): Promise<OkresyFaktur> {
  const z = zakresFaktur(rok);
  if (przeczytane.wystawioneOd > z.wystawioneOd || przeczytane.wystawioneDo < z.wystawioneDo || przeczytane.sprzedazOd > z.sprzedazOd || przeczytane.sprzedazDo < z.sprzedazDo) {
    throw new Error(`okresy faktur ${rok}: za wąski zakres ${JSON.stringify(przeczytane)}, potrzebny ${JSON.stringify(z)}`);
  }
  const poId = new Map(dokumenty.map((d) => [d.id, d]));
  const zle = korekty.filter((k) => (poId.get(k.pierwotna)?.rodzaj ?? 'brak') === 'korekta' || !poId.has(k.pierwotna));
  if (zle.length > 0) throw new Error(`okresy faktur ${rok}: korekty bez faktury pierwotnej na liście: ${zle.map((k) => k.id).join(', ')}`);

  const zapisana = (d: DokumentOkresu, dotyczy: 'faktura' | 'szablon', id: string, okno: Okno = dotyczy) => {
    const o = odpowiedzi.get(kluczOdpowiedzi(dotyczy, id)) ?? null;
    return o && !pozaOknem(o, d, okno) ? o : null;
  };
  const zPowodem = dokumenty.flatMap((d) => {
    if (d.rodzaj !== 'faktura') return [];
    const cel = czegoDotyczy(d, zapisana(d, 'faktura', d.id) !== null);
    const odpowiedz = zapisana(d, cel.dotyczy, cel.id);
    const bezNajmu = powod({ ...d, najem: false }, wzory) ?? (odpowiedzi.has(kluczOdpowiedzi('faktura', d.id)) ? 'zapisana' : null);
    const p = powod(d, wzory) ?? bezNajmu;
    return p ? [{ d, cel, odpowiedz, powod: p, samNajem: bezNajmu === null }] : [];
  });
  // Korekta nie wie, którą fakturę poprawia: gdy firma ma usługi za okres, to może być jedna z nich.
  const korektyBezFaktury = dokumenty.flatMap((d) =>
    d.rodzaj === 'korekta' && uslugiZaOkres
      ? [{ d, cel: { dotyczy: 'faktura' as const, id: d.id }, odpowiedz: zapisana(d, 'faktura', d.id, 'korekta'), powod: 'korekta' as const, samNajem: false }]
      : [],
  );
  const doPytania = [...zPowodem, ...korektyBezFaktury];
  if (doPytania.length === 0 || (await firmaMaBiuro(tenantId))) return BEZ_OKRESOW();

  const wynik = BEZ_OKRESOW();
  // Faktury z pytaniem o noclegi wskazują jeden wspólny obiekt, więc korekta niżej dopisuje mu swój miesiąc.
  const pytania = new Map<string, Pytanie>();
  const oNoclegi = doPytania.filter((x) => x.samNajem).map((x) => x.d);
  const pierwsza = oNoclegi.reduce<DokumentOkresu | null>((min, d) => (min && min.dataWystawienia <= d.dataWystawienia ? min : d), null);
  const pytanieNoclegi: PytanieNoclegi | null = pierwsza && {
    rodzaj: 'noclegi',
    dotyczy: 'firma',
    dotyczyId: tenantId,
    faktura: { numer: pierwsza.numer, dataWystawienia: pierwsza.dataWystawienia, dataSprzedazy: pierwsza.dataSprzedazy },
    odpowiedz: noclegi,
    miesiace: [],
  };
  for (const { d, cel, odpowiedz, powod: p, samNajem } of doPytania) {
    const wedlugOkresu = okresFaktury(d.rodzaj === 'korekta' ? { ...d, dataSprzedazy: null } : d, p, odpowiedz, d.rodzaj === 'korekta' ? 'korekta' : cel.dotyczy);
    const okres = d.rodzaj === 'korekta' && wedlugOkresu?.stan === 'dzien' ? okresKorekty({ dataWystawienia: d.dataWystawienia, bladRachunkowy: false }, wedlugOkresu) : wedlugOkresu;
    const zNoclegow = samNajem ? pytanieNoclegi : null;
    const poTak = zNoclegow?.odpowiedz?.doby === 'tak';
    if (okres && !poTak) wynik.okresy.set(d.id, zNoclegow && !zNoclegow.odpowiedz && okres.stan === 'pytanie' ? { ...okres, powod: 'noclegi' } : okres);
    const zDat = (d.rodzaj !== 'korekta' && d.dataSprzedazy && d.dataSprzedazy < d.dataWystawienia ? d.dataSprzedazy : d.dataWystawienia).slice(0, 7);
    zNoclegow?.miesiace.push(...(okres && okres.stan !== 'dzien' && !poTak ? okres.miesiace : [zDat]));
    if (zNoclegow && zNoclegow.odpowiedz?.doby !== 'nie') {
      pytania.set(d.id, zNoclegow);
      continue;
    }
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
  wynik.pytania = [...new Set([...pytania.values(), ...(pytanieNoclegi ? [pytanieNoclegi] : [])])].map((p) => ({ ...p, miesiace: [...new Set(p.miesiace)] }));
  return wynik;
}
