import { describe, expect, it } from 'vitest';

import { porownajZJpk, type FakturaKsef, type TrescFaktury } from '@/lib/biuro/kontrola-jpk';
import { BRAK_POTWIERDZEN, liczbaFakturMiesiaca, ocenJpk, zdanieOceny, type Potwierdzenia } from '@/lib/biuro/ocena-jpk';
import type { PlikJpkV7m, WierszSprzedazyJpkV7m, WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';

/** Z-088, reguła R-0092-v8: ocena faktur spółki z plikiem JPK_V7M za styczeń 2027 r. Dane zmyślone. */
const NIP = '1234567890';
const KLIENT = '5252241585';
const nr = (n: number, dzien: string) => `${NIP}-${dzien.replaceAll('-', '')}-010000${n.toString(16).toUpperCase().padStart(6, '0')}-AB`;
const PELNE: Potwierdzenia = { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] };

const tresc = (dzien: string | null, o: Partial<TrescFaktury> = {}): TrescFaktury => ({
  rodzaj: 'VAT', dostawa: dzien === null ? 'brak' : { dzien }, stawki: ['23'], waluta: 'PLN',
  polskieFirmy: true, metodaKasowa: false, marza: false, doParagonu: false, ...o,
});
interface Dane { wyst: string; dostawa?: string | null; ksef?: string; netto?: number; vat?: number }
const faktura = (n: number, d: Dane, o: Partial<FakturaKsef> = {}): FakturaKsef => ({
  kierunek: 'sprzedaz', numerKsef: nr(n, d.ksef ?? d.wyst), numerDokumentu: `FV/${n}`, kontrahent: 'Klient Testowy', nipKontrahenta: KLIENT,
  dataWystawienia: d.wyst, dataSprzedazy: null, nettoGr: d.netto ?? 100_000, vatGr: d.vat ?? 23_000,
  tresc: tresc(d.dostawa === undefined ? d.wyst : d.dostawa), ...o,
});
const zakup = (n: number, d: Dane, o: Partial<FakturaKsef> = {}) => faktura(n, d, { kierunek: 'zakupy', numerDokumentu: `Z/${n}`, ...o });

const wspolne = (f: FakturaKsef) => ({
  lp: 1, numerDokumentu: f.numerDokumentu ?? 'BRAK', nipKontrahenta: f.nipKontrahenta, numerKontrahenta: f.nipKontrahenta, krajKontrahenta: null,
  dataWystawienia: f.dataWystawienia, oznaczenie: { rodzaj: 'numer' as const, numer: f.numerKsef }, nettoGr: f.nettoGr ?? 0, vatGr: f.vatGr ?? 0, marzaBruttoGr: 0,
});
const wS = (f: FakturaKsef, o: Partial<WierszSprzedazyJpkV7m> = {}): WierszSprzedazyJpkV7m => ({ ...wspolne(f), typDokumentu: null, dataSprzedazy: null, ...o });
const wZ = (f: FakturaKsef, o: Partial<WierszZakupuJpkV7m> = {}): WierszZakupuJpkV7m => ({ ...wspolne(f), typDokumentu: null, dataWplywu: null, ...o });
const plik = (sprzedaz: WierszSprzedazyJpkV7m[] = [], zakupy: WierszZakupuJpkV7m[] = [], miesiac = 1): PlikJpkV7m => ({
  naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: NIP, rok: 2027, miesiac, cel: 'zlozenie' },
  sprzedaz: sprzedaz.map((w, i) => ({ ...w, lp: i + 1 })), zakupy: zakupy.map((w, i) => ({ ...w, lp: i + 1 })),
});
function dopasuj(faktury: FakturaKsef[], p: PlikJpkV7m, rodzaj: 'spolka' | 'dzialalnosc' | null = 'spolka') {
  const w = porownajZJpk({ nip: NIP, miesiac: `2027-${String(p.naglowek.miesiac).padStart(2, '0')}`, faktury, rodzaj }, p);
  if (!w.ok) throw new Error(w.komunikat);
  return w.dopasowanie;
}
/** Jedna faktura i jej wynik przed potwierdzeniami i po nich. */
function jedna(f: FakturaKsef, p: PlikJpkV7m, inne: FakturaKsef[] = []) {
  const d = dopasuj([f, ...inne], p);
  const znajdz = (o: ReturnType<typeof ocenJpk>) => o.faktury.find((x) => x.numerKsef === f.numerKsef);
  return { przed: znajdz(ocenJpk(d))!, po: znajdz(ocenJpk(d, PELNE))!, calosc: ocenJpk(d, PELNE) };
}

describe('ocenJpk: przykłady z reguły, przed potwierdzeniami i po nich', () => {
  it('sprzedaż ze stycznia, której w pliku nie ma', () => {
    const { przed, po } = jedna(faktura(1, { wyst: '2027-01-14', netto: 400_000, vat: 92_000 }), plik());
    expect(przed).toMatchObject({ wynik: 'do_sprawdzenia', tytul: 'brak w pliku, do sprawdzenia', czekaNa: ['spolka', 'sprzedaz'] });
    expect(po).toMatchObject({ wynik: 'blad', tytul: 'błąd: brak w pliku', czekaNa: [], ksef: { nettoGr: 400_000, vatGr: 92_000 }, plik: null });
  });

  it('zakup z numerem ze stycznia, którego w pliku nie ma: informacja, do kiedy wolno odliczyć', () => {
    const { przed, po } = jedna(zakup(1, { wyst: '2027-01-30', dostawa: '2027-01-29', netto: 150_000, vat: 34_500 }), plik());
    expect(przed).toMatchObject({ wynik: 'do_sprawdzenia', czekaNa: ['spolka', 'zakupy'] });
    expect(po.wynik).toBe('informacja');
    expect(po.powody).toEqual(['nie ma jej w tym pliku; podatek wolno odliczyć od stycznia do kwietnia 2027 r.']);
  });

  it('okres odliczenia na przełomie roku ma oba lata', () => {
    const f = zakup(1, { wyst: '2027-11-05' });
    const w = porownajZJpk({ nip: NIP, miesiac: '2027-11', faktury: [f], rodzaj: 'spolka' }, plik([], [], 11));
    if (!w.ok) throw new Error(w.komunikat);
    expect(ocenJpk(w.dopasowanie, PELNE).faktury[0].powody[0]).toContain('od listopada 2027 r. do lutego 2028 r.');
  });

  it('sprzedaż z dostawą w grudniu w pliku za styczeń: zły miesiąc', () => {
    const f = faktura(1, { wyst: '2027-01-05', dostawa: '2026-12-31', netto: 300_000, vat: 69_000 });
    const { przed, po } = jedna(f, plik([wS(f)]));
    expect(przed).toMatchObject({ wynik: 'do_sprawdzenia', tytul: 'do sprawdzenia' });
    expect(po).toMatchObject({ wynik: 'blad', tytul: 'błąd: zły miesiąc', miesiac: '2026-12' });
    expect(po.powody[0]).toContain('grudnia 2026 r.');
  });

  it('inna kwota sprzedaży: obie kwoty od razu, po potwierdzeniu „niezgodne kwoty”', () => {
    const f = faktura(1, { wyst: '2027-01-22', netto: 536_761, vat: 123_455 });
    const kwoty = { inneKwoty: true, ksef: { nettoGr: 536_761, vatGr: 123_455 }, plik: { nettoGr: 536_761, vatGr: 123_456 } };
    const { przed, po } = jedna(f, plik([wS(f, { vatGr: 123_456 })]));
    expect(przed).toMatchObject({ wynik: 'do_sprawdzenia', tytul: 'inna kwota, do sprawdzenia', ...kwoty });
    expect(po).toMatchObject({ wynik: 'niezgodne_kwoty', tytul: 'niezgodne kwoty', ...kwoty });
  });

  it('zły miesiąc i inna kwota naraz: błąd z obiema kwotami', () => {
    const f = faktura(1, { wyst: '2027-01-05', dostawa: '2026-12-31' });
    expect(jedna(f, plik([wS(f, { nettoGr: 1 })])).po).toMatchObject({ kod: 'zly_miesiac', inneKwoty: true, plik: { nettoGr: 1, vatGr: 23_000 } });
  });

  it('dostawa po wystawieniu: miesiąc dostawy, a bez dnia na fakturze dzień wystawienia', () => {
    const przed = faktura(1, { wyst: '2026-12-20', dostawa: '2027-01-08' });
    expect(jedna(przed, plik([wS(przed)])).po.wynik).toBe('zgodne');
    const bezDnia = faktura(2, { wyst: '2027-01-20', dostawa: null });
    expect(jedna(bezDnia, plik([wS(bezDnia)])).po.wynik).toBe('zgodne');
  });
});

