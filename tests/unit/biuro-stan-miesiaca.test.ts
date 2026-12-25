import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DaneStanu } from '@/lib/biuro/miesiac-klienta-dane';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import { brakDlaKlienta } from '@/lib/biuro/widok-kwot';
import { domyslnyMiesiacBiura, miesiacBiura, miesiacTrwa, type StanFirmy, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import { czytajKlientowBezDostepu, czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { blad, dane, ok, SKLADKI, wyliczenie } from './helpers/miesiac-klienta';
import { daneZWiersza, kwotyZatwierdzone } from './helpers/stan-klientow';

/** Z-019 i Z-117: reguła stanu klienta, etapy, miesiąc z adresu i odczyt funkcji bazy. */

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
    ['bez KSeF, zatwierdzona', { ...bezKsef, ...wyslany }, 'do_decyzji'],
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
    ...(['firma', 'koszty', 'sprzedaz', 'pytania', 'nieWiem', 'wyliczenie', 'kwotyBiura', 'zapis', 'zatwierdzone'] as const).map((k): [string, Partial<DaneStanu>] => [k, { [k]: awaria }]),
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

  it('zatwierdzenie bez zapisanych kwot wymaga ponowienia, a nie wysłania', () => {
    const zmiany = { zatwierdzone: ok({ ...kwotyZatwierdzone(), kwoty: [] }) };
    expect(policz(niewyslany, '2026-11', zmiany)).toMatchObject({ stan: 'do_ponownego', etapy: { zatwierdzenie: 'otwarte', kwoty: 'otwarte' } });
  });

  it('faktura spółki bez przyjęcia w KSeF i korekta bez przyczyny nie trafiają na jej listę „Do obejrzenia”', () => {
    const f = { id: 'f', numer: 'FV/1', dataWystawienia: '2026-11-10', nettoGr: 100, waluta: 'PLN' };
    const pusto = { liczba: 1, nettoGr: 100, bezKwoty: 0, nieprzyjete: 1 };
    const sprzedaz = ok({ miesiac: pusto, poprzedni: pusto, korektyBezPrzyczyny: [f], bezPrzyjeciaWRoku: [f] });
    expect(policz({ ...spolka, ...komplet }, '2026-11', { sprzedaz })).toMatchObject({ stan: 'gotowy', powod: null });
    expect(policz({}, '2026-11', { sprzedaz }).stan).toBe('do_decyzji');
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

describe('miesiąc, który trwa (Z-080)', () => {
  it('23 grudnia 2026 działalność bez spraw ma za grudzień „trwa”, a za listopad „gotowy”', () => {
    expect(policz({}, '2026-12').stan).toBe('trwa');
    expect(policz({}, '2026-11').stan).toBe('gotowy');
  });

  it.each([
    ['2026-12', '2026-12-31T22:59:00Z', true],
    ['2026-12', '2026-12-31T23:00:00Z', false],
    ['2027-01', '2026-12-31T23:00:00Z', true],
    ['2026-06', '2026-06-30T21:59:00Z', true],
    ['2026-06', '2026-06-30T22:00:00Z', false],
  ])('koniec miesiąca według Warszawy: %s o %s', (miesiac, teraz, trwa) => {
    expect(miesiacTrwa(miesiac, new Date(teraz))).toBe(trwa);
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

describe('miesiąc z adresu', () => {
  const grudzien = new Date('2026-12-23T12:00:00Z');

  it.each([
    ['środek miesiąca', '2026-12-23T12:00:00Z', '2026-11'],
    ['1 stycznia w Warszawie, w UTC jeszcze 31 grudnia', '2026-12-31T23:30:00Z', '2026-12'],
    ['31 grudnia w Warszawie', '2026-12-31T22:30:00Z', '2026-11'],
    ['1 lipca w Warszawie (czas letni)', '2026-06-30T22:30:00Z', '2026-06'],
  ])('domyślny: %s', (_opis, teraz, oczekiwany) => {
    expect(domyslnyMiesiacBiura(new Date(teraz))).toBe(oczekiwany);
    expect(miesiacBiura(undefined, new Date(teraz))).toBe(oczekiwany);
  });

  it.each(['2026-12', '2026-11', '2025-01'])('poprawny: %s', (raw) => {
    expect(miesiacBiura(raw, grudzien)).toBe(raw);
  });

  it.each([
    '', '2026-13', '2026-00', '2026-1', '2026-10-01', ' 2026-10', '2026-10\n', 'abc', '0001-01', '1999-12', '2027-01',
  ])('niepoprawny albo przyszły daje domyślny: %j', (raw) => {
    expect(miesiacBiura(raw, grudzien)).toBe('2026-11');
  });

  it('powtórzony parametr daje domyślny', () => {
    expect(miesiacBiura(['2026-10', '2026-09'], grudzien)).toBe('2026-11');
  });
});

describe('czytajStanMiesiaca', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('woła funkcję raz, z pierwszym dniem miesiąca', async () => {
    const rpc = vi.fn(async () => ({ data: [wiersz()], error: null }));
    await expect(czytajStanMiesiaca({ rpc }, '2026-11')).resolves.toEqual({ ok: true, wiersze: [wiersz()] });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('biuro_stan_miesiaca', {
      p_miesiac: '2026-11-01',
      p_ksef_environment: 'test',
    });
  });

  it('podaje środowisko KSeF z konfiguracji', async () => {
    vi.stubEnv('KSEF_ENV', 'demo');
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    await czytajStanMiesiaca({ rpc }, '2026-11');
    expect(rpc).toHaveBeenCalledWith('biuro_stan_miesiaca', expect.objectContaining({ p_ksef_environment: 'demo' }));
  });

  it.each(['', 'prod'])('bez środowiska KSeF (%j) to błąd odczytu i baza nie jest pytana', async (srodowisko) => {
    vi.stubEnv('KSEF_ENV', srodowisko);
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    await expect(czytajStanMiesiaca({ rpc }, '2026-11')).resolves.toEqual({ ok: false, powod: 'odczyt' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['błąd bazy', async () => ({ data: null, error: { message: 'baza nie odpowiada' } })],
    ['wyjątek', async () => { throw new Error('sieć'); }],
    ['odpowiedź bez listy', async () => ({ data: null, error: null })],
    ['wiersz bez licznika', async () => ({ data: [{ ...wiersz(), pytania_otwarte: null }], error: null })],
    ['wiersz z nieznanym rodzajem', async () => ({ data: [{ ...wiersz(), rodzaj: 'inny' }], error: null })],
    ['wiersz bez starszych pytań', async () => ({ data: [{ ...wiersz(), starsze_pytania: undefined }], error: null })],
    ['wiersz bez najstarszego miesiąca pytań', async () => ({ data: [{ ...wiersz(), najstarszy_miesiac_pytan: undefined }], error: null })],
    ['wiersz bez daty wygaśnięcia certyfikatu', async () => ({ data: [{ ...wiersz(), ksef_certyfikat_wygasl_o: undefined }], error: null })],
    ['wiersz bez pola zatwierdzenia', async () => ({ data: [{ ...wiersz(), zatwierdzono_o: undefined }], error: null })],
  ])('%s to błąd odczytu, nie pusta lista', async (_opis, rpc) => {
    await expect(czytajStanMiesiaca({ rpc }, '2026-11')).resolves.toEqual({ ok: false, powod: 'odczyt' });
  });

  it('lista ucięta przez API na 1000 firm nie udaje pełnej', async () => {
    const lista = (n: number) => async () => ({ data: Array.from({ length: n }, () => wiersz()), error: null });
    await expect(czytajStanMiesiaca({ rpc: lista(1000) }, '2026-11')).resolves.toEqual({ ok: false, powod: 'za_duzo_firm' });
    await expect(czytajStanMiesiaca({ rpc: lista(999) }, '2026-11')).resolves.toMatchObject({ ok: true });
  });
});

describe('czytajKlientowBezDostepu (Z-080)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('oddaje liczbę z jednego wywołania funkcji bazy', async () => {
    const rpc = vi.fn(async () => ({ data: 2, error: null }));
    await expect(czytajKlientowBezDostepu({ rpc })).resolves.toBe(2);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('biuro_klienci_bez_dostepu', {});
  });

  it.each([
    ['błąd bazy', async () => ({ data: null, error: { message: 'baza nie odpowiada' } })],
    ['wyjątek', async () => { throw new Error('sieć'); }],
    ['brak liczby', async () => ({ data: null, error: null })],
    ['liczba ujemna', async () => ({ data: -1, error: null })],
    ['tekst', async () => ({ data: '2', error: null })],
  ])('%s to „nie wiadomo”, a nie zero', async (_opis, rpc) => {
    await expect(czytajKlientowBezDostepu({ rpc })).resolves.toBeNull();
  });
});
