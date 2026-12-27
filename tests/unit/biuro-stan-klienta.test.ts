import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import { porownajZJpk, type FakturaKsef } from '@/lib/biuro/kontrola-jpk';
import { zapiszKontroleJpk } from '@/lib/biuro/kontrola-jpk-zapis';
import type { DaneStanu } from '@/lib/biuro/miesiac-klienta-dane';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import type { StanFirmy, StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { BEZ_WYLICZENIA } from '@/lib/biuro/kwoty-miesiaca';
import { brakDlaKlienta } from '@/lib/biuro/widok-kwot';

import { blad, dane, kontrola, ok, SKLADKI, wyliczenie, zeStanemPrzychodu } from './helpers/miesiac-klienta';
import { daneZWiersza, kwotyZatwierdzone } from './helpers/stan-klientow';

/**
 * Z-117: stan i etapy firmy z danych miesiąca (`stanFirmy`). Pytania z innych miesięcy odrzuca już odczyt:
 * `biuro-miesiac-klienta-dane.test.ts`, „pytanie ze starszego miesiąca nie zmienia stanu”.
 */

const CZAS = '2026-12-05T10:00:00+00:00';

function wiersz(z: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow {
  return {
    tenant_id: 'firma-a',
    nazwa: 'Alfa',
    nip: '1234567890',
    rodzaj: 'dzialalnosc',
    pytania_otwarte: 0,
    najstarsze_pytanie_o: null,
    starsze_pytania: 0,
    najstarszy_miesiac_pytan: null,
    koszty_do_opisania: 0,
    dokumenty: 4,
    ksef_podlaczony: true,
    ksef_certyfikat_wygasl_o: null,
    dokumenty_komplet_o: null,
    dokumenty_komplet_kto: null,
    sprawdzone_wyjatki: [],
    zatwierdzono_o: null,
    zatwierdzil: null,
    kwoty_wyslano_o: null,
    ...z,
  };
}

const spolka = { rodzaj: 'spolka' } as const;
const komplet = { dokumenty_komplet_o: CZAS };
const pytanie = { pytania_otwarte: 1, najstarsze_pytanie_o: CZAS };
const koszt = { koszty_do_opisania: 1 };
const niewyslany = { zatwierdzono_o: CZAS };
const wyslany = { ...niewyslany, kwoty_wyslano_o: CZAS };
const bezKsef = { ksef_podlaczony: false };
const wygaslCertyfikat = { ...bezKsef, ksef_certyfikat_wygasl_o: '2026-11-10T10:00:00+00:00' };

const GRUDZIEN_23 = new Date('2026-12-23T12:00:00Z');
const policz = (zmiana: Partial<BiuroStanMiesiacaRow>, miesiac = '2026-11', zmiany: Partial<DaneStanu> = {}): StanFirmy =>
  stanFirmy(daneZWiersza(wiersz(zmiana), miesiac, zmiany), GRUDZIEN_23);
const awaria = { ...blad('Nie udało się odczytać.'), awaria: true as const };
const BEZ_ZDROWOTNEJ = wyliczenie([SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Brakuje przychodu.' }]);

describe('stanFirmy: jeden wynik, kolejność warunków', () => {
  it.each<[string, Partial<BiuroStanMiesiacaRow>, StanKlienta]>([
    ['działalność bez otwartych spraw', {}, 'gotowy'],
    ['działalność bez kompletu nie czeka na dokumenty', { dokumenty: 0 }, 'gotowy'],
    ['działalność: pytanie', pytanie, 'czeka'],
    ['działalność: sam nieopisany koszt z KSeF', koszt, 'do_decyzji'],
    ['działalność: pytanie i koszt naraz', { ...pytanie, ...koszt }, 'czeka'],
    ['działalność: zatwierdzony i niewysłany', niewyslany, 'do_wyslania'],
    ['działalność: zatwierdzony i wysłany', wyslany, 'zatwierdzony'],
    ['wysłany z nowym pytaniem znów czeka', { ...wyslany, ...pytanie }, 'czeka'],
    ['wysłany z nowym kosztem znów jest do decyzji', { ...wyslany, ...koszt }, 'do_decyzji'],
    ['spółka bez kompletu', spolka, 'brak_dokumentow'],
    ['spółka z kompletem', { ...spolka, ...komplet }, 'gotowy'],
    ['spółka bez kompletu i pytanie', { ...spolka, ...pytanie }, 'czeka'],
    ['spółka bez kompletu i koszt', { ...spolka, ...koszt }, 'do_decyzji'],
    ['spółka z kompletem i koszt', { ...spolka, ...komplet, ...koszt }, 'do_decyzji'],
    ['spółka: dawny zapis zatwierdzenia nic nie znaczy', { ...spolka, ...wyslany }, 'brak_dokumentow'],
    ['wysłane kwoty bez zatwierdzenia nie znaczą zatwierdzony', { kwoty_wyslano_o: CZAS }, 'gotowy'],
    ['działalność bez KSeF: biuro nie widzi faktur', bezKsef, 'do_decyzji'],
    ['bez KSeF i pytanie', { ...bezKsef, ...pytanie }, 'czeka'],
    ['bez KSeF, zatwierdzona i niewysłana', { ...bezKsef, ...niewyslany }, 'do_decyzji'],
    ['bez KSeF, zatwierdzona i wysłana (Z-177)', { ...bezKsef, ...wyslany }, 'zatwierdzony'],
    ['wygasły certyfikat po wysłaniu (Z-177)', { ...wygaslCertyfikat, ...wyslany }, 'zatwierdzony'],
    ['spółka bez KSeF: dawny zapis wysłania nie zastępuje kompletu', { ...spolka, ...bezKsef, ...wyslany }, 'brak_dokumentow'],
    ['bez KSeF, ale biuro oznaczyło komplet', { ...bezKsef, ...komplet }, 'gotowy'],
    ['wygasły certyfikat KSeF', wygaslCertyfikat, 'do_decyzji'],
    ['wygasły certyfikat, ale biuro oznaczyło komplet', { ...wygaslCertyfikat, ...komplet }, 'gotowy'],
    ['spółka: dokumenty są, ale kompletu nikt nie oznaczył', { ...spolka, dokumenty: 12 }, 'brak_dokumentow'],
    ['spółka bez KSeF i bez kompletu', { ...spolka, ...bezKsef }, 'brak_dokumentow'],
    ['spółka bez KSeF z kompletem', { ...spolka, ...bezKsef, ...komplet }, 'gotowy'],
  ])('%s', (_opis, zmiana, oczekiwany) => {
    expect(policz(zmiana).stan).toBe(oczekiwany);
    // Z-080: w miesiącu, który trwa, zmienia się tylko „gotowy”. Koniec miesiąca nie zasłania innych powodów, np. braku kwoty.
    expect(policz(zmiana, '2026-12').stan).toBe(oczekiwany === 'gotowy' ? 'trwa' : oczekiwany);
  });

  it.each<[string, Partial<DaneStanu>, string]>([
    ['inna kwota', { zatwierdzone: ok(kwotyZatwierdzone({ wyslano_o: CZAS, zdrowotna: 40_000 })) }, 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone.'],
    ['poprzednie biuro', { zatwierdzone: ok(kwotyZatwierdzone({ wyslano_o: CZAS, biuro_id: 'inne' })) }, 'Te kwoty zatwierdziło poprzednie biuro.'],
    ['nie ma już obu kwot', { wyliczenie: ok(BEZ_ZDROWOTNEJ) }, 'Teraz nie mamy obu kwot'],
  ])('do ponownego zatwierdzenia: %s', (_opis, zmiany, powod) => {
    const s = policz(wyslany, '2026-11', zmiany);
    expect(s).toMatchObject({ stan: 'do_ponownego', powod: expect.stringContaining(powod) });
    expect(s.etapy).toMatchObject({ zatwierdzenie: 'otwarte', kwoty: 'otwarte' });
    // Pytanie do klienta jest ważniejsze, a powód ponowienia zostaje w liczbie pozostałych.
    expect(policz({ ...wyslany, ...pytanie }, '2026-11', zmiany)).toMatchObject({ stan: 'czeka', pozostale: s.pozostale + 1 });
  });

  it('koniec miesiąca nie liczy się do powodów, a wysłany przed nim zostaje zatwierdzony', () => {
    expect(policz(wyslany, '2026-12')).toMatchObject({ stan: 'zatwierdzony', powod: null, pozostale: 0 });
    expect(policz({}, '2026-12')).toMatchObject({ stan: 'trwa', powod: null, pozostale: 0 });
    expect(policz(koszt, '2026-12')).toMatchObject({ stan: 'do_decyzji', pozostale: 0 });
  });

  it.each<[string, Partial<DaneStanu>]>([
    ...(['firma', 'koszty', 'sprzedaz', 'pytania', 'nieWiem', 'bezKosztu', 'wyliczenie', 'kwotyBiura', 'zapis', 'zatwierdzone'] as const).map((k): [string, Partial<DaneStanu>] => [k, { [k]: awaria }]),
    // `widziKwotyBiura` przy awarii oddaje „nie”, a moduł zasłania wtedy kwoty jak klientowi.
    ['sprawdzenie pracownika biura', { wyliczenie: ok(wyliczenie([SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: null, brak: brakDlaKlienta('zdrowotna') }])) }],
    ['wnętrze modułu', { wyliczenie: ok({ ok: false, braki: ['x'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true }) }],
  ])('awaria odczytu to „nieznany”, nigdy „gotowy” ani „do decyzji”: %s', (_opis, zmiany) => {
    for (const zmiana of [{}, koszt, wyslany]) expect(policz(zmiana, '2026-11', zmiany)).toMatchObject({ stan: 'nieznany', etapy: null });
  });

  it('otwarte pytanie widać mimo awarii innej części, a spółce awaria składek nie przeszkadza', () => {
    // Etapów wtedy nie znamy: z nieodczytanych kosztów wyszłoby „Przegląd: zrobione”.
    for (const k of ['koszty', 'zapis', 'zatwierdzone', 'wyliczenie'] as const) {
      expect(policz({ ...wyslany, ...pytanie }, '2026-11', { [k]: awaria })).toMatchObject({ stan: 'czeka', pytania: 1, etapy: null, komplet: null });
    }
    expect(policz({ ...spolka, ...komplet }, '2026-11', { sprzedaz: awaria, wyliczenie: awaria }).stan).toBe('gotowy');
    expect(policz({ ...spolka, ...komplet }, '2026-11', { koszty: awaria }).stan).toBe('nieznany');
  });

  it('nieodczytany początek współpracy to „nieznany”, a przychód do potwierdzenia to „do decyzji” (Z-121)', () => {
    const zPrzychodem = (stan: Parameters<typeof zeStanemPrzychodu>[1]) => ({ wyliczenie: ok(zeStanemPrzychodu(wyliczenie(), stan)) });
    const zdrowotna = ok([{ rodzaj: 'zdrowotna' as const, kwotaGr: 1, kto: 'Osoba Testowa', kiedy: CZAS }]);
    expect(policz({}, '2026-11', zPrzychodem({ stan: 'nieodczytany' })).stan).toBe('nieznany');
    expect(policz({}, '2026-11', { ...zPrzychodem({ stan: 'nieodczytany' }), kwotyBiura: zdrowotna }).stan).toBe('gotowy');
    expect(policz({}, '2026-11', zPrzychodem({ stan: 'niepewny', rok: '2026', odMiesiaca: '2026-10', klucz: 'k' })).stan).toBe('do_decyzji');
  });

  it('zatwierdzenie bez zapisanych kwot wymaga ponowienia, a nie wysłania', () => {
    const zmiany = { zatwierdzone: ok({ ...kwotyZatwierdzone(), kwoty: [] }) };
    expect(policz(niewyslany, '2026-11', zmiany)).toMatchObject({ stan: 'do_ponownego', etapy: { zatwierdzenie: 'otwarte', kwoty: 'otwarte' } });
  });

  it('faktura spółki bez przyjęcia w KSeF i korekta bez przyczyny nie trafiają na jej listę „Do obejrzenia”', () => {
    const f = { id: 'f', numer: 'FV/1', dataWystawienia: '2026-11-10', nettoGr: 100, waluta: 'PLN' };
    const pusto = { liczba: 1, nettoGr: 100, bezKwoty: 0, nieprzyjete: 1 };
    const sprzedaz = ok({ miesiac: pusto, poprzedni: pusto, faktury: [], korektyBezPrzyczyny: [f], bezPrzyjeciaWRoku: [{ ...f, szkic: null }] });
    expect(policz({ ...spolka, ...komplet }, '2026-11', { sprzedaz })).toMatchObject({ stan: 'gotowy', powod: null });
    expect(policz({}, '2026-11', { sprzedaz }).stan).toBe('do_decyzji');
  });

  it('wyłączony moduł to stan, a nie awaria: bez kwot biuro ma je wpisać, a z obiema miesiąc jest gotowy (Z-133)', () => {
    const bezModulu = { wyliczenie: ok({ ok: false as const, braki: [BEZ_WYLICZENIA], rozliczenia: [], zaplatyReczne: [] }) };
    const wpisane = ok((['zus_spoleczne', 'zdrowotna'] as const).map((rodzaj) => ({ rodzaj, kwotaGr: 1, kto: 'Osoba Testowa', kiedy: CZAS })));
    expect(policz({}, '2026-11', bezModulu)).toMatchObject({ stan: 'do_decyzji', powod: 'Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.' });
    expect(policz({}, '2026-11', { ...bezModulu, kwotyBiura: wpisane })).toMatchObject({ stan: 'gotowy', powod: null });
  });

  it('awaria modułu przy obu kwotach wpisanych przez biuro niczego nie blokuje', () => {
    const wpis = (rodzaj: 'zus_spoleczne' | 'zdrowotna') => ({ rodzaj, kwotaGr: 50_000, kto: 'Osoba', kiedy: CZAS });
    const zmiany = { wyliczenie: ok({ ok: false as const, braki: ['x'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true as const }), kwotyBiura: ok([wpis('zus_spoleczne'), wpis('zdrowotna')]) };
    expect(policz({}, '2026-11', zmiany).stan).toBe('gotowy');
  });

  it('poza zdaniem z powodem, które stoi też na stronie klienta, wynik nie ma żadnej kwoty', () => {
    const { powod: _powod, ...reszta } = stanFirmy(dane({ zatwierdzone: ok(kwotyZatwierdzone()) }), GRUDZIEN_23);
    expect(JSON.stringify(reszta)).not.toMatch(/42086|49835|kwota/i);
  });
});

describe('brak KSeF w wysłanym miesiącu (Z-177)', () => {
  const POWOD = 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają.';
  const zPrzyczyna = (przyczyna: string) => expect.stringContaining(przyczyna);

  it.each([['odłączony KSeF', bezKsef], ['wygasły certyfikat', wygaslCertyfikat]])('%s: miesiąc jest zamknięty, bez powodu i z etapem „Dokumenty”', (_opis, ksef) => {
    expect(policz({ ...ksef, ...wyslany })).toMatchObject({
      stan: 'zatwierdzony', powod: null, pozostale: 0, komplet: false,
      etapy: { dokumenty: 'zrobione', pytania: 'zrobione', przeglad: 'zrobione', zatwierdzenie: 'zrobione', kwoty: 'zrobione' },
    });
  });

  const jednaWyslana = kwotyZatwierdzone({ wyslano_o: CZAS });
  jednaWyslana.kwoty[1]!.wyslano_o = null;
  it.each<[string, Partial<BiuroStanMiesiacaRow>, Partial<DaneStanu>, StanKlienta, string, number]>([
    ['niezatwierdzony', {}, {}, 'do_decyzji', POWOD, 0],
    ['zatwierdzony i niewysłany', niewyslany, {}, 'do_decyzji', POWOD, 0],
    ['wysłana tylko jedna z dwóch kwot', wyslany, { zatwierdzone: ok(jednaWyslana) }, 'do_decyzji', POWOD, 0],
    ['wysłany, a kwoty są teraz inne', wyslany, { zatwierdzone: ok(kwotyZatwierdzone({ wyslano_o: CZAS, zdrowotna: 40_000 })) }, 'do_ponownego', 'Dane się zmieniły', 1],
    ['wysłany, a biuro cofnęło potem komplet', wyslany, { kompletCofniety: ok(true) }, 'do_decyzji', POWOD, 0],
    ['wysłany przez poprzednie biuro', wyslany, { zatwierdzone: ok(kwotyZatwierdzone({ wyslano_o: CZAS, biuro_id: 'inne' })) }, 'do_ponownego', 'Te kwoty zatwierdziło poprzednie biuro.', 1],
  ])('powód o KSeF i otwarte „Dokumenty” zostają: %s', (_opis, zmiana, zmiany, stan, powod, pozostale) => {
    expect(policz({ ...bezKsef, ...zmiana }, '2026-11', zmiany)).toMatchObject({ stan, powod: zPrzyczyna(powod), pozostale, etapy: { dokumenty: 'otwarte' } });
  });

  it.each<[string, Partial<BiuroStanMiesiacaRow>, StanKlienta, string, object]>([
    ['nowe pytanie do klienta', pytanie, 'czeka', '1 pytanie do klienta czeka na odpowiedź.', { pytania: 'otwarte' }],
    ['nowa pozycja „Do obejrzenia”', koszt, 'do_decyzji', '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.', { przeglad: 'otwarte' }],
  ])('%s w wysłanym miesiącu dalej zmienia stan, tak samo jak przy działającym KSeF', (_opis, sprawa, stan, powod, etap) => {
    const s = policz({ ...bezKsef, ...wyslany, ...sprawa });
    expect(s).toMatchObject({ stan, powod, pozostale: 0, etapy: etap });
    expect(s).toEqual(policz({ ...wyslany, ...sprawa }));
  });

  it('spółka z wysłanymi kwotami z czasu, gdy była działalnością, dalej czeka na komplet', () => {
    const zatwierdzone = ok(kwotyZatwierdzone({ wyslano_o: CZAS }));
    expect(policz({ ...spolka, ...bezKsef, ...wyslany }, '2026-11', { zatwierdzone })).toMatchObject({ stan: 'brak_dokumentow', etapy: { dokumenty: 'otwarte' } });
  });

  it('nieudany odczyt zatwierdzenia, kosztów albo zapisu miesiąca nie udaje zamkniętego miesiąca', () => {
    for (const k of ['zatwierdzone', 'koszty', 'sprzedaz', 'zapis', 'firma', 'kompletCofniety'] as const) expect(policz({ ...bezKsef, ...wyslany }, '2026-11', { [k]: awaria }).stan).toBe('nieznany');
  });
});

describe('miesiąc, który trwa (Z-080)', () => {
  it('23 grudnia 2026 działalność bez spraw ma za grudzień „trwa”, a za listopad „gotowy”', () => {
    expect(policz({}, '2026-12').stan).toBe('trwa');
    expect(policz({}, '2026-11').stan).toBe('gotowy');
  });
});

describe('etapy: każdy osobno', () => {
  const zrobione = {
    dokumenty: 'zrobione',
    pytania: 'zrobione',
    przeglad: 'zrobione',
    zatwierdzenie: 'otwarte',
    kwoty: 'otwarte',
  };
  it.each<[string, Partial<BiuroStanMiesiacaRow>, Partial<typeof zrobione>]>([
    ['działalność bez spraw: dokumenty nie wymagają oznaczenia', {}, {}],
    ['działalność bez KSeF', bezKsef, { dokumenty: 'otwarte' }],
    ['bez KSeF, ale biuro oznaczyło komplet', { ...bezKsef, ...komplet }, {}],
    ['pytanie', pytanie, { pytania: 'otwarte' }],
    ['koszt', koszt, { przeglad: 'otwarte' }],
    ['pytanie i koszt', { ...pytanie, ...koszt }, { pytania: 'otwarte', przeglad: 'otwarte' }],
    ['zatwierdzony', niewyslany, { zatwierdzenie: 'zrobione' }],
    ['kwoty wysłane', wyslany, { zatwierdzenie: 'zrobione', kwoty: 'zrobione' }],
  ])('%s', (_opis, zmiana, roznica) => {
    expect(policz(zmiana).etapy).toEqual({ ...zrobione, ...roznica });
  });

  // Z-031: miesiąca spółki nikt nie zatwierdza (Z-035) i nie wysyła jej kwot (Z-054), więc te etapy nigdy by się nie zamknęły.
  const trzy = { dokumenty: 'zrobione', pytania: 'zrobione', przeglad: 'zrobione' };
  it.each<[string, Partial<BiuroStanMiesiacaRow>, Partial<typeof trzy>]>([
    ['bez kompletu', {}, { dokumenty: 'otwarte' }],
    ['z kompletem', komplet, {}],
    ['bez KSeF z kompletem', { ...bezKsef, ...komplet }, {}],
    ['pytanie i koszt', { ...komplet, ...pytanie, ...koszt }, { pytania: 'otwarte', przeglad: 'otwarte' }],
    ['z zapisem zatwierdzenia i wysłania w bazie', wyslany, { dokumenty: 'otwarte' }],
  ])('spółka ma tylko trzy etapy: %s', (_opis, zmiana, roznica) => {
    const stany = policz({ ...spolka, ...zmiana }).etapy!;
    expect(stany).toEqual({ ...trzy, ...roznica });
    expect(Object.keys(stany)).toEqual(['dokumenty', 'pytania', 'przeglad']);
  });
});

describe('wynik kontroli JPK_V7M (Z-167)', () => {
  const zKontrola = (o: Parameters<typeof kontrola>[0], doszlo: number | null = 0): Partial<DaneStanu> => ({ kontrolaJpk: ok({ wynik: kontrola(o), doszlo }) });

  it.each<[string, Partial<DaneStanu>, string | null]>([
    ['błąd', zKontrola({ zgodnych: 2, bledow: 1 }), 'Kontrola JPK_V7M: błędy: 1.'],
    ['niezgodna kwota', zKontrola({ zgodnych: 2, niezgodnych_kwot: 1 }), 'Kontrola JPK_V7M: niezgodne kwoty: 1.'],
    ['błędy i niezgodne kwoty', zKontrola({ zgodnych: 0, bledow: 2, niezgodnych_kwot: 1 }), 'Kontrola JPK_V7M: błędy: 2, niezgodne kwoty: 1.'],
    ['do sprawdzenia', zKontrola({ zgodnych: 1, do_sprawdzenia: 2, wierszy_do_sprawdzenia: 1 }), null],
    ['sama informacja', zKontrola({ zgodnych: 2, informacji: 1 }), null],
    ['kontrola zgodna', zKontrola({}), null],
    ['kontrola zgodna, a po niej doszła faktura', zKontrola({}, 1), null],
    ['brak kontroli', { kontrolaJpk: ok(null) }, null],
    ['błąd, a po kontroli doszła faktura', zKontrola({ zgodnych: 2, bledow: 1 }, 1), 'Kontrola JPK_V7M: błędy: 1. Po kontroli doszła 1 faktura, wgraj plik jeszcze raz.'],
    ['błąd, a po kontroli ubyła faktura', zKontrola({ zgodnych: 2, bledow: 1 }, -1), 'Kontrola JPK_V7M: błędy: 1. Po kontroli zmieniła się lista faktur tego miesiąca, wgraj plik jeszcze raz.'],
    ['błąd, a faktur nie udało się policzyć', zKontrola({ zgodnych: 2, bledow: 1 }, null), 'Kontrola JPK_V7M: błędy: 1.'],
    ['błąd z kontroli, gdy firma była działalnością', zKontrola({ zgodnych: 2, bledow: 1, tryb: 'dopasowanie' }), 'Kontrola JPK_V7M: błędy: 1. Od tej kontroli zmienił się rodzaj klienta, wgraj plik jeszcze raz.'],
  ])('%s', (_opis, zmiany, powod) => {
    expect(policz({ ...spolka, ...komplet }, '2026-11', zmiany)).toMatchObject({ stan: powod === null ? 'gotowy' : 'do_decyzji', powod, doKontroliJpk: powod !== null });
  });

  it('nieudany odczyt: „nieznany” zamiast „niczego nie brakuje”, a znany powód zostaje', () => {
    const zmiany = { kontrolaJpk: awaria };
    for (const zmiana of [{}, niewyslany, wyslany, spolka, { ...spolka, ...komplet }]) expect(policz(zmiana, '2026-11', zmiany)).toMatchObject({ stan: 'nieznany', powod: null });
    for (const zmiana of [koszt, pytanie, bezKsef, { ...spolka, ...koszt }]) expect(policz(zmiana, '2026-11', zmiany)).toEqual(policz(zmiana));
  });

  it('różnica potwierdzona w kontroli nie jest już sprawą: nowy zapis ma ją w „do sprawdzenia”', async () => {
    const numerKsef = '1234567890-20261110-010000000001-AB';
    const tresc = { rodzaj: 'VAT', dostawa: { dzien: '2026-11-10' }, stawki: ['23'], waluta: 'PLN', polskieFirmy: true, metodaKasowa: false, marza: false, doParagonu: false };
    const faktura: FakturaKsef = {
      kierunek: 'sprzedaz', numerKsef, numerDokumentu: 'FV/1', kontrahent: 'Klient Testowy', nipKontrahenta: '5252241585', dataWystawienia: '2026-11-10', dataSprzedazy: null, nettoGr: 100_000, vatGr: 23_000, tresc,
    };
    const naglowek = { kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2026, miesiac: 11, cel: 'zlozenie' as const };
    const porownanie = porownajZJpk({ nip: '1234567890', miesiac: '2026-11', faktury: [faktura], rodzaj: 'spolka' }, { naglowek, sprzedaz: [], zakupy: [] });
    if (!porownanie.ok) throw new Error(porownanie.komunikat);
    const { dopasowanie } = porownanie;
    /** Stan po zapisaniu tej oceny: liczby idą przez prawdziwy zapis, a do bazy trafia to, co dostaje funkcja. */
    const poZapisie = async (wyjatki: string[]) => {
      const rpc = vi.fn(async (_nazwa: string, _argumenty: Record<string, unknown>) => ({ error: null }));
      const ocena = ocenJpk(dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki });
      await zapiszKontroleJpk({ rpc } as unknown as SupabaseClient, 'firma-a', '2026-11', { ocena, fakturMiesiaca: 1, plikSha256: 'a'.repeat(64) });
      const a = rpc.mock.calls[0]![1] as Record<string, number>;
      const wynik = { faktur: a.p_faktur, zgodnych: a.p_zgodnych, bledow: a.p_bledow, niezgodnych_kwot: a.p_niezgodnych_kwot, do_sprawdzenia: a.p_do_sprawdzenia, informacji: a.p_informacji };
      return policz({ ...spolka, ...komplet }, '2026-11', zKontrola(wynik));
    };
    expect(await poZapisie([])).toMatchObject({ stan: 'do_decyzji', powod: 'Kontrola JPK_V7M: błędy: 1.' });
    expect(await poZapisie([numerKsef])).toMatchObject({ stan: 'gotowy', powod: null });
  });
});