describe('ocenJpk: zakupy w pliku za styczeń', () => {
  it.each([
    ['2026-10', 'zgodne', 'zgodne'], ['2027-01', 'zgodne', 'zgodne'], ['2026-09', 'do_sprawdzenia', 'do sprawdzenia'], ['2027-02', 'blad', 'błąd: odliczone za wcześnie'],
  ])('numer KSeF z %s: %s', (miesiac, wynik, tytul) => {
    const f = zakup(1, { wyst: `${miesiac}-10` });
    const w = jedna(f, plik([], [wZ(f)]));
    expect(w.po).toMatchObject({ wynik, tytul });
    expect(w.przed.wynik).toBe('do_sprawdzenia');
    if (wynik === 'do_sprawdzenia') expect(w.po.powody[0]).toContain('do grudnia 2026 r.');
  });

  it.each([
    [{ vatGr: 17_250 }, 'informacja'], [{ vatGr: 0 }, 'informacja'], [{ vatGr: 34_501 }, 'niezgodne_kwoty'],
    [{ nettoGr: 150_001 }, 'do_sprawdzenia'], [{ vatGr: -1 }, 'do_sprawdzenia'], [{ nettoGr: 75_000, vatGr: 17_250 }, 'do_sprawdzenia'],
  ] as const)('inna kwota %o: %s', (zmiana, wynik) => {
    const f = zakup(1, { wyst: '2027-01-10', netto: 150_000, vat: 34_500 });
    const w = jedna(f, plik([], [wZ(f, zmiana)]));
    expect(w.po).toMatchObject({ wynik, inneKwoty: true, ksef: { nettoGr: 150_000, vatGr: 34_500 } });
    expect(w.po.powody.length).toBeGreaterThan(0);
  });
});

/** Zawsze „do sprawdzenia” z powodem, także po potwierdzeniach. */
type Przypadek = [nazwa: string, faktura: FakturaKsef, plik: (f: FakturaKsef) => PlikJpkV7m, powod: RegExp, inne?: FakturaKsef[]];
const S = (o: Partial<FakturaKsef> = {}) => faktura(1, { wyst: '2027-01-10' }, o);
const Z = (o: Partial<FakturaKsef> = {}) => zakup(1, { wyst: '2027-01-10' }, o);
const T = (o: Partial<TrescFaktury>) => ({ tresc: tresc('2027-01-10', o) });
const wSprzedazy = (f: FakturaKsef) => plik([wS(f)]);
const wZakupach = (f: FakturaKsef) => plik([], [wZ(f)]);
const pusty = () => plik();
const bezNumeru = (rodzaj: 'OFF' | 'BFK' | 'DI') => ({ oznaczenie: { rodzaj } });
const korektaZ = (wyst: string, o: Partial<FakturaKsef> = {}) => faktura(9, { wyst, netto: -50_000, vat: -11_500 }, { korekta: true, ...o });
const PRZYPADKI: Przypadek[] = [
  ['treści faktury nie znamy', Z({ tresc: null }), wZakupach, /nie zna treści/],
  ['treści faktury nie znamy, a w pliku jej nie ma', Z({ tresc: undefined }), pusty, /nie zna treści/],
  ['zaliczka', S(T({ rodzaj: 'ZAL' })), wSprzedazy, /zaliczkowa/],
  ['rozliczająca', S(T({ rodzaj: 'ROZ' })), pusty, /rozliczająca zaliczkę/],
  ['uproszczona', S(T({ rodzaj: 'UPR' })), wSprzedazy, /uproszczona/],
  ['metoda kasowa', S(T({ metodaKasowa: true })), wSprzedazy, /metodą kasową/],
  ['marża', S({ ...T({ marza: true }), nettoGr: null, vatGr: null }), wSprzedazy, /procedurze marży/],
  ['faktura do paragonu', S(T({ doParagonu: true })), pusty, /do paragonu/],
  ['nie dwie polskie firmy z NIP', S(T({ polskieFirmy: false })), wSprzedazy, /polską firmą z NIP/],
  ['waluta', S(T({ waluta: 'EUR' })), wSprzedazy, /EUR/],
  ['jedna z dwóch stawek spoza listy', S(T({ stawki: ['23', 'zw'] })), wSprzedazy, /stawk/],
  ['okres albo kilka dni dostawy', S(T({ dostawa: 'niejasna' })), wSprzedazy, /jednego dnia dostawy/],
  ['kwoty nie znamy', S({ vatGr: null }), wSprzedazy, /kwot/],
  ['sprzedaż wystawiona 16. dnia po miesiącu dostawy', faktura(1, { wyst: '2027-01-16', dostawa: '2026-12-31' }), wSprzedazy, /po 15\. dniu/],
  ['zakup z dostawą po miesiącu numeru', zakup(1, { wyst: '2027-01-29', dostawa: '2027-02-03' }), wZakupach, /dostawa/],
  ['zakup wystawiony w innym miesiącu niż numer', zakup(1, { wyst: '2027-01-10', ksef: '2027-02-01' }), wZakupach, /numer KSeF jest z lutego 2027/],
  ['korekta sprzedaży', faktura(1, { wyst: '2027-01-20', netto: -50_000, vat: -11_500 }, { korekta: true }), wSprzedazy, /korekta/],
  ['korekta zakupu, której w pliku nie ma', Z({ korekta: true, tresc: null }), pusty, /korekta/],
  ['numer dwa razy w pliku', S(), (f) => plik([wS(f), wS(f)]), /więcej niż raz/],
  ['numer w obu rejestrach', Z(), (f) => plik([wS(f)], [wZ(f)]), /drugim rejestrze/],
  ['numer tylko w drugim rejestrze', Z(), (f) => plik([wS(f)]), /drugim rejestrze/],
  ['typ dokumentu w sprzedaży', S(), (f) => plik([wS(f, { typDokumentu: 'FP' })]), /oznaczenie FP/],
  ['korekta podstawy (ulga na złe długi)', S(), (f) => plik([wS(f, { korektaPodstawy: true })]), /KorektaPodstawyOpodt/],
  ['kwota marży w wierszu sprzedaży', S(), (f) => plik([wS(f, { marzaBruttoGr: 5 })]), /marż/],
  ...(['MK', 'VAT_RR', 'WEW'] as const).map((t): Przypadek => [`oznaczenie ${t} w zakupach`, Z(), (f) => plik([], [wZ(f, { typDokumentu: t })]), new RegExp(`oznaczenie ${t}`)]),
  ['import towarów', Z(), (f) => plik([], [wZ(f, { importTowarow: true })]), /IMP/],
  ['kwoty poza K_40-K_43', Z(), (f) => plik([], [wZ(f, { kwotyPozaNabyciem: true })]), /K_40/],
  ['brak, a jest wiersz bez numeru KSeF z tym numerem dokumentu', S(), (f) => plik([wS(f, { ...bezNumeru('OFF'), numerDokumentu: ' fv/1', nipKontrahenta: null })]), /numerem dokumentu/],
  ['brak, a jest wiersz bez numeru KSeF z NIP kontrahenta', S(), (f) => plik([wS(f, { ...bezNumeru('BFK'), numerDokumentu: 'X' })]), /NIP tego kontrahenta/],
  ['późniejsza korekta tego kontrahenta', S(), wSprzedazy, /korektę/, [korektaZ('2027-03-02')]],
  ['korekta z tego samego dnia, a w pliku faktury nie ma', S(), pusty, /korektę/, [korektaZ('2027-01-10')]],
  ['korekta bez NIP, ale z tą samą nazwą kontrahenta', S(), wSprzedazy, /korektę/, [korektaZ('2027-01-12', { nipKontrahenta: null, kontrahent: 'KLIENT  testowy ' })]],
  ['korekta z poprawionym NIP i tą samą nazwą', S(), wSprzedazy, /korektę/, [korektaZ('2027-01-12', { nipKontrahenta: '1111111111' })]],
  ['korekta bez NIP i bez nazwy może dotyczyć każdego', S(), wSprzedazy, /korektę/, [korektaZ('2027-01-12', { nipKontrahenta: null, kontrahent: null })]],
  ['korekta innej znanej faktury i jeszcze jednej, której program nie zna', S(), wSprzedazy, /nie wie, której faktury/, [korektaZ('2027-03-02', { korygowaneNumeryKsef: [nr(5, '2026-12-01')], korygujeNieznana: true })]],
  ['korekta kilku faktur, w tym tej', S(), wSprzedazy, /ta faktura ma korektę/, [korektaZ('2027-03-02', { korygowaneNumeryKsef: [nr(5, '2026-12-01'), S().numerKsef], nipKontrahenta: null })]],
  ['korekta właśnie tej faktury', S(), wSprzedazy, /korektę/, [korektaZ('2027-01-12', { korygowaneNumeryKsef: [S().numerKsef], nipKontrahenta: null })]],
];

