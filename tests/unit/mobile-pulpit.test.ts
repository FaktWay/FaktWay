/**
 * Pulpit aplikacji na prawdziwym koncie (Z-045): decyzje ekranu z odpowiedzi
 * `GET /pulpit` i `GET /ksiegowosc`. Ekran jest w osobnym workspace, więc to,
 * czego używa, sprawdza odczyt źródła. Przed zmianą prawdziwe konto widziało
 * przykładowy „Zysk w listopadzie” i przykładowe terminy.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { PozycjaRozliczeniaTelefonu } from '../../mobile/src/lib/api/kontrakt';
import type { PulpitFirmy, PulpitPrzykladowy } from '../../mobile/src/lib/api/kontrakt-pulpit';
import { doZaplatyGr } from '../../mobile/src/lib/do-zaplaty';
import { brakTerminow, inicjalyFirmy, kartaPulpitu, porownanieZeSrednia, skalaWyniku, stanDoPrzejrzenia, stanTerminow, stopkaTerminow, terminyPulpitu } from '../../mobile/src/lib/pulpit';

const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');

/** Grudzień 2026, 3. dzień: przychód 5 000,00, koszty 1 250,50, wynik 3 749,50. */
const firma = (zmiany: Partial<PulpitFirmy> = {}): PulpitFirmy => ({
  tryb: 'prawdziwe',
  miesiac: '2026-12',
  kosztyKsefOd: null,
  wynik: { ok: true, dane: { przychodGr: 500_000, kosztyGr: 125_050, wynikGr: 374_950 } },
  narastajaco: {
    ok: true,
    dane: [
      { dzien: '2026-12-01', wynikGr: 0 },
      { dzien: '2026-12-02', wynikGr: 500_000 },
      { dzien: '2026-12-03', wynikGr: 374_950 },
    ],
  },
  srednia: { ok: true, dane: { wynikGr: 1_000_000 } },
  fakturyWKsef: { ok: true, dane: { liczba: 7 } },
  ...zmiany,
});

const PRZYKLAD: PulpitPrzykladowy = { tryb: 'przyklad', miesiac: null, kosztyKsefOd: null, wynik: null, narastajaco: null, srednia: null, fakturyWKsef: null };

/** Karta z wynikiem; inny widok to błąd testu. */
function karta(d: PulpitFirmy) {
  const k = kartaPulpitu(d);
  if (k.rodzaj !== 'wynik') throw new Error(`oczekiwany wynik, jest ${k.rodzaj}`);
  return k;
}

