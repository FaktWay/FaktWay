import { describe, expect, it } from 'vitest';

import { porownajZJpk, type FakturaKsef, type TrescFaktury } from '@/lib/biuro/kontrola-jpk';
import { BRAK_POTWIERDZEN, liczbaFakturMiesiaca, ocenJpk, zdanieOceny, type Potwierdzenia } from '@/lib/biuro/ocena-jpk';
import type { PlikJpkV7m, WierszSprzedazyJpkV7m, WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';

/** Z-088, reguła R-0092-v8: ocena faktur spółki z plikiem JPK_V7M za styczeń 2027 r. Dane zmyślone. */
const NIP = '1234567890';
const KLIENT = '5252241585';
const nr = (n: number, dzien: string) => `${NIP}-${dzien.replaceAll('-', '')}-010000${n.toString(16).toUpperCase().padStart(6, '0')}-AB`;
const PELNE: Potwierdzenia = { spolka: true, sprzedaz: true, zakupy: true, wyjatki: [] };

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
      expect(o.podsumowanie).toBe('W pliku z tą samą kwotą: 2 z 4; 2 faktury do sprawdzenia');
    }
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

  it('faktura o nieznanej treści z tego miesiąca się liczy, kopia tego samego numeru tylko raz, a firma bez faktur ma zero', () => {
    expect(ile([faktura(1, { wyst: '2027-01-14' }, { tresc: null }), faktura(1, { wyst: '2027-01-14' }, { tresc: null })])).toBe(1);
    expect(liczbaFakturMiesiaca({ nip: null, miesiac: '2027-01', faktury: [] })).toBe(0);
  });
});