describe('ocenJpk: zawsze „do sprawdzenia” z powodem', () => {
  it.each(PRZYPADKI)('%s', (_, f, zrobPlik, powod, inne = []) => {
    const w = jedna(f, zrobPlik(f), inne);
    for (const o of [w.przed, w.po]) {
      expect(o.wynik).toBe('do_sprawdzenia');
      expect(o.powody.join('; ')).toMatch(powod);
      expect(o.czekaNa).toEqual([]);
    }
    expect(w.calosc.liczby).toMatchObject({ zgodne: 0, brakWPliku: 0, zlyMiesiac: 0, zaWczesnie: 0, niezgodneKwoty: 0 });
  });

  it('numer, którego firma nie ma, i wiersze OFF, BFK, DI są osobno, poza liczbą faktur', () => {
    const f = S();
    const o = ocenJpk(dopasuj([f], plik([wS(f), wS(faktura(7, { wyst: '2027-01-11' })), wS(f, { ...bezNumeru('OFF'), numerDokumentu: 'A' }), wS(f, { ...bezNumeru('DI'), numerDokumentu: 'B' })])), PELNE);
    expect(o.liczby).toMatchObject({ razem: 1, zgodne: 1, wierszeDoSprawdzenia: 3 });
    expect(o.wierszePliku.map((w) => [w.wynik, w.wiersze, w.powody.length])).toEqual([['do_sprawdzenia', [{ rejestr: 'sprzedaz', lp: 2 }], 1], ['do_sprawdzenia', [{ rejestr: 'sprzedaz', lp: 3 }], 1], ['do_sprawdzenia', [{ rejestr: 'sprzedaz', lp: 4 }], 1]]);
    expect(o.podsumowanie).toBe('1 z 1 zgodne; 3 wiersze pliku do sprawdzenia');
  });

  it('kopie tej samej korekty: wystarczy, że poprawiane faktury zna jedna z nich', () => {
    const f = S();
    const znana = korektaZ('2027-03-02', { korygowaneNumeryKsef: [nr(5, '2026-12-01')] });
    const nieznana = { ...znana, korygowaneNumeryKsef: [], korygujeNieznana: true };
    expect(jedna(f, plik([wS(f)]), [znana, nieznana]).po.wynik).toBe('zgodne');
    expect(jedna(f, plik([wS(f)]), [nieznana, { ...nieznana }]).po.wynik).toBe('do_sprawdzenia');
  });

  it('korekta innej faktury, innego kontrahenta albo wcześniejsza niczego nie zmienia', () => {
    const f = S();
    for (const k of [korektaZ('2027-03-02', { korygowaneNumeryKsef: [nr(5, '2026-12-01')] }), korektaZ('2027-03-02', { nipKontrahenta: '1111111111', kontrahent: 'Ktoś inny' }), korektaZ('2027-03-02', { nipKontrahenta: null, kontrahent: 'Ktoś inny' }), korektaZ('2027-01-09'), korektaZ('2027-03-02', { kierunek: 'zakupy' })]) {
      expect(jedna(f, plik([wS(f)]), [k]).po.wynik).toBe('zgodne');
    }
  });
});

