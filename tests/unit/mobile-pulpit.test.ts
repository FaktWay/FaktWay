/**
 * Pulpit aplikacji na prawdziwym koncie (Z-045). Logika leży w pliku bez React
 * Native (`mobile/src/lib/pulpit.ts`) i działa na odpowiedziach `GET /pulpit`
 * i `GET /ksiegowosc`. Ekran jest w osobnym workspace, więc to, czego używa,
 * sprawdza odczyt źródła (jak `mobile-pasek-formularza-duzy-tekst.test.ts`).
 *
 * Czerwone przed zmianą: prawdziwe konto widziało na Pulpicie przykładowy
 * „Zysk w listopadzie”, przykładowe terminy i inicjały.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { PozycjaRozliczeniaTelefonu } from '../../mobile/src/lib/api/kontrakt';
import type { PulpitFirmy, PulpitPrzykladowy } from '../../mobile/src/lib/api/kontrakt-pulpit';
import { doZaplatyGr } from '../../mobile/src/lib/do-zaplaty';
import { inicjalyFirmy, kartaPulpitu, terminyPulpitu } from '../../mobile/src/lib/pulpit';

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
  rodzaj: 'spoleczne',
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
          { rodzaj: 'spoleczne', nazwa: 'ZUS społeczne', kwotaGr: 100_000 },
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
    for (const zrodlo of [KONTO, plik('lib/pulpit.ts'), plik('lib/do-zaplaty.ts')]) expect(zrodlo).not.toContain('dane-przykladowe');
  });

  it('konto z bazy dostaje tę wersję przed wersją przykładową', () => {
    expect(EKRAN).toMatch(/if \(konto\) return <PulpitKonta key=\{konto\.firma\?\.id \?\? ''\} konto=\{konto\} \/>;\s+return <PulpitPrzyklad \/>;/);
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