describe('kartaPulpitu: karta wyniku z odpowiedzi serwera', () => {
  it('nazywa miesiąc z odpowiedzi i przepisuje kwoty serwera bez liczenia', () => {
    const k = karta(firma());
    expect(k.podpis).toBe('Zysk w grudniu');
    expect(k.wynikGr).toBe(374_950);
    expect(k.przychodGr).toBe(500_000);
    expect(k.kosztyGr).toBe(125_050);
    expect(k.faktury).toBe('7');
    expect(k.narastajacoGr).toEqual([0, 500_000, 374_950]);
    expect(k.sredniGr).toBe(1_000_000);
    expect([k.dniWMiesiacu, k.pierwszyDzien, k.ostatniDzien]).toEqual([31, '2026-12-01', '2026-12-31']);
    expect(k.uwagi).toEqual([]);
  });

  it.each([
    ['2026-09', 'Zysk we wrześniu', 30],
    ['2027-02', 'Zysk w lutym', 28],
    ['2028-02', 'Zysk w lutym', 29],
    ['2027-01', 'Zysk w styczniu', 31],
  ])('miesiąc %s: „%s”, %i dni', (miesiac, podpis, dni) => {
    const k = karta(firma({ miesiac }));
    expect(k.podpis).toBe(podpis);
    expect(k.dniWMiesiacu).toBe(dni);
    expect(k.ostatniDzien).toBe(`${miesiac}-${dni}`);
  });

  it('wynik ujemny to „Strata”, zero to jeszcze nie strata', () => {
    const strata = karta(firma({ wynik: { ok: true, dane: { przychodGr: 0, kosztyGr: 1, wynikGr: -1 } } }));
    expect(strata.podpis).toBe('Strata w grudniu');
    expect(strata.wynikGr).toBe(-1);
    expect(karta(firma({ wynik: { ok: true, dane: { przychodGr: 100, kosztyGr: 100, wynikGr: 0 } } })).podpis).toBe('Zysk w grudniu');
  });

  it('bez średniej nie ma linii ani zdania o średniej', () => {
    const k = karta(firma({ srednia: { ok: true, dane: { wynikGr: null } } }));
    expect(k.sredniGr).toBeNull();
    expect(k.uwagi).toEqual([]);
  });

  it('gdy starsze miesiące mogą być niepełne, wyniku nie porównuje ze średnią i mówi dlaczego', () => {
    const wTrakcie = karta(firma({ tryb: 'synchronizacja' }));
    expect(wTrakcie.sredniGr).toBeNull();
    expect(wTrakcie.uwagi).toEqual(['Pobieramy faktury z KSeF. Liczby uzupełnią się same.']);

    // 30 listopada 23:30 UTC to w Polsce już 1 grudnia.
    const niepelne = karta(firma({ kosztyKsefOd: '2026-11-30T23:30:00Z' }));
    expect(niepelne.sredniGr).toBeNull();
    expect(niepelne.uwagi).toEqual(['Koszty z KSeF są pełne od 1 grudnia 2026.']);
  });

  it('miesiąc bez dokumentów mówi to wprost, ale tylko, gdy dane są pełne', () => {
    const zera: Partial<PulpitFirmy> = {
      wynik: { ok: true, dane: { przychodGr: 0, kosztyGr: 0, wynikGr: 0 } },
      fakturyWKsef: { ok: true, dane: { liczba: 0 } },
    };
    expect(karta(firma(zera)).pusty).toBe(true);
    expect(karta(firma({ ...zera, tryb: 'synchronizacja' })).pusty).toBe(false);
    expect(karta(firma({ ...zera, kosztyKsefOd: '2026-12-02T10:00:00Z' })).pusty).toBe(false);
    // Faktura i jej pełna korekta: suma zero, ale dokumenty są.
    expect(karta(firma({ ...zera, fakturyWKsef: { ok: true, dane: { liczba: 2 } } })).pusty).toBe(false);
    expect(karta(firma({ ...zera, fakturyWKsef: { ok: false, blad: 'Błąd' } })).pusty).toBe(false);
  });
});

describe('kartaPulpitu: błąd jednej części nie zabiera reszty', () => {
  const blad = { ok: false as const, blad: 'Koszt FV/9 ma kwotę bez kursu — uzupełnij go.' };

  it('bez wyniku jest zdanie serwera (bez długiego myślnika), a liczba faktur zostaje', () => {
    expect(kartaPulpitu(firma({ wynik: blad, narastajaco: blad, srednia: blad }))).toEqual({
      rodzaj: 'blad',
      tytul: 'Nie udało się policzyć wyniku w grudniu',
      zdanie: 'Koszt FV/9 ma kwotę bez kursu: uzupełnij go.',
      faktury: '7',
    });
  });

  it('bez liczby faktur jest „b.d.”, nigdy zero, i zdanie dlaczego', () => {
    const k = karta(firma({ fakturyWKsef: blad }));
    expect(k.faktury).toBe('b.d.');
    expect(k.wynikGr).toBe(374_950);
    expect(k.uwagi).toEqual(['Liczba faktur w KSeF: Koszt FV/9 ma kwotę bez kursu: uzupełnij go.']);
  });

  it('bez punktów nie ma wykresu, bez średniej nie ma porównania', () => {
    const k = karta(firma({ narastajaco: blad, srednia: blad }));
    expect(k.narastajacoGr).toBeNull();
    expect(k.sredniGr).toBeNull();
    expect(k.uwagi).toEqual(['Wykres miesiąca: Koszt FV/9 ma kwotę bez kursu: uzupełnij go.', 'Średni miesiąc: Koszt FV/9 ma kwotę bez kursu: uzupełnij go.']);
  });
});