/** Z-092, R-0092-v8: korekta zmniejszająca należy do miesiąca z jej numeru KSeF. */
describe('ocenJpk: korekty', () => {
  const W_DOL = { stawki: ['23'], wDol: true, innaStawka: false };
  type Rejestr = 'sprzedaz' | 'zakupy';
  const pierwotna = (kierunek: Rejestr, o: Partial<FakturaKsef> = {}) => (kierunek === 'zakupy'
    ? zakup(1, { wyst: '2027-01-08', netto: 150_000, vat: 34_500 }, o)
    : faktura(1, { wyst: '2026-12-10', netto: 150_000, vat: 34_500 }, o));
  const korekta = (f: FakturaKsef, o: Partial<FakturaKsef> = {}, d: Partial<Dane> = {}) => faktura(9, { wyst: '2027-01-20', netto: -50_000, vat: -11_500, ...d }, {
    kierunek: f.kierunek, numerDokumentu: 'KOR/9', korekta: true, tresc: tresc(null, { rodzaj: 'KOR' }), korygowaneNumeryKsef: [f.numerKsef], korygujeNieznana: false, zmianaPozycji: W_DOL, ...o,
  });
  interface Uklad { wPliku?: FakturaKsef[]; kontekst?: FakturaKsef[]; miesiac?: number; rok?: number; zmiana?: object }
  function uklad(faktury: FakturaKsef[], { wPliku = [], kontekst = [], miesiac = 1, rok = 2027, zmiana = {} }: Uklad = {}) {
    const p = plik(wPliku.filter((f) => f.kierunek === 'sprzedaz').map((f) => wS(f, f.korekta ? zmiana : {})), wPliku.filter((f) => f.kierunek === 'zakupy').map((f) => wZ(f, f.korekta ? zmiana : {})), miesiac);
    p.naglowek.rok = rok;
    const w = porownajZJpk({ nip: NIP, miesiac: `${rok}-${String(miesiac).padStart(2, '0')}`, faktury, kontekst, rodzaj: 'spolka' }, p);
    if (!w.ok) throw new Error(w.komunikat);
    return w.dopasowanie;
  }
  const wynikKorekty = (d: ReturnType<typeof uklad>, p: Potwierdzenia = PELNE) => ocenJpk(d, p).faktury.find((x) => x.numerDokumentu === 'KOR/9');

  it('sprzedaż: korekta z 20.01.2027 do faktury z 10.12.2026 w pliku za styczeń, za grudzień i jej brak', () => {
    const f = pierwotna('sprzedaz');
    const k = korekta(f);
    const styczen = uklad([f, k], { wPliku: [k] });
    expect(wynikKorekty(styczen, BRAK_POTWIERDZEN)).toMatchObject({ wynik: 'do_sprawdzenia', czekaNa: ['spolka', 'sprzedaz', 'korekty'], ksef: { nettoGr: -50_000, vatGr: -11_500 } });
    expect(wynikKorekty(styczen, { ...PELNE, korekty: false })).toMatchObject({ wynik: 'do_sprawdzenia', czekaNa: ['korekty'] });
    expect(wynikKorekty(styczen)).toMatchObject({ wynik: 'zgodne', powody: [], czekaNa: [] });
    expect(wynikKorekty(uklad([f, k], { wPliku: [f, k], miesiac: 12, rok: 2026 }))).toMatchObject({ wynik: 'blad', tytul: 'błąd: zły miesiąc', miesiac: '2027-01' });
    const brak = uklad([f, k]);
    expect(wynikKorekty(brak, BRAK_POTWIERDZEN)).toMatchObject({ wynik: 'do_sprawdzenia', tytul: 'brak w pliku, do sprawdzenia' });
    expect(wynikKorekty(brak)).toMatchObject({ wynik: 'blad', tytul: 'błąd: brak w pliku' });
    expect(wynikKorekty(uklad([f, k], { wPliku: [k], zmiana: { vatGr: -11_400 } }))).toMatchObject({ wynik: 'niezgodne_kwoty', inneKwoty: true });
  });

  it('zakup odliczony w styczniu i jego korekta: z nią „zgodne”, bez niej błąd, a nie informacja', () => {
    const f = pierwotna('zakupy');
    const k = korekta(f);
    expect(wynikKorekty(uklad([f, k], { wPliku: [f, k] }))).toMatchObject({ wynik: 'zgodne', powody: [] });
    const brak = wynikKorekty(uklad([f, k], { wPliku: [f] }))!;
    expect(brak).toMatchObject({ wynik: 'blad', tytul: 'błąd: brak w pliku' });
    expect(brak.powody).toContain('zmniejszenie odliczonego podatku jest obowiązkowe');
    // W pliku za luty korekty ze stycznia nie wolno wykazać, choć sam zakup wolno by tam odliczyć.
    expect(wynikKorekty(uklad([f, k], { wPliku: [k], miesiac: 2 }))).toMatchObject({ tytul: 'błąd: zły miesiąc', miesiac: '2027-01' });
  });

  it('o miesiącu mówi numer KSeF, a nie dzień wystawienia', () => {
    const f = pierwotna('sprzedaz');
    const k = korekta(f, { numerKsef: nr(9, '2027-02-01') }, { wyst: '2027-01-31' });
    expect(wynikKorekty(uklad([f, k], { wPliku: [k], miesiac: 2 }))).toMatchObject({ wynik: 'zgodne' });
    expect(wynikKorekty(uklad([f, k], { wPliku: [k] }))).toMatchObject({ kod: 'zly_miesiac', miesiac: '2027-02' });
    // Nie ma jej w pliku za styczeń: przed potwierdzeniami do sprawdzenia, po nich to nie różnica.
    expect(wynikKorekty(uklad([f, k]), BRAK_POTWIERDZEN)).toMatchObject({ wynik: 'do_sprawdzenia' });
    expect(ocenJpk(uklad([f, k]), PELNE).pozaMiesiacem).toContainEqual(expect.objectContaining({ numerDokumentu: 'KOR/9', miesiac: '2027-02' }));
  });

  it('poprawiana faktura spoza zakresu odczytu wystarcza, a na listę nie wchodzi', () => {
    const f = pierwotna('sprzedaz', { numerKsef: nr(1, '2026-03-10'), dataWystawienia: '2026-03-10', tresc: tresc('2026-03-10') });
    const k = korekta(f);
    const o = ocenJpk(uklad([k], { wPliku: [k], kontekst: [f] }), PELNE);
    expect(o).toMatchObject({ liczby: { razem: 1, zgodne: 1 }, pozaMiesiacem: [], podsumowanie: '1 z 1 zgodne' });
    const dawna = { ...korekta(f), numerKsef: nr(8, '2026-04-10'), dataWystawienia: '2026-04-10', numerDokumentu: 'KOR/8' };
    expect(wynikKorekty(uklad([k], { wPliku: [k], kontekst: [f, dawna] }))?.powody.join()).toMatch(/ma korektę KOR\/8/);
  });

  /** Obie strony, chyba że przypadek dotyczy jednej. Po potwierdzeniach dalej „do sprawdzenia”, także bez korekty w pliku. */
  type Zmiana = (f: FakturaKsef) => { f?: Partial<FakturaKsef>; k?: Partial<FakturaKsef>; dane?: Partial<Dane>; inne?: FakturaKsef[]; bez?: true; potwierdzenia?: Partial<Potwierdzenia> };
  const OBA: Rejestr[] = ['sprzedaz', 'zakupy'];
  const ZAWSZE: [nazwa: string, zmiana: Zmiana, powod: RegExp, strony?: Rejestr[]][] = [
    ['korekta do zera', () => ({ dane: { netto: -150_000, vat: -34_500 } }), /do zera/],
    ['druga korekta', (f) => ({ inne: [{ ...korekta(f), numerKsef: nr(8, '2027-01-25'), numerDokumentu: 'KOR/8' }] }), /ma korektę KOR\/8/],
    ['korekta kontrahenta, której celu nie znamy', (f) => ({ inne: [{ ...korekta(f), numerKsef: nr(8, '2027-01-25'), numerDokumentu: 'KOR/8', korygowaneNumeryKsef: [], korygujeNieznana: true }] }), /nie wie, której faktury/],
    ['korekta kilku faktur', (f) => ({ k: { korygowaneNumeryKsef: [f.numerKsef, nr(5, '2026-12-01')] } }), /kilka faktur/],
    ['korekta tej faktury i nieznanej', () => ({ k: { korygujeNieznana: true } }), /kilka faktur/],
    ['nieznana faktura pierwotna', () => ({ k: { korygowaneNumeryKsef: [], korygujeNieznana: true } }), /nie zna faktury/],
    ['faktura pierwotna poza odczytem', () => ({ bez: true }), /nie zna faktury/],
    ['faktura pierwotna spoza listy', (f) => ({ f: { tresc: { ...f.tresc!, metodaKasowa: true } } }), /wymaga sprawdzenia: .*metodą kasową/],
    ['faktura pierwotna o nieznanej treści', () => ({ f: { tresc: null } }), /wymaga sprawdzenia: program nie zna treści/],
    ['faktura pierwotna jest wyjątkiem', (f) => ({ potwierdzenia: { wyjatki: [f.numerKsef] } }), /potwierdzenie jej nie dotyczy/],
    ['zmiana stawki', () => ({ k: { zmianaPozycji: { stawki: ['23', '8'], wDol: true, innaStawka: true } } }), /zmienia stawkę/],
    ['stawka, której faktura nie ma', () => ({ k: { zmianaPozycji: { ...W_DOL, stawki: ['8'] } } }), /zmienia stawkę/],
    ['jedna pozycja w górę', () => ({ k: { zmianaPozycji: { ...W_DOL, wDol: false } } }), /nie ma niższego netto i VAT/],
    ['pozycji nie da się porównać', () => ({ k: { zmianaPozycji: null } }), /nie umie porównać pozycji/],
    ['opust do wszystkich dostaw z okresu', () => ({ k: { korektaOkresu: true } }), /wszystkich dostaw z okresu/],
    ['korekta samego VAT', () => ({ dane: { netto: 0 } }), /nie zmniejsza netto i VAT/],
    ['treści korekty nie znamy', () => ({ k: { tresc: null } }), /treści tej korekty/],
    ['korekta zaliczki', () => ({ k: { tresc: tresc(null, { rodzaj: 'KOR_ZAL' }) } }), /korekta zaliczki/],
    ['korekta sprzed dostawy', (f) => ({ f: { tresc: { ...f.tresc!, dostawa: { dzien: '2027-01-25' } } } }), /nie po dniu dostawy/],
    ['korekta z dnia dostawy', (f) => ({ f: { tresc: { ...f.tresc!, dostawa: { dzien: '2027-01-20' } } } }), /nie po dniu dostawy/],
    ['numer KSeF z innego miesiąca niż wystawienie', () => ({ k: { numerKsef: nr(9, '2027-01-02') }, dane: { wyst: '2026-12-31' }, f: { numerKsef: nr(1, '2026-12-08'), dataWystawienia: '2026-12-08', tresc: tresc('2026-12-08') } }), /numer KSeF korekty jest z stycznia 2027/, ['zakupy']],
  ];
  it.each(ZAWSZE.flatMap(([nazwa, zmiana, powod, strony = OBA]) => strony.map((strona) => [nazwa, strona, zmiana, powod] as const)))('zawsze do sprawdzenia: %s (%s)', (_, strona, zmiana, powod) => {
    const z = zmiana(pierwotna(strona));
    const f = pierwotna(strona, z.f);
    const k = korekta(f, z.k, z.dane);
    const faktury = [...(z.bez ? [] : [f]), k, ...(z.inne ?? [])];
    const zakupWPliku = strona === 'zakupy' && !z.bez ? [f] : [];
    for (const wPliku of [[...zakupWPliku, k], zakupWPliku]) {
      const w = wynikKorekty(uklad(faktury, { wPliku }), { ...PELNE, ...z.potwierdzenia })!;
      expect(w).toMatchObject({ wynik: 'do_sprawdzenia', czekaNa: [] });
      expect(w.powody.join('; ')).toMatch(powod);
    }
  });

  it('inna kwota w korekcie zakupu, także za zły miesiąc: do sprawdzenia', () => {
    const f = pierwotna('zakupy');
    const k = korekta(f);
    for (const miesiac of [1, 2]) {
      expect(wynikKorekty(uklad([f, k], { wPliku: [f, k], miesiac, zmiana: { nettoGr: -40_000 } }))).toMatchObject({ wynik: 'do_sprawdzenia', tytul: 'inna kwota, do sprawdzenia', inneKwoty: true });
    }
  });

  it('zakup odliczony w tym pliku częściowo albo jeszcze nieodliczony: korekta do sprawdzenia', () => {
    const f = pierwotna('zakupy');
    const k = korekta(f);
    const d = uklad([f, k], { wPliku: [{ ...f, vatGr: 17_250 }, k] });
    expect(wynikKorekty(d)?.powody.join()).toMatch(/inną kwotę/);
    expect(wynikKorekty(uklad([f, k], { wPliku: [k] }))?.powody.join()).toMatch(/jeszcze nie odliczono/);
  });

  it('zakup odliczony razem z korektą dopiero w lutym: korekta w lutym jest dobra, więc nie „zły miesiąc”', () => {
    const f = pierwotna('zakupy');
    const k = korekta(f);
    const w = wynikKorekty(uklad([f, k], { wPliku: [f, k], miesiac: 2 }))!;
    expect(w).toMatchObject({ wynik: 'do_sprawdzenia', powody: ['poprawiany zakup odliczono dopiero w tym pliku, po miesiącu przesłania korekty'] });
  });

  it.each(['faktury', 'kontekst'] as const)('poprawiany zakup jest w pliku bez numeru KSeF (%s): do sprawdzenia', (gdzie) => {
    const f = pierwotna('zakupy', { numerKsef: nr(1, '2026-12-28'), dataWystawienia: '2026-12-28', tresc: tresc('2026-12-28') });
    const k = korekta(f);
    const p = plik([], [wZ(k), wZ(f, { oznaczenie: { rodzaj: 'BFK' }, vatGr: 17_250 })]);
    const w = porownajZJpk({ nip: NIP, miesiac: '2027-01', rodzaj: 'spolka', faktury: gdzie === 'faktury' ? [f, k] : [k], kontekst: gdzie === 'kontekst' ? [f] : [] }, p);
    if (!w.ok) throw new Error(w.komunikat);
    expect(wynikKorekty(w.dopasowanie)).toMatchObject({ wynik: 'do_sprawdzenia', powody: [expect.stringContaining('tym samym numerem dokumentu')] });
  });

  it('korekta wskazana jako wyjątek i wiersz z oznaczeniem: do sprawdzenia, a faktura pierwotna ma wynik jak w Z-088', () => {
    const f = pierwotna('zakupy');
    const k = korekta(f);
    const d = uklad([f, k], { wPliku: [f, k] });
    expect(wynikKorekty(d, { ...PELNE, wyjatki: [k.numerKsef] })).toMatchObject({ wynik: 'do_sprawdzenia', powody: ['biuro wskazało, że potwierdzenie nie dotyczy tej faktury'] });
    expect(wynikKorekty(uklad([f, k], { wPliku: [f, k], zmiana: { typDokumentu: 'WEW' } }))?.wynik).toBe('do_sprawdzenia');
    expect(ocenJpk(d, PELNE).faktury.find((x) => x.numerKsef === f.numerKsef)).toMatchObject({ wynik: 'do_sprawdzenia', powody: ['ta faktura ma korektę KOR/9 z 20.01.2027'] });
    // Bez korekt o korekty nikt nie pyta, a zwykłe faktury ich potwierdzenia nie potrzebują.
    expect(ocenJpk(uklad([f], { wPliku: [f] }), { ...PELNE, korekty: false })).toMatchObject({ liczby: { zgodne: 1 }, brakujePotwierdzen: [] });
  });

  it('kopie tej samej korekty: opust za okres, o którym wie tylko jedna z nich, zostaje, bez względu na kolejność (Z-164)', () => {
    const f = pierwotna('sprzedaz');
    const k = korekta(f);
    const zaOkres = { ...k, korektaOkresu: true };
    expect(wynikKorekty(uklad([f, k, { ...k }], { wPliku: [k] }))?.wynik).toBe('zgodne');
    for (const kopie of [[k, zaOkres], [zaOkres, k]]) {
      expect(wynikKorekty(uklad([f, ...kopie], { wPliku: [k] }))).toMatchObject({ wynik: 'do_sprawdzenia', powody: [expect.stringContaining('wszystkich dostaw z okresu')] });
    }
  });

  it('kopie tej samej korekty: różne pozycje to pozycje nieznane', () => {
    const f = pierwotna('sprzedaz');
    const k = korekta(f);
    expect(wynikKorekty(uklad([f, k, { ...k, zmianaPozycji: null }], { wPliku: [k] }))?.wynik).toBe('zgodne');
    expect(wynikKorekty(uklad([f, k, { ...k, zmianaPozycji: { ...W_DOL, wDol: false } }], { wPliku: [k] }))?.powody.join()).toMatch(/nie umie porównać/);
  });
});

