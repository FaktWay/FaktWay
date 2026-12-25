import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { porownajZJpk, zdaniePodsumowania, type FakturaKsef, type FakturyFirmy, type PorownanieJpk } from '@/lib/biuro/kontrola-jpk';
import { parseJpkV7mXml, type PlikJpkV7m, type WierszSprzedazyJpkV7m, type WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';

/** Z-024: porównanie faktur firmy z KSeF z odczytanym plikiem JPK_V7M. Dane zmyślone. */
const NIP = '1234567890';
const MIESIAC = '2026-11';
const hex = (n: number) => n.toString(16).toUpperCase().padStart(6, '0');
const nr = (n: number, dzien = '20261110') => `${NIP}-${dzien}-010000${hex(n)}-AB`;
/** Drugi dozwolony zapis tego samego numeru: z dodatkową kreską. */
const zKreska = (numer: string) => numer.replace(/-([0-9A-F]{6})([0-9A-F]{6})-/, '-$1-$2-');

const faktura = (n: number, o: Partial<FakturaKsef> = {}): FakturaKsef => ({
  kierunek: 'sprzedaz', numerKsef: nr(n), numerDokumentu: `FV/${n}`, kontrahent: 'Klient Testowy', nipKontrahenta: '5252241585',
  dataWystawienia: '2026-11-10', dataSprzedazy: null, nettoGr: 10_000 + n, vatGr: 2_300, ...o,
});
const zakup = (n: number, o: Partial<FakturaKsef> = {}) => faktura(n, { kierunek: 'zakupy', numerDokumentu: `Z/${n}`, ...o });

const wspolne = (f: FakturaKsef, lp: number) => ({
  lp, numerDokumentu: f.numerDokumentu ?? 'BRAK', nipKontrahenta: f.nipKontrahenta, numerKontrahenta: f.nipKontrahenta, krajKontrahenta: null,
  dataWystawienia: f.dataWystawienia, oznaczenie: { rodzaj: 'numer' as const, numer: f.numerKsef },
  nettoGr: f.nettoGr ?? 0, vatGr: f.vatGr ?? 0, marzaBruttoGr: 0,
});
const wierszS = (f: FakturaKsef, o: Partial<WierszSprzedazyJpkV7m> = {}): WierszSprzedazyJpkV7m => ({ ...wspolne(f, 1), typDokumentu: null, dataSprzedazy: null, ...o });
const wierszZ = (f: FakturaKsef, o: Partial<WierszZakupuJpkV7m> = {}): WierszZakupuJpkV7m => ({ ...wspolne(f, 1), typDokumentu: null, dataWplywu: null, ...o });
const plik = (sprzedaz: WierszSprzedazyJpkV7m[], zakupy: WierszZakupuJpkV7m[] = [], naglowek: Partial<PlikJpkV7m['naglowek']> = {}): PlikJpkV7m => ({
  naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: NIP, rok: 2026, miesiac: 11, cel: 'zlozenie', ...naglowek },
  sprzedaz: sprzedaz.map((w, i) => ({ ...w, lp: i + 1 })), zakupy: zakupy.map((w, i) => ({ ...w, lp: i + 1 })),
});
const firma = (faktury: FakturaKsef[], o: Partial<FakturyFirmy> = {}): FakturyFirmy => ({ nip: NIP, miesiac: MIESIAC, faktury, ...o });

function porownaj(faktury: FakturaKsef[], p: PlikJpkV7m): PorownanieJpk {
  const wynik = porownajZJpk(firma(faktury), p);
  if (!wynik.ok) throw new Error(wynik.komunikat);
  return wynik;
}
const skrot = (w: PorownanieJpk) => w.roznice.map((r) => [r.rodzaj, r.poziom, r.uwaga]);