describe('kartaPulpitu: tryb „przyklad”', () => {
  it('daje samo „Podłącz KSeF” ze zdaniem i ani jednej cyfry', () => {
    const k = kartaPulpitu(PRZYKLAD);
    expect(k).toEqual({ rodzaj: 'podlacz', tytul: 'Podłącz KSeF', zdanie: expect.any(String) });
    expect(JSON.stringify(k)).not.toMatch(/\d/);
  });

  it('w innym trybie „Podłącz KSeF” nie ma', () => {
    expect(JSON.stringify([kartaPulpitu(firma()), kartaPulpitu(firma({ tryb: 'synchronizacja' }))])).not.toContain('Podłącz');
  });
});

const pozycja = (zmiany: Partial<PozycjaRozliczeniaTelefonu>): PozycjaRozliczeniaTelefonu => ({
  rodzaj: 'zus_spoleczne',
  nazwa: 'ZUS społeczne',
  kwotaGr: 100_000,
  brak: null,
  termin: { faktyczny: '2026-12-21', nominalny: '2026-12-20', przesuniety: true },
  przelew: '',
  rozliczenie: null,
  zaplaconoGr: 0,
  zmiana: false,
  ...zmiany,
});
const rozliczenie = (pozycje: PozycjaRozliczeniaTelefonu[], zmiany: { wlaczona?: boolean; braki?: string[] | null } = {}) => ({ wlaczona: true, braki: null, pozycje, ...zmiany });