describe('ocenJpk: faktury z innego miesiąca', () => {
  it('faktura z 3.02 za dostawę z 30.01: brak w styczniu to błąd, brak w lutym to nie różnica', () => {
    const f = faktura(1, { wyst: '2027-02-03', dostawa: '2027-01-30' });
    expect(jedna(f, plik()).po.kod).toBe('brak_w_pliku');
    const d = dopasuj([f], plik([], [], 2));
    const luty = ocenJpk(d, PELNE);
    expect(luty.faktury).toEqual([]);
    expect(luty.pozaMiesiacem).toMatchObject([{ numerKsef: f.numerKsef, miesiac: '2027-01' }]);
    expect(luty.pozaMiesiacem[0].tekst).toContain('stycznia 2027 r.');
    // Przy metodzie kasowej albo najmie mogłaby należeć do lutego, a wyklucza to dopiero biuro.
    for (const p of [BRAK_POTWIERDZEN, { ...PELNE, spolka: false }, { ...PELNE, sprzedaz: false }]) {
      expect(ocenJpk(d, p)).toMatchObject({ faktury: [{ wynik: 'do_sprawdzenia', tytul: 'brak w pliku, do sprawdzenia' }], pozaMiesiacem: [] });
    }
    // Żadna data nie jest z miesiąca pliku: nie różnica, a miesiąc program podaje dopiero po potwierdzeniu.
    const g = dopasuj([faktura(1, { wyst: '2026-12-10' })], plik());
    expect([BRAK_POTWIERDZEN, PELNE].map((p) => ocenJpk(g, p).pozaMiesiacem.map((x) => x.miesiac))).toEqual([[null], ['2026-12']]);
  });

  it('bez dnia dostawy na fakturze miesiąc zna dopiero biuro: przed potwierdzeniem do sprawdzenia', () => {
    const f = faktura(1, { wyst: '2027-02-05', dostawa: null });
    const d = dopasuj([f], plik());
    for (const p of [BRAK_POTWIERDZEN, { ...PELNE, sprzedaz: false }]) {
      const o = ocenJpk(d, p);
      expect(o.faktury).toMatchObject([{ wynik: 'do_sprawdzenia', tytul: 'brak w pliku, do sprawdzenia' }]);
      expect(o.brakujePotwierdzen).toContain('sprzedaz');
    }
    const po = ocenJpk(d, PELNE);
    expect(po.faktury).toEqual([]);
    expect(po.pozaMiesiacem).toMatchObject([{ miesiac: '2027-02', tekst: 'na fakturze nie ma dnia dostawy, a według dnia wystawienia (05.02.2027) należy do lutego 2027 r.' }]);
    // Przy działalności nikt tego nie potwierdza, więc program mówi wprost, że miesiąca nie zna.
    expect(ocenJpk(dopasuj([f], plik(), 'dzialalnosc')).pozaMiesiacem).toMatchObject([{ miesiac: null, tekst: expect.stringContaining('nie ma dnia dostawy') }]);
  });

  it('granice listy: wystawienie 15. dnia i stawki 8 i 5 %', () => {
    const f = faktura(1, { wyst: '2027-01-15', dostawa: '2026-12-31' }, {});
    expect(jedna(f, plik([wS(f)])).po.kod).toBe('zly_miesiac');
    const g = S(T({ stawki: ['8', '5'] }));
    expect(jedna(g, plik([wS(g)])).po.wynik).toBe('zgodne');
  });

  it('powtórzony wiersz z dobrą kwotą nie jest inną kwotą, a rozbity ma sumę', () => {
    const f = S();
    expect(jedna(f, plik([wS(f), wS(f)])).po).toMatchObject({ tytul: 'do sprawdzenia', inneKwoty: false, plik: { nettoGr: 100_000, vatGr: 23_000 } });
    expect(jedna(f, plik([wS(f, { nettoGr: 1, vatGr: 0 }), wS(f, { nettoGr: 2, vatGr: 0 })])).po).toMatchObject({ inneKwoty: true, plik: { nettoGr: 3, vatGr: 0 } });
  });

  it('zakup z grudnia, którego nie ma w pliku za styczeń, nie jest różnicą, także z nieznaną treścią', () => {
    for (const f of [zakup(1, { wyst: '2026-12-10' }), zakup(1, { wyst: '2026-12-10' }, { tresc: null })]) {
      const o = ocenJpk(dopasuj([f], plik()), PELNE);
      expect([o.faktury.length, o.pozaMiesiacem.length]).toEqual([0, 1]);
    }
  });

  it('sprzedaż z grudnia spoza listy: gdy miesiąc zależy od zapłaty, treści albo okresu, zostaje do sprawdzenia', () => {
    const z = (o: Partial<TrescFaktury> | null) => ocenJpk(dopasuj([faktura(1, { wyst: '2026-12-10' }, { tresc: o && tresc('2026-12-10', o) })], plik()), PELNE);
    for (const o of [null, { metodaKasowa: true }, { rodzaj: 'ZAL' }, { dostawa: 'niejasna' as const }]) expect(z(o).faktury).toMatchObject([{ wynik: 'do_sprawdzenia', kod: 'brak_w_pliku' }]);
    // Wszystkie daty w grudniu, a waluta miesiąca nie zmienia: nie różnica, ale i nie cisza.
    expect(z({ waluta: 'EUR' })).toMatchObject({ faktury: [], pozaMiesiacem: [{ miesiac: null }] });
    // Dostawa w grudniu, wystawienie w styczniu: któryś z tych miesięcy, więc do sprawdzenia.
    const naPrzelomie = faktura(2, { wyst: '2027-01-08', dostawa: '2026-12-28' }, {});
    expect(ocenJpk(dopasuj([{ ...naPrzelomie, tresc: { ...naPrzelomie.tresc!, stawki: ['0'] } }], plik()), PELNE).faktury).toHaveLength(1);
  });

  it('korekta spoza miesiąca pliku nie jest różnicą, a z numerem z tego miesiąca jest', () => {
    const ocen = (k: FakturaKsef) => ocenJpk(dopasuj([k], plik()), PELNE);
    expect(ocen(korektaZ('2027-03-02')).faktury).toEqual([]);
    expect(ocen(faktura(9, { wyst: '2026-12-31', ksef: '2027-01-02' }, { korekta: true })).faktury).toHaveLength(1);
  });

  it('faktura z innego miesiąca wpisana w pliku bez numeru KSeF: do sprawdzenia', () => {
    const f = zakup(1, { wyst: '2026-12-10' });
    expect(ocenJpk(dopasuj([f], plik([], [wZ(f, bezNumeru('BFK'))])), PELNE).faktury).toMatchObject([{ wynik: 'do_sprawdzenia' }]);
  });
});