describe('porownajZJpk: 87 faktur', () => {
  const faktury = [...Array.from({ length: 50 }, (_, i) => faktura(i + 1)), ...Array.from({ length: 37 }, (_, i) => zakup(i + 51))];
  const wiersze = (bez?: string) => plik(
    faktury.filter((f) => f.kierunek === 'sprzedaz' && f.numerKsef !== bez).map((f) => wierszS(f)),
    faktury.filter((f) => f.kierunek === 'zakupy' && f.numerKsef !== bez).map((f) => wierszZ(f)),
  );

  it('plik bez jednej faktury: 86 zgodnych i jeden błąd z numerem', () => {
    const w = porownaj(faktury, wiersze(nr(60)));
    expect(w.liczby).toMatchObject({ razem: 87, zgodne: 86, brakWPliku: 1 });
    expect(w.roznice).toHaveLength(1);
    expect(w.roznice[0]).toMatchObject({
      rodzaj: 'brak_w_pliku', poziom: 'blad', uwaga: null, rejestr: 'zakupy', numerKsef: nr(60), numerDokumentu: 'Z/60',
      kontrahent: 'Klient Testowy', ksef: { nettoGr: 10_060, vatGr: 2_300 }, plik: null,
    });
    expect(w.podsumowanie).toBe('86 z 87 zgodne; jednej faktury z KSeF nie ma w rejestrze');
  });

  it('pełny plik: bez różnic', () => {
    const w = porownaj(faktury, wiersze());
    expect(w.roznice).toEqual([]);
    expect(w.podsumowanie).toBe('87 z 87 zgodne; wszystkie faktury z tego miesiąca są w rejestrze');
  });
});

describe('porownajZJpk: rodzaje różnic', () => {
  it('dwa_razy: ten sam numer w dwóch wierszach, także w dwóch zapisach', () => {
    const f = faktura(1);
    const w = porownaj([f], plik([wierszS(f), wierszS(f, { oznaczenie: { rodzaj: 'numer', numer: zKreska(f.numerKsef) } })]));
    expect(skrot(w)).toEqual([['dwa_razy', 'blad', null]]);
    expect(w.roznice[0].wiersze).toEqual([1, 2]);
    expect(w.podsumowanie).toBe('0 z 1 zgodne; jedna faktura jest w rejestrze więcej niż raz');
  });

  it.each([
    ['netto', { nettoGr: 20_000 }],
    ['VAT', { vatGr: 4_600 }],
    ['znak', { nettoGr: -10_001, vatGr: -2_300 }],
  ])('inna_kwota: %s, z obiema kwotami', (_, zmiana) => {
    const f = faktura(1);
    const w = porownaj([f], plik([wierszS(f, zmiana)]));
    expect(skrot(w)).toEqual([['inna_kwota', 'blad', null]]);
    expect(w.roznice[0]).toMatchObject({ ksef: { nettoGr: 10_001, vatGr: 2_300 }, plik: { nettoGr: 10_001, vatGr: 2_300, ...zmiana } });
    expect(w.podsumowanie).toBe('0 z 1 zgodne; jedna faktura ma inną kwotę');
  });

  it('brak_w_ksef: wiersz z numerem, którego firma nie ma', () => {
    const f = faktura(1);
    const w = porownaj([f], plik([wierszS(f), wierszS(faktura(2))]));
    expect(skrot(w)).toEqual([['brak_w_ksef', 'blad', null]]);
    expect(w.roznice[0]).toMatchObject({ numerKsef: nr(2), numerDokumentu: 'FV/2', nipKontrahenta: '5252241585', ksef: null, wiersze: [2] });
    expect(w.liczby).toMatchObject({ razem: 1, zgodne: 1, brakWKsef: 1 });
    expect(w.podsumowanie).toBe('1 z 1 zgodne; jednego numeru z rejestru nie ma wśród faktur z KSeF w tym samym rejestrze');
  });

  it('dwa naraz przy jednej fakturze: dwa razy i inna kwota', () => {
    const f = faktura(1);
    const w = porownaj([f, faktura(2)], plik([wierszS(f), wierszS(f, { nettoGr: 99_900 }), wierszS(faktura(2))]));
    expect(skrot(w)).toEqual([['dwa_razy', 'blad', null], ['inna_kwota', 'blad', null]]);
    expect(w.roznice[1].plik).toEqual({ nettoGr: 99_900, vatGr: 2_300 });
    expect(w.liczby).toMatchObject({ razem: 2, zgodne: 1, dwaRazy: 1, innaKwota: 1 });
  });

  it('faktura rozbita na dwa wiersze, które razem dają jej kwotę: tylko dwa_razy', () => {
    const f = faktura(1);
    const w = porownaj([f], plik([wierszS(f, { nettoGr: 10_000, vatGr: 2_300 }), wierszS(f, { nettoGr: 1, vatGr: 0 })]));
    expect(skrot(w)).toEqual([['dwa_razy', 'blad', null]]);
  });

  it('zakup rozbity na wiersze i odliczony w połowie: kwotę ocenia suma wierszy', () => {
    const f = zakup(1, { nettoGr: 10_000 });
    const w = porownaj([f], plik([], [wierszZ(f, { nettoGr: 6_000, vatGr: 690 }), wierszZ(f, { nettoGr: 4_000, vatGr: 460 })]));
    expect(skrot(w)).toEqual([['dwa_razy', 'blad', null], ['inna_kwota', 'informacja', 'odliczenie_czesciowe']]);
    expect(w.roznice[1]).toMatchObject({ plik: { nettoGr: 10_000, vatGr: 1_150 }, wiersze: [1, 2] });
  });

  it('zakup wpisany też do sprzedaży: błąd ze wskazaniem drugiego rejestru', () => {
    const f = zakup(1, { nettoGr: null, vatGr: null });
    const w = porownaj([f], plik([wierszS(f)], [wierszZ(f)]));
    expect(skrot(w)).toEqual([['brak_w_ksef', 'blad', 'inny_rejestr'], ['inna_kwota', 'informacja', 'kwota_do_sprawdzenia']]);
  });

  it('sprzedaż i zakupy osobno: zakup wpisany do sprzedaży to brak w zakupach i obcy numer w sprzedaży', () => {
    const f = zakup(1);
    const w = porownaj([f], plik([wierszS(f)]));
    expect(w.roznice.map((r) => [r.rodzaj, r.rejestr, r.poziom, r.uwaga])).toEqual([
      ['brak_w_ksef', 'sprzedaz', 'blad', 'inny_rejestr'],
      ['brak_w_pliku', 'zakupy', 'blad', null],
    ]);
  });

});