describe('terminyPulpitu: „Nadchodzące” z rozliczenia miesiąca', () => {
  const vat = pozycja({ rodzaj: 'vat', nazwa: 'VAT', kwotaGr: 230_000, termin: { faktyczny: '2026-12-28', nominalny: '2026-12-25', przesuniety: true } });
  const zdrowotna = pozycja({ rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna', kwotaGr: 40_000 });

  it('grupuje po dniu faktycznego terminu, od najbliższego', () => {
    expect(terminyPulpitu(rozliczenie([vat, pozycja({}), zdrowotna]))).toEqual([
      {
        termin: '2026-12-21',
        pozycje: [
          { rodzaj: 'zus_spoleczne', nazwa: 'ZUS społeczne', kwotaGr: 100_000 },
          { rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna', kwotaGr: 40_000 },
        ],
      },
      { termin: '2026-12-28', pozycje: [{ rodzaj: 'vat', nazwa: 'VAT', kwotaGr: 230_000 }] },
    ]);
  });

  it('pozycje bez kwoty, z kwotą zero, zapłacone i bez terminu nie tworzą terminów', () => {
    const zaplacone = { id: 'r1', wersja: 1, kwotaGr: 100_000, status: 'zaplacone' as const, zaplaconeO: '2026-12-10' };
    expect(
      terminyPulpitu(
        rozliczenie([
          pozycja({ kwotaGr: null, brak: 'Stawki roku czekają na sprawdzenie.' }),
          pozycja({ kwotaGr: 0 }),
          pozycja({ rozliczenie: zaplacone, zaplaconoGr: 100_000 }),
          pozycja({ termin: null }),
        ]),
      ),
    ).toEqual([]);
  });

  it('po nowej, wyższej wersji zostaje sama dopłata', () => {
    const p = pozycja({ kwotaGr: 120_000, zaplaconoGr: 100_000, zmiana: true });
    expect(doZaplatyGr(p)).toBe(20_000);
    expect(terminyPulpitu(rozliczenie([p]))[0]?.pozycje[0]?.kwotaGr).toBe(20_000);
  });

  it('przy wyłączonym module, brakach i przed odpowiedzią terminów nie ma', () => {
    expect(terminyPulpitu(rozliczenie([vat], { wlaczona: false }))).toEqual([]);
    expect(terminyPulpitu(rozliczenie([vat], { braki: ['Uzupełnij formę opodatkowania.'] }))).toEqual([]);
    expect(terminyPulpitu(undefined)).toEqual([]);
  });
});

describe('stanTerminow: brak sekcji znaczy „nic do zapłaty”, więc błąd zawsze widać', () => {
  const zapytanie = { stan: 'gotowe' as const, dane: rozliczenie([pozycja({})]) };

  it('nieudane odświeżenie zostawia terminy i dopisuje zdanie', () => {
    expect(stanTerminow(zapytanie, null)).toEqual({ terminy: [expect.objectContaining({ termin: '2026-12-21' })], blad: undefined });
    expect(stanTerminow({ ...zapytanie, blad: 'Brak internetu.' }, null)).toEqual({ terminy: [expect.objectContaining({ termin: '2026-12-21' })], blad: 'Brak internetu.' });
  });

  it('błąd widać także bez danych i przy pustych starych danych', () => {
    expect(stanTerminow({ stan: 'blad', blad: 'Brak internetu.' }, null)).toEqual({ terminy: [], blad: 'Brak internetu.' });
    expect(stanTerminow({ stan: 'gotowe', dane: rozliczenie([]), blad: 'Brak internetu.' }, null)).toEqual({ terminy: [], blad: 'Brak internetu.' });
  });

  it('w czasie ładowania i przy wyłączonym module nie ma nic, także błędu', () => {
    expect(stanTerminow({ stan: 'ladowanie' }, null)).toEqual({ terminy: [] });
    expect(stanTerminow({ stan: 'gotowe', dane: rozliczenie([], { wlaczona: false }), blad: 'Brak internetu.' }, null)).toEqual({ terminy: [] });
  });

  describe('braki w rozliczeniu', () => {
    const zBrakami = { stan: 'gotowe' as const, dane: rozliczenie([pozycja({})], { braki: ['Uzupełnij formę opodatkowania.', 'Drugi brak.'] }) };

    it('firma bez biura widzi, czego brakuje, bez żadnej kwoty', () => {
      const s = stanTerminow(zBrakami, { dane: { biuro: null } });
      expect(s).toEqual({ terminy: [], brak: 'Uzupełnij formę opodatkowania.' });
      expect(JSON.stringify(s)).not.toMatch(/\d/);
    });

    it('firmy z biurem nie prosimy o dane, ale mówimy, kto podaje kwoty', () => {
      expect(stanTerminow(zBrakami, { dane: { biuro: { nazwa: 'Biuro Testowe', logo: null } } })).toEqual({ terminy: [], odBiura: 'Biuro Testowe' });
    });

    it('dopóki nie wiemy, czy jest biuro, nie prosimy; nieudane pytanie to błąd', () => {
      expect(stanTerminow(zBrakami, {})).toEqual({ terminy: [] });
      expect(stanTerminow(zBrakami, { blad: 'Brak internetu.' })).toEqual({ terminy: [], blad: 'Brak internetu.' });
    });
  });
});

/**
 * Z-120: u czynnego podatnika VAT serwer oddaje „braki: null” i pozycje bez kwot, każdą z własnym powodem
 * (`vatNaEkranie`, lib/ksiegowosc/ten-miesiac-dane.ts). Przed zmianą sekcja znikała, choć składki i podatki trzeba zapłacić.
 */
describe('stanTerminow: pozycje bez kwot, każda z własnym powodem', () => {
  const TERMIN_VAT = { faktyczny: '2026-12-28', nominalny: '2026-12-25', przesuniety: true };
  const bezKwoty = (rodzaj: PozycjaRozliczeniaTelefonu['rodzaj'], nazwa: string, brak: string | null) => pozycja({ rodzaj, nazwa, kwotaGr: null, brak });
  const ryczalt = bezKwoty('ryczalt', 'Ryczałt od przychodów ewidencjonowanych', 'Stawki ryczałtu czekają na sprawdzenie.');
  const zus = bezKwoty('zus_spoleczne', 'Składki społeczne', 'Stawki ZUS czekają na sprawdzenie.');
  const vat = (zmiany: Partial<PozycjaRozliczeniaTelefonu>) => pozycja({ rodzaj: 'vat', nazwa: 'Podatek VAT', termin: TERMIN_VAT, ...zmiany });
  const gotowe = (pozycje: PozycjaRozliczeniaTelefonu[]) => ({ stan: 'gotowe' as const, dane: rozliczenie(pozycje) });
  const BEZ_BIURA = { dane: { biuro: null } };
  const Z_BIUREM = { dane: { biuro: { nazwa: 'Biuro Testowe', logo: null } } };

  it.each([
    ['nieznana nadwyżka VAT', 'Do wyliczenia VAT potrzebna jest nadwyżka z poprzedniej deklaracji.'],
    ['nieudany odczyt VAT', 'Nie udało się odczytać faktur, więc nie pokazujemy kwot VAT.'],
  ])('%s: firma z biurem widzi jego nazwę, a firma bez biura powód przy VAT', (_opis, brak) => {
    const ten = gotowe([ryczalt, zus, vat({ kwotaGr: null, brak })]);
    expect(stanTerminow(ten, Z_BIUREM)).toEqual({ terminy: [], odBiura: 'Biuro Testowe' });
    // Stawki sprawdzamy my, a na VAT klient może coś poradzić: ten powód jest pierwszy.
    expect(stanTerminow(ten, BEZ_BIURA)).toEqual({ terminy: [], brak });
  });

  it('bez powodu przy VAT stoi pierwszy powód z listy, bez długiego myślnika', () => {
    expect(stanTerminow(gotowe([bezKwoty('ryczalt', 'Ryczałt od przychodów ewidencjonowanych', 'Stawki czekają — sprawdzamy.'), zus]), BEZ_BIURA).brak).toBe('Stawki czekają: sprawdzamy.');
    // Pozycja bez kwoty i bez powodu też nie znaczy „nic do zapłaty”.
    expect(stanTerminow(gotowe([bezKwoty('ryczalt', 'Ryczałt', null)]), BEZ_BIURA).brak).toMatch(/Księgowości/);
  });

  it('zapłacony albo zerowy VAT nie chowa pozycji bez kwot', () => {
    expect(stanTerminow(gotowe([zus, vat({ kwotaGr: 0 })]), BEZ_BIURA)).toEqual({ terminy: [], brak: zus.brak });
    expect(stanTerminow(gotowe([zus, vat({ zaplaconoGr: 100_000 })]), BEZ_BIURA)).toEqual({ terminy: [], brak: zus.brak });
  });

  it('o biuro ekran pyta także przy samych pozycjach bez kwot; nieudane pytanie to błąd', () => {
    const ten = gotowe([ryczalt, zus]);
    expect(brakTerminow(ten.dane)).toBe(ryczalt.brak);
    expect(plik('komponenty/pulpit-konta.tsx')).toMatch(/const biuro = useBiuro\(\);[\s\S]*stanTerminow\(ten, biuro\.odczyt\)/);
    expect(stanTerminow(ten, null)).toEqual({ terminy: [] });
    expect(stanTerminow(ten, { blad: 'Brak internetu.' })).toEqual({ terminy: [], blad: 'Brak internetu.' });
  });

  it('przy terminach z kwotami odczyt biura niczego nie zmienia (Z-047: Pulpit pyta o biuro zawsze)', () => {
    const zKwota = gotowe([vat({ kwotaGr: 230_000 })]);
    const zReszta = gotowe([ryczalt, zus, vat({ kwotaGr: 230_000 })]);
    const zBledem = { ...zKwota, blad: 'Kwoty z poprzedniego odczytu.' };
    for (const ten of [zKwota, zReszta, zBledem]) {
      expect(brakTerminow(ten.dane)).toBeNull();
      // `null`: Pulpit sprzed Z-047, który w tym przypadku o biuro nie pytał.
      const dotad = stanTerminow(ten, null);
      expect(dotad.terminy.flatMap((t) => t.pozycje.map((p) => p.kwotaGr))).toEqual([230_000]);
      const wTrakcie = {};
      const nieudany = { blad: 'Brak internetu.' };
      const nieodswiezony = { ...Z_BIUREM, blad: 'Brak internetu.' };
      for (const biuro of [wTrakcie, nieudany, Z_BIUREM, nieodswiezony, BEZ_BIURA]) expect(stanTerminow(ten, biuro)).toEqual(dotad);
    }
  });

  it('sam VAT z kwotą: termin VAT i zdanie o pozostałych', () => {
    const s = stanTerminow(gotowe([ryczalt, zus, vat({ kwotaGr: 230_000 })]), null);
    expect(s.terminy).toEqual([{ termin: '2026-12-28', pozycje: [{ rodzaj: 'vat', nazwa: 'Podatek VAT', kwotaGr: 230_000 }] }]);
    expect(s.reszta).toBe('Kwot pozostałych rozliczeń tu nie pokazujemy: Ryczałt od przychodów ewidencjonowanych, Składki społeczne. Powód jest w „Ten miesiąc”.');
    expect(s).not.toHaveProperty('brak');
  });

  it('gdy każda pozycja ma kwotę, zdania o pozostałych nie ma', () => {
    const s = stanTerminow(gotowe([pozycja({}), pozycja({ rodzaj: 'zdrowotna', kwotaGr: 0 }), vat({ kwotaGr: 230_000 })]), null);
    expect(s.terminy).toHaveLength(2);
    expect(s.reszta).toBeUndefined();
  });

  it('zwykły Pulpit (każda pozycja z kwotą, odczyt udany) nie ma stopki, a nie pusty napis', () => {
    const s = stanTerminow(gotowe([pozycja({}), vat({ kwotaGr: 230_000 })]), null);
    expect(stopkaTerminow(s.reszta, s.blad)).toBeUndefined();
    expect(stopkaTerminow(undefined, 'Nie udało się odświeżyć: Brak internetu.')).toBe('Nie udało się odświeżyć: Brak internetu.');
    expect(stopkaTerminow('Kwot pozostałych rozliczeń tu nie pokazujemy.', 'Nie udało się odświeżyć.')).toBe('Kwot pozostałych rozliczeń tu nie pokazujemy. Nie udało się odświeżyć.');
    expect(plik('komponenty/pulpit-konta.tsx')).toContain('stopka={stopkaTerminow(reszta, nieOdswiezono(bladTerminow))} bezKarty');
  });

  it('wszystko zapłacone, same kwoty 0 zł i wyłączony moduł dają pustą sekcję', () => {
    const pusta = { terminy: [], blad: undefined, reszta: undefined };
    expect(stanTerminow(gotowe([pozycja({ zaplaconoGr: 100_000 }), vat({ zaplaconoGr: 100_000 })]), BEZ_BIURA)).toEqual(pusta);
    expect(stanTerminow(gotowe([pozycja({ kwotaGr: 0 }), vat({ kwotaGr: 0 })]), BEZ_BIURA)).toEqual(pusta);
    const wylaczona = rozliczenie([ryczalt, zus], { wlaczona: false });
    expect(stanTerminow({ stan: 'gotowe', dane: wylaczona }, Z_BIUREM)).toEqual({ terminy: [] });
    expect(brakTerminow(wylaczona)).toBeNull();
  });

  it('nieudany odczyt bez danych to błąd, a przy starych danych powód zostaje i widać, że nie odświeżono', () => {
    expect(stanTerminow({ stan: 'blad', blad: 'Brak internetu.' }, BEZ_BIURA)).toEqual({ terminy: [], blad: 'Brak internetu.' });
    const stare = { ...gotowe([ryczalt, zus]), blad: 'Brak internetu.' };
    expect(stanTerminow(stare, BEZ_BIURA)).toEqual({ terminy: [], brak: ryczalt.brak, blad: 'Brak internetu.' });
    expect(stanTerminow(stare, Z_BIUREM)).toEqual({ terminy: [], odBiura: 'Biuro Testowe', blad: 'Brak internetu.' });
  });
});

describe('stanDoPrzejrzenia: „Wszystko opisane” tylko po udanym odczycie', () => {
  const gotowe = { stan: 'gotowe' as const, bezSieci: false };

  it('opisane koszty z udanego odczytu', () => {
    expect(stanDoPrzejrzenia({ kosztow: 3, nieopisanych: 0, dane: gotowe })).toEqual({ rodzaj: 'opisane' });
  });

  it('pusta lista to „nie ma kosztów”, nie „opisane” (brak odczytu wygląda tak samo)', () => {
    expect(stanDoPrzejrzenia({ kosztow: 0, nieopisanych: 0, dane: gotowe })).toEqual({ rodzaj: 'pusto' });
  });

  it.each([
    ['wydatki padły, faktury przyszły', { ...gotowe, wydatkiBlad: 'Błąd odczytu.' }, 'Błąd odczytu.'],
    ['bez sieci, faktury z pamięci', { ...gotowe, bezSieci: true, blad: 'Brak internetu.' }, 'Brak internetu.'],
    ['nic się nie wczytało', { stan: 'blad' as const, bezSieci: false, blad: 'Błąd serwera.' }, 'Błąd serwera.'],
  ])('%s: błąd, także przy starej liście bez kosztów do opisania', (_opis, dane, zdanie) => {
    for (const kosztow of [0, 3]) expect(stanDoPrzejrzenia({ kosztow, nieopisanych: 0, dane })).toEqual({ rodzaj: 'blad', zdanie });
  });

  it('nieopisane koszty widać zawsze, a przy nieudanym odświeżeniu ze zdaniem', () => {
    expect(stanDoPrzejrzenia({ kosztow: 3, nieopisanych: 1, dane: gotowe })).toEqual({ rodzaj: 'lista', blad: undefined });
    expect(stanDoPrzejrzenia({ kosztow: 3, nieopisanych: 1, dane: { ...gotowe, wydatkiBlad: 'Błąd odczytu.' } })).toEqual({ rodzaj: 'lista', blad: 'Błąd odczytu.' });
  });

  it('pierwsze wczytywanie to szkielet', () => {
    expect(stanDoPrzejrzenia({ kosztow: 0, nieopisanych: 0, dane: { stan: 'ladowanie', bezSieci: false } })).toEqual({ rodzaj: 'szkielet' });
  });
});

describe('wykres karty wyniku', () => {
  it('porównuje z częścią średniej za dni, które minęły; bez średniej albo punktów nie porównuje', () => {
    // 3 z 30 dni przy średniej 9 000,00 to 900,00.
    expect(porownanieZeSrednia({ wynikGr: 100_000, sredniGr: 900_000, dni: 3, dniWMiesiacu: 30 })).toBe(10_000);
    expect(porownanieZeSrednia({ wynikGr: 100_000, sredniGr: null, dni: 3, dniWMiesiacu: 30 })).toBeNull();
    expect(porownanieZeSrednia({ wynikGr: 100_000, sredniGr: 900_000, dni: 0, dniWMiesiacu: 30 })).toBeNull();
  });

  it('oś zaczyna się od zera, a przy stracie obejmuje kwoty ujemne', () => {
    expect(skalaWyniku([0, 50, 100], null)).toEqual({ min: 0, maks: 108 });
    expect(skalaWyniku([0, 50], 200)).toEqual({ min: 0, maks: 216 });
    expect(skalaWyniku([0, -100, 0], null)).toEqual({ min: -108, maks: 1.08 });
    expect(skalaWyniku([0, 100], -200)).toEqual({ min: -216, maks: 108 });
  });

  it('linia średniej, plakietka i legenda stoją za warunkiem na średnią', () => {
    const KARTA = plik('komponenty/karta-wyniku.tsx');
    expect(KARTA).toContain('{sredniMiesiac === null ? null : (');
    expect(KARTA.match(/(?:duzyTekst|plakietkaPodWykresem) \|\| plakietka === null \? null : \(/g)).toHaveLength(2);
    expect(KARTA.match(/(?:duzyTekst|plakietkaPodWykresem) && plakietka !== null \? \(/g)).toHaveLength(2);
    expect(KARTA.match(/przerywana: średni miesiąc/g)).toHaveLength(2);
  });
});

describe('inicjalyFirmy: awatar z nazwy firmy', () => {
  it.each([
    ['Żółty Rower Sp. z o.o.', 'ŻR'],
    ['„Alfa” usługi', 'AU'],
    ['  budowa  ', 'B'],
    ['3D Druk', '3D'],
    ['', ''],
    [undefined, ''],
  ])('%s → „%s”', (nazwa, inicjaly) => {
    expect(inicjalyFirmy(nazwa)).toBe(inicjaly);
  });
});

describe('ekran prawdziwego konta', () => {
  const KONTO = plik('komponenty/pulpit-konta.tsx');
  const EKRAN = plik('app/(zakladki)/(pulpit)/index.tsx');

  it('nie używa nic z danych przykładowych', () => {
    expect(KONTO).toContain('export function PulpitKonta');
    for (const zrodlo of [KONTO, ...['lib/pulpit.ts', 'lib/do-zaplaty.ts', 'komponenty/karta-wyniku.tsx', 'komponenty/karty-terminow.tsx'].map(plik)]) expect(zrodlo).not.toContain('dane-przykladowe');
  });

  it('konto z bazy dostaje tę wersję przed wersją przykładową', () => {
    expect(EKRAN).toMatch(/if \(konto\) return <PulpitKonta key=\{konto\.firma\?\.id \?\? ''\} konto=\{konto\} \/>;\s+return <PulpitPrzyklad \/>;/);
  });

  it('dni do terminu liczy od dzisiaj, nie od dnia ostatniej odpowiedzi serwera', () => {
    expect(KONTO).toContain('dzis={dzis}');
    expect(KONTO).not.toContain('dane.dzis');
  });

  it('„Finanse” prowadzą do Przepływów i Analiz, nie do przykładowego ekranu /finanse', () => {
    expect(KONTO).toContain("router.push('/przeplywy')");
    expect(KONTO).toContain("router.push('/analizy')");
    expect(KONTO).not.toContain("'/finanse'");
  });

  it('„Podłącz KSeF” stoi tylko w gałęzi trybu „przyklad”', () => {
    expect(KONTO.match(/wiecej\/ustawienia\/ksef/g)).toHaveLength(1);
    const galaz = KONTO.slice(KONTO.indexOf("if (karta.rodzaj === 'podlacz')"), KONTO.indexOf("if (karta.rodzaj === 'blad')"));
    expect(galaz).toContain('/wiecej/ustawienia/ksef');
    expect(galaz).not.toMatch(/kwota\(|KartaWyniku/);
  });
});