describe('ocenJpk: potwierdzenia', () => {
  const s = faktura(1, { wyst: '2027-01-10' });
  const s2 = faktura(2, { wyst: '2027-01-11' });
  const z = zakup(3, { wyst: '2027-01-12' });
  const d = dopasuj([s, s2, z], plik([wS(s), wS(s2)], [wZ(z)]));
  const wyniki = (p: Potwierdzenia) => Object.fromEntries(ocenJpk(d, p).faktury.map((f) => [f.numerDokumentu, f.wynik]));

  it('wyjątek zostaje do sprawdzenia, także zapisany z kreską, a reszta ma swój wynik', () => {
    const zKreska = s.numerKsef.replace(/-([0-9A-F]{6})([0-9A-F]{6})-/, '-$1-$2-');
    for (const wyjatek of [s.numerKsef, zKreska]) {
      expect(wyniki({ ...PELNE, wyjatki: [wyjatek] })).toEqual({ 'FV/1': 'do_sprawdzenia', 'FV/2': 'zgodne', 'Z/3': 'zgodne' });
    }
    const grudzien = faktura(4, { wyst: '2026-12-10' });
    expect(ocenJpk(dopasuj([grudzien], plik()), { ...PELNE, wyjatki: [grudzien.numerKsef] }).faktury).toMatchObject([{ wynik: 'do_sprawdzenia' }]);
  });

  it('każda grupa działa na swój rejestr, a o spółce na oba; zmiana liczy się z tych samych danych', () => {
    const kopia = JSON.parse(JSON.stringify(d)) as typeof d;
    expect(wyniki({ ...PELNE, zakupy: false })).toEqual({ 'FV/1': 'zgodne', 'FV/2': 'zgodne', 'Z/3': 'do_sprawdzenia' });
    expect(wyniki({ ...PELNE, sprzedaz: false })).toEqual({ 'FV/1': 'do_sprawdzenia', 'FV/2': 'do_sprawdzenia', 'Z/3': 'zgodne' });
    expect(new Set(Object.values(wyniki({ ...PELNE, spolka: false })))).toEqual(new Set(['do_sprawdzenia']));
    expect(ocenJpk(d, { ...PELNE, zakupy: false }).brakujePotwierdzen).toEqual(['zakupy']);
    expect(ocenJpk(d).brakujePotwierdzen).toEqual(['spolka', 'sprzedaz', 'zakupy']);
    expect(ocenJpk(d, PELNE).brakujePotwierdzen).toEqual([]);
    // Ekran dostaje dopasowanie jako JSON i liczy z niego to samo.
    expect(d).toEqual(kopia);
    expect(ocenJpk(kopia, PELNE)).toEqual(ocenJpk(d, PELNE));
  });
});