describe('porownajZJpk: informacje zamiast błędów', () => {
  it('faktura z ostatniego dnia poprzedniego miesiąca, której nie ma w pliku', () => {
    const f = faktura(1);
    const w = porownaj([f, faktura(2, { dataWystawienia: '2026-10-31' })], plik([wierszS(f)]));
    expect(skrot(w)).toEqual([['brak_w_pliku', 'informacja', 'sprawdz_miesiac']]);
    expect(w.podsumowanie).toBe('1 z 1 zgodne; wszystkie faktury z tego miesiąca są w rejestrze');
  });

  it('faktura z miesiąca pliku ze sprzedażą w poprzednim: brak to informacja, ale liczy się do sprawdzenia', () => {
    const w = porownaj([faktura(1, { dataWystawienia: '2026-11-03', dataSprzedazy: '2026-10-30' })], plik([]));
    expect(skrot(w)).toEqual([['brak_w_pliku', 'informacja', 'sprawdz_miesiac']]);
    expect(w.podsumowanie).toBe('0 z 1 zgodne; jedna faktura do sprawdzenia');
    expect(skrot(porownaj([faktura(1, { dataSprzedazy: '2026-11-09' })], plik([])))).toEqual([['brak_w_pliku', 'blad', null]]);
  });

  it('faktura z poprzedniego miesiąca ze sprzedażą w miesiącu pliku nie ginie: liczy się do sprawdzenia', () => {
    const w = porownaj([faktura(1), faktura(2, { dataWystawienia: '2026-10-25', dataSprzedazy: '2026-11-02' })], plik([wierszS(faktura(1))]));
    expect(skrot(w)).toEqual([['brak_w_pliku', 'informacja', 'sprawdz_miesiac']]);
    expect(w.liczby).toMatchObject({ razem: 2, zgodne: 1, wszystkieWPliku: false });
    expect(w.podsumowanie).toBe('1 z 2 zgodne; jedna faktura do sprawdzenia');
  });

  it('faktura z poprzedniego miesiąca, która jest w pliku, liczy się do porównania', () => {
    const f = faktura(1, { dataWystawienia: '2026-10-31' });
    expect(porownaj([f], plik([wierszS(f)]))).toMatchObject({ roznice: [], liczby: { razem: 1, zgodne: 1 } });
    expect(skrot(porownaj([f], plik([wierszS(f, { nettoGr: 1 })])))).toEqual([['inna_kwota', 'blad', null]]);
    const w = porownaj([f], plik([wierszS(f), wierszS(f)]));
    expect(skrot(w)).toEqual([['dwa_razy', 'blad', null]]);
    expect(w.podsumowanie).toBe('0 z 1 zgodne; jedna faktura jest w rejestrze więcej niż raz');
  });

  it('obcy numer spoza dwóch miesięcy odczytu to informacja, z poprzedniego miesiąca błąd', () => {
    const stary = zakup(1, { numerKsef: nr(1, '20260915') });
    const zWrzesnia = zakup(2, { dataWystawienia: '2026-09-30' });
    const w = porownaj([], plik([], [wierszZ(stary), wierszZ(zWrzesnia)]));
    expect(skrot(w)).toEqual([['brak_w_ksef', 'informacja', 'sprawdz_miesiac'], ['brak_w_ksef', 'informacja', 'sprawdz_miesiac']]);
    expect(w.podsumowanie).toBe('Nie ma faktur z KSeF do porównania');
    expect(skrot(porownaj([], plik([], [wierszZ(zakup(3, { dataWystawienia: '2026-10-20' }))])))).toEqual([['brak_w_ksef', 'blad', null]]);
  });

  it.each([
    [100, 0, 'informacja', 'zaokraglenia'], [-60, 40, 'informacja', 'zaokraglenia'], [101, 0, 'blad', null], [60, 41, 'blad', null],
  ] as const)('różnica netto %i gr i VAT %i gr: %s', (netto, vat, poziom, uwaga) => {
    const f = faktura(1);
    const w = porownaj([f], plik([wierszS(f, { nettoGr: f.nettoGr! + netto, vatGr: f.vatGr! + vat })]));
    expect(skrot(w)).toEqual([['inna_kwota', poziom, uwaga]]);
  });

  it('zakup z niższym VAT to odliczenie częściowe, z wyższym albo z innym netto to błąd', () => {
    const f = zakup(1);
    const z = (o: Partial<WierszZakupuJpkV7m>) => skrot(porownaj([f], plik([], [wierszZ(f, o)])));
    expect(z({ vatGr: 1_150 })).toEqual([['inna_kwota', 'informacja', 'odliczenie_czesciowe']]);
    expect(z({ vatGr: 4_600 })).toEqual([['inna_kwota', 'blad', null]]);
    expect(z({ vatGr: -1_150 })).toEqual([['inna_kwota', 'blad', null]]);
    expect(z({ vatGr: 1_150, nettoGr: 5_000 })).toEqual([['inna_kwota', 'blad', null]]);
    // Korekta zakupu na minus, też odliczona w połowie.
    const k = zakup(2, { nettoGr: -10_000, vatGr: -2_300 });
    expect(skrot(porownaj([k], plik([], [wierszZ(k, { vatGr: -1_150 })])))).toEqual([['inna_kwota', 'informacja', 'odliczenie_czesciowe']]);
  });

  it('zakup bez VAT, którego nie ma w pliku, to informacja', () => {
    expect(skrot(porownaj([zakup(1, { vatGr: 0 })], plik([])))).toEqual([['brak_w_pliku', 'informacja', 'zakup_bez_vat']]);
    expect(skrot(porownaj([faktura(1, { vatGr: 0 })], plik([])))).toEqual([['brak_w_pliku', 'blad', null]]);
  });

  it('kwota nieznana (waluta) albo marża: do sprawdzenia ręcznie, ale znana druga kwota dalej liczy się', () => {
    const f = zakup(1, { nettoGr: null });
    expect(skrot(porownaj([f], plik([], [wierszZ(f, { nettoGr: 43_000 })])))).toEqual([['inna_kwota', 'informacja', 'kwota_do_sprawdzenia']]);
    expect(skrot(porownaj([f], plik([], [wierszZ(f, { nettoGr: 43_000, vatGr: 9_900 })])))).toEqual([['inna_kwota', 'blad', null]]);
    const m = faktura(2);
    const w = porownaj([m], plik([wierszS(m, { nettoGr: 0, vatGr: 0, marzaBruttoGr: 12_302 })]));
    expect(skrot(w)).toEqual([['inna_kwota', 'informacja', 'kwota_do_sprawdzenia']]);
    expect(w.podsumowanie).toBe('0 z 1 zgodne; wszystkie faktury z tego miesiąca są w rejestrze; jedna faktura do sprawdzenia');
  });
});