describe('ocenJpk: 87 faktur i podsumowanie', () => {
  const faktury = Array.from({ length: 87 }, (_, i) => (i < 50 ? faktura : zakup)(i + 1, { wyst: '2027-01-10', netto: 10_000 + i }));
  const bez = (n: number) => dopasuj(faktury, plik(
    faktury.slice(n, 50).map((f) => wS(f)), faktury.slice(50).map((f) => wZ(f)),
  ));

  it.each([
    [0, '87 z 87 zgodne'],
    [1, '86 z 87 zgodne; jednej faktury z KSeF nie ma w pliku'],
    [2, '85 z 87 zgodne; 2 faktur z KSeF nie ma w pliku'],
    [5, '82 z 87 zgodne; 5 faktur z KSeF nie ma w pliku'],
    [22, '65 z 87 zgodne; 22 faktur z KSeF nie ma w pliku'],
  ])('bez %i faktur sprzedaży', (n, zdanie) => {
    const przed = ocenJpk(bez(n));
    expect(przed.liczby).toMatchObject({ razem: 87, zgodne: 0, brakWPliku: 0, doSprawdzenia: 87 });
    expect(przed.podsumowanie).toBe('0 z 87 zgodne; 87 faktur do sprawdzenia');
    expect(przed.faktury.filter((f) => f.kod === 'brak_w_pliku').map((f) => [f.numerKsef, f.wynik])).toEqual(faktury.slice(0, n).map((f) => [f.numerKsef, 'do_sprawdzenia']));
    const po = ocenJpk(bez(n), PELNE);
    expect(po.podsumowanie).toBe(zdanie);
    expect(po.faktury.filter((f) => f.kod === 'brak_w_pliku').map((f) => f.numerKsef)).toEqual(faktury.slice(0, n).map((f) => f.numerKsef));
  });

  it.each([
    [1, 'jedna faktura jest w pliku za zły miesiąc; jedna faktura jest odliczona za wcześnie; jedna faktura ma niezgodne kwoty; jedna informacja; jedna faktura do sprawdzenia; jeden wiersz pliku do sprawdzenia'],
    [2, '2 faktury są w pliku za zły miesiąc; 2 faktury są odliczone za wcześnie; 2 faktury mają niezgodne kwoty; 2 informacje; 2 faktury do sprawdzenia; 2 wiersze pliku do sprawdzenia'],
    [5, '5 faktur jest w pliku za zły miesiąc; 5 faktur jest odliczonych za wcześnie; 5 faktur ma niezgodne kwoty; 5 informacji; 5 faktur do sprawdzenia; 5 wierszy pliku do sprawdzenia'],
    [22, '22 faktury są w pliku za zły miesiąc; 22 faktury są odliczone za wcześnie; 22 faktury mają niezgodne kwoty; 22 informacje; 22 faktury do sprawdzenia; 22 wiersze pliku do sprawdzenia'],
  ])('odmiana pozostałych części przy %i', (n, zdanie) => {
    expect(zdanieOceny({ razem: 150, zgodne: 3, brakWPliku: 0, zlyMiesiac: n, zaWczesnie: n, niezgodneKwoty: n, informacje: n, doSprawdzenia: n, wierszeDoSprawdzenia: n })).toBe(`3 z 150 zgodne; ${zdanie}`);
  });

  it('bez faktur', () => {
    expect(ocenJpk(dopasuj([], plik()), PELNE).podsumowanie).toBe('Nie ma faktur z KSeF do porównania');
  });
});

describe('ocenJpk: działalność i firma o nieznanym rodzaju mają samo dopasowanie', () => {
  it.each(['dzialalnosc', null] as const)('%s', (rodzaj) => {
    const [ta, brak, inna, grudzien] = [faktura(1, { wyst: '2027-01-10' }), faktura(2, { wyst: '2027-01-11' }), zakup(3, { wyst: '2027-01-12' }), faktura(4, { wyst: '2027-01-04', dostawa: '2026-12-31' })];
    const d = dopasuj([ta, brak, inna, grudzien], plik([wS(ta), wS(grudzien)], [wZ(inna, { vatGr: 1 })]), rodzaj);
    for (const p of [BRAK_POTWIERDZEN, PELNE]) {
      const o = ocenJpk(d, p);
      expect(o).toMatchObject({ tryb: 'dopasowanie', brakujePotwierdzen: [], liczby: { razem: 4, zgodne: 0, brakWPliku: 0, tejSamejKwoty: 2, doSprawdzenia: 2 } });
      expect(o.faktury.filter((f) => f.wynik !== null).map((f) => [f.numerDokumentu, f.wynik, f.tytul])).toEqual([
        ['FV/2', 'do_sprawdzenia', 'brak w pliku, do sprawdzenia'], ['Z/3', 'do_sprawdzenia', 'inna kwota, do sprawdzenia'],
      ]);
      expect(o.faktury.every((f) => f.czekaNa.length === 0)).toBe(true);
      expect(o.podsumowanie).toBe('Bez różnic: 2 z 4; 2 faktury do sprawdzenia');
    }
  });
});

/** Z-158, R-0110-v1: wiersz łączy się z fakturą po numerze KSeF, więc numer faktury trzeba porównać osobno. */
describe('ocenJpk: numer faktury w pliku', () => {
  const NA_FAKTURZE = { numerDokumentu: 'FV/12/2027' };
  const wiersz = (f: FakturaKsef, numerDokumentu: string, o: { nettoGr?: number; vatGr?: number } = {}) =>
    (f.kierunek === 'sprzedaz' ? plik([wS(f, { numerDokumentu, ...o })]) : plik([], [wZ(f, { numerDokumentu, ...o })]));
  const REJESTRY = [['sprzedaż', S(NA_FAKTURZE)], ['zakupy', Z(NA_FAKTURZE)]] as const;
  const dzialalnosc = (f: FakturaKsef, p: PlikJpkV7m) => ocenJpk(dopasuj([f], p, 'dzialalnosc')).faktury[0];

  describe.each(REJESTRY)('%s', (_, f) => {
    it.each(['FV/21/2027', 'FV 12/2027', 'FV12/2027', 'FV/12/2027/A', 'FV-12-2027', 'BRAK'])('„%s”: do sprawdzenia z oboma numerami i z tym, co zrobić', (numer) => {
      const { przed, po, calosc } = jedna(f, wiersz(f, numer));
      expect(po).toMatchObject({ wynik: 'do_sprawdzenia', kod: 'do_sprawdzenia', tytul: 'do sprawdzenia', czekaNa: [], inneKwoty: false });
      expect(po.powody).toEqual([
        `numer faktury w pliku to „${numer}”, a na fakturze „FV/12/2027”: przed wysłaniem pliku popraw go w programie biura, a po wysłaniu popraw samą ewidencję, w 14 dni od stwierdzenia błędu`,
      ]);
      expect(calosc.liczby).toMatchObject({ razem: 1, zgodne: 0, doSprawdzenia: 1 });
      // Potwierdzenia mogą jeszcze pokazać zły miesiąc, więc ekran dalej o nie pyta, a numery widać od razu.
      expect(przed.czekaNa).toEqual(['spolka', f.kierunek]);
      expect(przed.powody).toEqual([expect.stringContaining('czeka na potwierdzenie'), po.powody[0]]);
      expect(dzialalnosc(f, wiersz(f, numer))).toMatchObject({ wynik: 'do_sprawdzenia', tytul: 'do sprawdzenia', powody: po.powody });
    });

    it.each(['FV/12/2027', 'fv/12/2027', '  FV/12/2027 '])('„%s” to ten sam numer', (numer) => {
      expect(jedna(f, wiersz(f, numer)).po).toMatchObject({ wynik: 'zgodne', powody: [] });
      expect(dzialalnosc(f, wiersz(f, numer))).toMatchObject({ wynik: null, tytul: 'ta sama kwota', powody: [] });
    });

    it('podwójna spacja w środku to dalej ten sam numer, a brak spacji już nie', () => {
      const zeSpacja = { ...f, numerDokumentu: 'FV 12/2027' };
      expect(jedna(zeSpacja, wiersz(zeSpacja, 'fv  12/2027')).po.wynik).toBe('zgodne');
      expect(jedna(zeSpacja, wiersz(zeSpacja, 'FV12/2027')).po.wynik).toBe('do_sprawdzenia');
    });

    it.each([null, '', ' '])('numeru faktury program nie zna (%o): wynik jak bez porównania', (numerDokumentu) => {
      const bez = { ...f, numerDokumentu };
      expect(jedna(bez, wiersz(bez, 'FV/21/2027')).po).toMatchObject({ wynik: 'zgodne', powody: [] });
      expect(dzialalnosc(bez, wiersz(bez, 'FV/21/2027'))).toMatchObject({ wynik: null, powody: [] });
    });

    it('dawny zapis numeru z importu („&#47;”) to ten sam numer, a inny numer dalej widać', () => {
      const dawny = { ...f, numerDokumentu: 'FV&#47;12/2027' };
      for (const numer of ['FV/12/2027', 'FV&#47;12/2027']) expect(jedna(dawny, wiersz(dawny, numer)).po.wynik).toBe('zgodne');
      expect(jedna(dawny, wiersz(dawny, 'FV/21/2027')).po.wynik).toBe('do_sprawdzenia');
    });
  });

  it.each([
    ['zły miesiąc', faktura(1, { wyst: '2027-01-05', dostawa: '2026-12-31' }, NA_FAKTURZE), {}, { wynik: 'blad', kod: 'zly_miesiac', tytul: 'błąd: zły miesiąc', miesiac: '2026-12' }],
    ['odliczone za wcześnie', zakup(1, { wyst: '2027-02-10' }, NA_FAKTURZE), {}, { wynik: 'blad', kod: 'za_wczesnie' }],
    ['inna kwota sprzedaży', S(NA_FAKTURZE), { nettoGr: 1 }, { wynik: 'niezgodne_kwoty', kod: 'niezgodne_kwoty', inneKwoty: true }],
    ['wyższy VAT w zakupach', Z(NA_FAKTURZE), { vatGr: 23_001 }, { wynik: 'niezgodne_kwoty', kod: 'niezgodne_kwoty', inneKwoty: true }],
    ['do sprawdzenia z innego powodu', S({ ...NA_FAKTURZE, ...T({ waluta: 'EUR' }) }), {}, { wynik: 'do_sprawdzenia', kod: 'do_sprawdzenia' }],
  ] as const)('%s zostaje i dostaje dodatkowy powód', (_, f, kwoty, oczekiwany) => {
    const [ten, inny] = ['FV/12/2027', 'FV/21/2027'].map((numer) => jedna(f, wiersz(f, numer, kwoty)).po);
    expect(ten).toMatchObject(oczekiwany);
    expect(inny).toMatchObject(oczekiwany);
    expect(ten.powody.length).toBeGreaterThan(0);
    expect(inny.powody).toEqual([...ten.powody, expect.stringContaining('„FV/21/2027”')]);
  });

  it('niższy VAT w zakupach to sama informacja, ale z innym numerem trzeba ją sprawdzić', () => {
    const f = Z(NA_FAKTURZE);
    expect(jedna(f, wiersz(f, 'FV/12/2027', { vatGr: 1 })).po.wynik).toBe('informacja');
    const po = jedna(f, wiersz(f, 'FV/21/2027', { vatGr: 1 })).po;
    expect(po).toMatchObject({ wynik: 'do_sprawdzenia', inneKwoty: true });
    expect(po.powody).toEqual([expect.stringContaining('VAT w pliku jest niższy'), expect.stringContaining('„FV/21/2027”')]);
  });

  it('działalność: inna kwota i inny numer to dwa powody', () => {
    const f = S(NA_FAKTURZE);
    expect(dzialalnosc(f, wiersz(f, 'FV/21/2027', { nettoGr: 1 }))).toMatchObject({
      wynik: 'do_sprawdzenia', kod: 'niezgodne_kwoty', powody: ['kwoty w pliku są inne niż na fakturze', expect.stringContaining('„FV/21/2027”')],
    });
  });

  it('dwa wiersze tej samej faktury: powód podaje tylko inne numery, każdy raz', () => {
    const f = S(NA_FAKTURZE);
    const po = jedna(f, plik([wS(f), wS(f, { numerDokumentu: 'FV/21/2027' }), wS(f, { numerDokumentu: 'fv/21/2027' })])).po;
    expect(po.powody.filter((p) => p.startsWith('numer faktury'))).toEqual([expect.stringContaining('w pliku to „FV/21/2027”, a na fakturze')]);
  });
});

describe('dopasowanie: ta sama faktura dwa razy w bazie', () => {
  it('znana treść jednej kopii wystarcza, dwie różne to treść nieznana', () => {
    const f = S();
    expect(jedna(f, plik([wS(f)]), [{ ...f, tresc: null }]).po.wynik).toBe('zgodne');
    for (const kopia of [{ tresc: tresc('2026-12-31') }, { tresc: null, dataWystawienia: '2027-01-11' }]) {
      expect(jedna(f, plik([wS(f)]), [{ ...f, ...kopia }]).po.powody.join()).toMatch(/nie zna treści/);
    }
  });
});

describe('liczbaFakturMiesiaca (Z-037)', () => {
  const ile = (faktury: FakturaKsef[], rodzaj: 'spolka' | 'dzialalnosc' | null = 'spolka') => liczbaFakturMiesiaca({ nip: NIP, miesiac: '2027-01', faktury, rodzaj });

  it('liczy sprzedaż po dniu dostawy, a zakupy po miesiącu numeru KSeF', () => {
    expect(ile([
      faktura(1, { wyst: '2027-01-14' }), faktura(2, { wyst: '2027-02-10', dostawa: '2027-01-31' }), faktura(3, { wyst: '2027-01-02', dostawa: '2026-12-30' }),
      zakup(4, { wyst: '2027-01-30' }), zakup(5, { wyst: '2027-01-31', ksef: '2027-02-01' }),
    ])).toBe(3);
  });

  it('faktura z początku następnego miesiąca bez dnia dostawy nie udaje faktury, która doszła', () => {
    for (const rodzaj of ['spolka', 'dzialalnosc', null] as const) expect(ile([faktura(1, { wyst: '2027-01-14' }), faktura(2, { wyst: '2027-02-05', dostawa: null })], rodzaj)).toBe(1);
  });

  it('dawna faktura znaleziona tylko po numerze z pliku nie zmienia liczby, więc bez pliku wychodzi tyle samo', () => {
    const miesiac = [faktura(1, { wyst: '2027-01-14' }), zakup(2, { wyst: '2027-01-14' })];
    const zPliku = [faktura(3, { wyst: '2026-03-01' }, { tresc: null }), zakup(4, { wyst: '2026-10-05' }), zakup(5, { wyst: '2027-01-10' }, { numerKsef: 'NIECZYTELNY' })];
    expect(ile([...miesiac, ...zPliku])).toBe(ile(miesiac));
    expect(ile(miesiac)).toBe(2);
  });

  it('korekta należy do miesiąca swojego numeru KSeF, bez względu na to, czy odczyt znalazł poprawianą fakturę', () => {
    const f = faktura(1, { wyst: '2026-10-10' });
    const korekta = faktura(9, { wyst: '2027-01-31', ksef: '2027-02-01', netto: -50_000, vat: -11_500 }, {
      korekta: true, tresc: tresc(null, { rodzaj: 'KOR' }), korygowaneNumeryKsef: [f.numerKsef], korygujeNieznana: false, zmianaPozycji: { stawki: ['23'], wDol: true, innaStawka: false },
    });
    const wMiesiacu = (miesiac: string, faktury: FakturaKsef[], kontekst: FakturaKsef[]) => liczbaFakturMiesiaca({ nip: NIP, miesiac, faktury, kontekst, rodzaj: 'spolka' });
    // Z pliku poprawiana faktura trafia do `faktury`, bez pliku do `kontekst`. Liczba ma być ta sama.
    for (const [faktury, kontekst] of [[[korekta], [f]], [[korekta, f], []], [[korekta], []]]) {
      expect([wMiesiacu('2027-01', faktury!, kontekst!), wMiesiacu('2027-02', faktury!, kontekst!)]).toEqual([0, 1]);
    }
  });

  it('faktura o nieznanej treści z tego miesiąca się liczy, kopia tego samego numeru tylko raz, a firma bez faktur ma zero', () => {
    expect(ile([faktura(1, { wyst: '2027-01-14' }, { tresc: null }), faktura(1, { wyst: '2027-01-14' }, { tresc: null })])).toBe(1);
    expect(liczbaFakturMiesiaca({ nip: null, miesiac: '2027-01', faktury: [] })).toBe(0);
  });
});