describe('porownajZJpk: szerszy odczyt faktur (Z-088)', () => {
  const listopad = faktura(1);
  const grudzien = faktura(2, { numerKsef: nr(2, '20261210'), dataWystawienia: '2026-12-10', dataSprzedazy: '2026-12-10' });
  const korekta = faktura(3, { numerKsef: nr(3, '20270110'), dataWystawienia: '2027-01-10', nettoGr: -500, vatGr: -115, korekta: true });
  const poznyNumer = zakup(4, { dataWystawienia: '2026-08-05' });
  const dawny = zakup(5, { numerKsef: nr(5, '20260710'), dataWystawienia: '2026-07-10' });
  const wszystkie = [listopad, grudzien, korekta, poznyNumer, dawny];

  it('faktura z grudnia, korekta ze stycznia i zakup z sierpnia, których w pliku nie ma, to nie błąd i nie „razem”', () => {
    const w = porownaj(wszystkie, plik([wierszS(listopad)], [wierszZ(dawny)]));
    expect(skrot(w)).toEqual([['brak_w_pliku', 'informacja', 'sprawdz_miesiac'], ['brak_w_pliku', 'informacja', 'sprawdz_miesiac'], ['brak_w_pliku', 'informacja', 'sprawdz_miesiac']]);
    expect(w.liczby).toMatchObject({ razem: 2, zgodne: 2, brakWPliku: 0, brakWKsef: 0 });
    expect(w.podsumowanie).toBe('2 z 2 zgodne; wszystkie faktury z tego miesiąca są w rejestrze');
  });

  it('dawna faktura doczytana po numerze z pliku jest porównywana jak każda, a nowe pola wyniku nie zmieniają', () => {
    expect(skrot(porownaj([dawny], plik([], [wierszZ(dawny, { nettoGr: 1 })])))).toEqual([['inna_kwota', 'blad', null]]);
    const zPolami = wszystkie.map((f): FakturaKsef => ({ ...f, tresc: null, korekta: f.korekta ?? false, korygowaneNumeryKsef: [] }));
    const bezPol = wszystkie.map((f): FakturaKsef => ({ ...f, korekta: undefined }));
    const p = plik([wierszS(listopad)], [wierszZ(poznyNumer), wierszZ(dawny)]);
    const wynik = (faktury: FakturaKsef[]) => { const { roznice, liczby, podsumowanie } = porownaj(faktury, p); return { roznice, liczby, podsumowanie }; };
    expect(wynik(zPolami)).toEqual(wynik(bezPol));
  });

  it('faktura z 5.12 za dostawę z listopada, której nie ma w pliku, liczy się do sprawdzenia', () => {
    const f = faktura(6, { numerKsef: nr(6, '20261205'), dataWystawienia: '2026-12-05', dataSprzedazy: '2026-11-28' });
    const w = porownaj([f], plik([]));
    expect(skrot(w)).toEqual([['brak_w_pliku', 'informacja', 'sprawdz_miesiac']]);
    expect(w.liczby).toMatchObject({ razem: 1, doSprawdzenia: 1 });
  });
});

describe('porownajZJpk: wiersze bez numeru KSeF', () => {
  it('OFF, BFK i DI są policzone osobno i nie są błędem', () => {
    const f = faktura(1);
    const bez = (rodzaj: 'OFF' | 'BFK' | 'DI', n: number) => ({ oznaczenie: { rodzaj }, numerDokumentu: `X/${n}` });
    const w = porownaj([f], plik(
      [wierszS(f), wierszS(f, bez('OFF', 1)), wierszS(f, bez('BFK', 2)), wierszS(f, bez('DI', 3)), wierszS(f, bez('DI', 4))],
      [wierszZ(f, bez('BFK', 5))],
    ));
    expect(w.roznice).toEqual([]);
    expect(w.bezNumeruKsef).toEqual({ sprzedaz: { OFF: 1, BFK: 1, DI: 2 }, zakupy: { OFF: 0, BFK: 1, DI: 0 } });
  });

  it('faktura z KSeF wpisana w pliku jako OFF to informacja, jako BFK błąd ze wskazaniem wiersza', () => {
    const f = faktura(1);
    const w = (rodzaj: 'OFF' | 'BFK', o = {}) => porownaj([f], plik([wierszS(f, { oznaczenie: { rodzaj }, numerDokumentu: ' fv/1', ...o })])).roznice[0];
    expect(w('OFF')).toMatchObject({ rodzaj: 'brak_w_pliku', poziom: 'informacja', uwaga: 'bez_numeru_ksef', wiersze: [1] });
    expect(w('BFK')).toMatchObject({ rodzaj: 'brak_w_pliku', poziom: 'blad', uwaga: 'bez_numeru_ksef', wiersze: [1] });
    // Inna kwota w wierszu OFF to błąd z obiema kwotami.
    expect(w('OFF', { nettoGr: 100, vatGr: 23 })).toMatchObject({ poziom: 'blad', uwaga: 'bez_numeru_ksef', plik: { nettoGr: 100, vatGr: 23 } });
    // Ten sam numer dokumentu u innego kontrahenta to inna faktura.
    expect(w('OFF', { nipKontrahenta: '1111111111' })).toMatchObject({ poziom: 'blad', uwaga: null, wiersze: [] });
  });

  it('faktura z poprzedniego miesiąca wpisana bez numeru KSeF jest w pliku, więc jest oceniana jak każda', () => {
    const f = faktura(1, { dataWystawienia: '2026-10-31' });
    const w = (rodzaj: 'OFF' | 'BFK', o = {}) => porownaj([f], plik([wierszS(f, { oznaczenie: { rodzaj }, ...o })]));
    expect(skrot(w('OFF'))).toEqual([['brak_w_pliku', 'informacja', 'bez_numeru_ksef']]);
    expect(skrot(w('BFK'))).toEqual([['brak_w_pliku', 'blad', 'bez_numeru_ksef']]);
    expect(w('OFF', { nettoGr: 100, vatGr: 23 })).toMatchObject({ roznice: [{ poziom: 'blad', uwaga: 'bez_numeru_ksef' }], liczby: { razem: 1, brakWPliku: 1 } });
  });

  it('faktura do paragonu (FP) z numerem KSeF jest porównywana jak każda', () => {
    const f = faktura(1);
    expect(porownaj([f], plik([wierszS(f, { typDokumentu: 'FP' })])).roznice).toEqual([]);
  });
});

describe('porownajZJpk: kontekst do oceny korekt (Z-092)', () => {
  it('faktura z kontekstu ma swój wiersz bez numeru KSeF, a do listy, różnic i liczb nie wchodzi', () => {
    const dawna = zakup(1, { numerKsef: nr(1, '20260928'), dataWystawienia: '2026-09-28' });
    const p = plik([], [wierszZ(dawna, { oznaczenie: { rodzaj: 'BFK' } })]);
    const w = porownajZJpk(firma([], { kontekst: [dawna, { ...dawna, vatGr: null }] }), p);
    if (!w.ok) throw new Error(w.komunikat);
    expect(w.dopasowanie.kontekst).toMatchObject([{ faktura: { numerKsef: dawna.numerKsef, vatGr: 2_300 }, wiersze: [], tenSamDokument: { lp: 1, rejestr: 'zakupy' } }]);
    expect(w).toMatchObject({ dopasowanie: { faktury: [] }, roznice: [], liczby: { razem: 0 } });
    expect(porownaj([], p).dopasowanie).not.toHaveProperty('kontekst');
  });
});

describe('porownajZJpk: ta sama faktura dwa razy w bazie', () => {
  it('liczy się raz; różne kwoty kopii to kwota do sprawdzenia', () => {
    const f = faktura(1);
    const kopia = faktura(1, { numerKsef: zKreska(f.numerKsef) });
    expect(porownaj([f, kopia], plik([wierszS(f)]))).toMatchObject({ roznice: [], liczby: { razem: 1, zgodne: 1 } });
    expect(porownaj([{ ...f, nettoGr: null }, kopia], plik([wierszS(f)])).roznice).toEqual([]);
    expect(skrot(porownaj([f, { ...kopia, nettoGr: 5 }, f], plik([wierszS(f)])))).toEqual([['inna_kwota', 'informacja', 'kwota_do_sprawdzenia']]);
  });
});

describe('porownajZJpk: odmowy', () => {
  it('inny NIP', () => {
    const w = porownajZJpk(firma([faktura(1)]), plik([], [], { nip: '5252241585' }));
    expect(w).toEqual({ ok: false, kod: 'inny_nip', komunikat: 'To plik firmy z NIP 5252241585, a wybrana firma ma NIP 1234567890. Wybierz właściwą firmę albo plik.' });
    expect(porownajZJpk(firma([], { nip: null }), plik([]))).toMatchObject({ ok: false, kod: 'inny_nip' });
    expect(porownajZJpk(firma([], { nip: 'PL 123-456-78-90' }), plik([]))).toMatchObject({ ok: true });
  });

  it.each([[{ miesiac: 10 }, 'październik 2026'], [{ rok: 2027 }, 'listopad 2027']])('inny miesiąc: %o', (naglowek, nazwa) => {
    expect(porownajZJpk(firma([faktura(1)]), plik([], [], naglowek))).toEqual({
      ok: false, kod: 'inny_miesiac', komunikat: `To plik za ${nazwa}, a wybrany miesiąc to listopad 2026. Zmień miesiąc albo wgraj właściwy plik.`,
    });
  });
});

describe('zdaniePodsumowania: odmiana', () => {
  const liczby = { razem: 87, zgodne: 87, brakWPliku: 0, dwaRazy: 0, innaKwota: 0, brakWKsef: 0, doSprawdzenia: 0, wszystkieWPliku: true };
  it.each([
    [0, '87 z 87 zgodne; wszystkie faktury z tego miesiąca są w rejestrze'],
    [1, '86 z 87 zgodne; jednej faktury z KSeF nie ma w rejestrze'],
    [2, '85 z 87 zgodne; 2 faktur z KSeF nie ma w rejestrze'],
    [5, '82 z 87 zgodne; 5 faktur z KSeF nie ma w rejestrze'],
    [22, '65 z 87 zgodne; 22 faktur z KSeF nie ma w rejestrze'],
  ])('%i brakujących', (brak, zdanie) => {
    expect(zdaniePodsumowania({ ...liczby, zgodne: 87 - brak, brakWPliku: brak, wszystkieWPliku: brak === 0 })).toBe(zdanie);
  });

  it.each([
    [2, '2 faktury są w rejestrze więcej niż raz; 2 faktury mają inną kwotę; 2 numerów z rejestru nie ma wśród faktur z KSeF w tym samym rejestrze; 2 faktury do sprawdzenia'],
    [5, '5 faktur jest w rejestrze więcej niż raz; 5 faktur ma inną kwotę; 5 numerów z rejestru nie ma wśród faktur z KSeF w tym samym rejestrze; 5 faktur do sprawdzenia'],
    [22, '22 faktury są w rejestrze więcej niż raz; 22 faktury mają inną kwotę; 22 numerów z rejestru nie ma wśród faktur z KSeF w tym samym rejestrze; 22 faktury do sprawdzenia'],
  ])('pozostałe części zdania przy %i', (n, zdanie) => {
    expect(zdaniePodsumowania({ razem: 87, zgodne: 1, brakWPliku: 0, dwaRazy: n, innaKwota: n, brakWKsef: n, doSprawdzenia: n, wszystkieWPliku: false }))
      .toBe(`1 z 87 zgodne; ${zdanie}`);
  });
});

it('prawdziwy plik XML przechodzi przez odczyt i porównanie', () => {
  const odczyt = parseJpkV7mXml(readFileSync(join(process.cwd(), 'tests/fixtures/jpk-v7m-import/bez-prefiksu.xml'), 'utf8'));
  if (!odczyt.ok) throw new Error(odczyt.komunikat);
  const zPliku = [...odczyt.plik.sprzedaz.map((w) => ['sprzedaz', w] as const), ...odczyt.plik.zakupy.map((w) => ['zakupy', w] as const)];
  const faktury = zPliku.flatMap(([kierunek, w]) => (w.oznaczenie.rodzaj === 'numer' && w.marzaBruttoGr === 0
    ? [faktura(1, { kierunek, numerKsef: zKreska(w.oznaczenie.numer), dataWystawienia: w.dataWystawienia, nettoGr: w.nettoGr, vatGr: w.vatGr })] : []));
  expect(faktury.length).toBeGreaterThan(1);
  const w = porownaj(faktury, odczyt.plik);
  expect(w.liczby).toMatchObject({ razem: faktury.length, zgodne: faktury.length, brakWPliku: 0 });
});
