import { describe, expect, it, vi } from 'vitest';

import { kwotyKlienta, UWAGA_ZDROWOTNEJ, UWAGA_ZUS, type PozycjaKlienta, type WyliczenieKlienta as DaneMiesiaca } from '@/lib/biuro/kwoty-miesiaca';
import { listaKontrolna } from '@/lib/biuro/lista-kontrolna';
import { przeszkody } from '@/lib/biuro/zatwierdzenie';
import { brakujace } from '@/lib/ksiegowosc/parametry';
import type { RodzajRozliczenia } from '@/lib/ksiegowosc/ten-miesiac';
import type { PozycjaPoliczona, PozycjaZeSkrotem } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { dane as daneKlienta, ok, WYNIK_RYCZALTU } from './helpers/miesiac-klienta';

/**
 * Kwoty miesiąca klienta biura (Z-023): jedna lista pozycji dla ekranów biura
 * i klienta. Kwoty z prawdziwego odczytu sprawdza `ksiegowosc-odbior-miesiaca.test.ts`.
 */

/** Podpisy w parametrach dochodzą z czasem, a testy Z-114 mówią o stanie sprzed podpisu. Pomocnik `bez-podpisu` jest już na `main`. */
vi.mock('@/lib/ksiegowosc/parametry', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/ksiegowosc/parametry')>();
  const pomocnik = await import('./helpers/bez-podpisu');
  return { ...prawdziwe, brakujace: (...[rok, sekcje]: Parameters<typeof prawdziwe.brakujace>) => pomocnik.brakujaceBezPodpisu(prawdziwe, rok, sekcje) };
});

const FUNDUSZ = 'składka na Fundusz Pracy czeka na potwierdzenie';
/** 20.12.2026 to niedziela, więc termin składek za listopad to poniedziałek 21.12. */
const TERMIN = { rodzaj: 'zus' as const, nominalny: '2026-12-20', faktyczny: '2026-12-21', przesuniety: true };

const pozycja = (rodzaj: RodzajRozliczenia, kwotaGr: number, z: Partial<PozycjaPoliczona> = {}): PozycjaZeSkrotem => ({
  ok: true, rodzaj, kwotaGr, termin: TERMIN, wejscia: {}, wejsciaHash: 'a'.repeat(64), ...(rodzaj === 'zus_spoleczne' ? { spoleczneBezFpGr: kwotaGr } : {}), ...z,
});
const dane = (...pozycje: PozycjaZeSkrotem[]) => ({ ok: true, wynik: WYNIK_RYCZALTU, pozycje, parametryWersja: 'w', rozliczenia: [], zaplatyReczne: [], przychodOdStycznia: { stan: 'znany' }, zaliczkiBezDnia: { stan: 'odczytane', niesprawdzone: [] } }) as unknown as DaneMiesiaca;
const znajdz = (lista: PozycjaKlienta[], rodzaj: PozycjaKlienta['rodzaj']) => lista.find((p) => p.rodzaj === rodzaj);

const SKLADKI = [pozycja('zus_spoleczne', 42_086), pozycja('zdrowotna', 49_835)];

describe('kwotyKlienta', () => {
  it('składki z kwotą i terminem po przesunięciu na dzień roboczy, podatek i VAT liczy program', () => {
    expect(kwotyKlienta(dane(...SKLADKI))).toEqual([
      { rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 42_086, termin: '2026-12-21', uwaga: UWAGA_ZUS },
      // Z-087: przy kwocie zdrowotnej stoi uwaga, czego program nie wie o jej podstawie.
      { rodzaj: 'zdrowotna', stan: 'kwota', kwotaGr: 49_835, termin: '2026-12-21', uwaga: UWAGA_ZDROWOTNEJ },
      { rodzaj: 'podatek_dochodowy', stan: 'liczy_program', tekst: 'liczy Twój program' },
      { rodzaj: 'vat', stan: 'liczy_program', tekst: 'liczy Twój program' },
    ]);
  });

  it.each(['ryczalt', 'pit'] as const)('kwota podatku (%s) i VAT z wejścia nie wychodzi, lista jest ta sama', (podatek) => {
    const lista = kwotyKlienta(dane(pozycja(podatek, 777_700), ...SKLADKI, pozycja('vat', 888_800)));
    expect(lista).toEqual(kwotyKlienta(dane(...SKLADKI)));
    expect(JSON.stringify(lista)).not.toMatch(/7777|8888/);
  });

  it('brak podpisu sekcji: „brak” z powodem z modułu, druga składka zostaje z kwotą', () => {
    const lista = kwotyKlienta(dane(SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: TERMIN, brak: 'Czekają na sprawdzenie.' }));
    expect(znajdz(lista, 'zdrowotna')).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: 'Czekają na sprawdzenie.' });
    expect(znajdz(lista, 'zus_spoleczne')).toMatchObject({ stan: 'kwota', kwotaGr: 42_086 });
  });

  it('błąd odczytu i miesiąc z samymi brakami: obie składki to „brak” z powodami, bez zera', () => {
    const lista = kwotyKlienta({ ok: false, braki: ['Nie udało się odczytać rozliczeń.', 'Drugi powód.'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true });
    for (const rodzaj of ['zus_spoleczne', 'zdrowotna'] as const) {
      expect(znajdz(lista, rodzaj)).toEqual({ rodzaj, stan: 'brak', powod: 'Nie udało się odczytać rozliczeń. Drugi powód.' });
    }
    expect(znajdz(lista, 'vat')).toMatchObject({ stan: 'liczy_program' });
    expect(JSON.stringify(lista)).not.toContain('kwotaGr');
  });

  it('brak pozycji w wyniku albo pusta lista powodów też ma powód', () => {
    const puste: DaneMiesiaca = { ok: false, braki: [], rozliczenia: [], zaplatyReczne: [] };
    for (const wejscie of [dane(), puste]) {
      for (const p of kwotyKlienta(wejscie).slice(0, 2)) expect(p).toMatchObject({ stan: 'brak', powod: expect.stringMatching(/\S/) });
    }
  });

  it('kwota zdrowotnej bez przychodu od stycznia albo bez parametrów roku w wyniku: „brak”, nie kwota (Z-102)', () => {
    for (const wynik of [{ ...WYNIK_RYCZALTU, zdrowotna: null }, { ...WYNIK_RYCZALTU, miesiac: '2031-11' }]) {
      const lista = kwotyKlienta({ ...dane(...SKLADKI), wynik } as unknown as DaneMiesiaca);
      expect(znajdz(lista, 'zdrowotna')).toEqual({ rodzaj: 'zdrowotna', stan: 'brak', powod: expect.stringMatching(/\S/) });
      expect(znajdz(lista, 'zus_spoleczne')).toMatchObject({ stan: 'kwota' });
    }
  });

  it('pozycja bez terminu to „brak” z powodem, także przy kwocie zero', () => {
    const lista = kwotyKlienta(dane(pozycja('zus_spoleczne', 0, { termin: null }), pozycja('zdrowotna', 49_835, { termin: null })));
    for (const p of lista.slice(0, 2)) expect(p).toEqual({ rodzaj: p.rodzaj, stan: 'brak', powod: expect.stringContaining('terminu') });
  });

  it('kwota zero (np. ulga na start) zostaje kwotą', () => {
    expect(znajdz(kwotyKlienta(dane(pozycja('zus_spoleczne', 0), SKLADKI[1])), 'zus_spoleczne')).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 0, termin: '2026-12-21' });
  });

  it('kwota ze składką na Fundusz Pracy wychodzi cała, a „brak” z modułu (np. bez stopy) zostaje „brakiem” (Z-150)', () => {
    const lista = kwotyKlienta(dane(pozycja('zus_spoleczne', 192_676, { spoleczneBezFpGr: 178_829 }), SKLADKI[1]!));
    expect(znajdz(lista, 'zus_spoleczne')).toEqual({ rodzaj: 'zus_spoleczne', stan: 'kwota', kwotaGr: 192_676, termin: '2026-12-21', uwaga: UWAGA_ZUS });
    const bezStopy = kwotyKlienta(dane({ ok: false, rodzaj: 'zus_spoleczne', termin: TERMIN, brak: FUNDUSZ }, SKLADKI[1]!));
    expect(znajdz(bezStopy, 'zus_spoleczne')).toEqual({ rodzaj: 'zus_spoleczne', stan: 'brak', powod: FUNDUSZ });
    expect(znajdz(bezStopy, 'zdrowotna')).toMatchObject({ stan: 'kwota' });
  });
});

/**
 * Z-114: stawki roku bez podpisu sprawdza FaktWay. Zdanie modułu („czekają na sprawdzenie przez
 * księgową”) jest dla klienta; księgowa w biurze brała je za polecenie dla siebie.
 */
describe('stawki roku, których FaktWay jeszcze nie sprawdził (Z-114)', () => {
  /** Zdanie prosto z modułu. */
  const zModulu = (rok: number, sekcja: 'ryczalt' | 'skala' | 'zus' | 'zdrowotna') =>
    brakujace(rok, [sekcja]).find((b) => b.powod === 'niesprawdzone')!.komunikat;
  const bezPodpisu = (rodzaj: RodzajRozliczenia, brak: string): PozycjaZeSkrotem => ({ ok: false, rodzaj, termin: TERMIN, brak });
  const bezKwot = (...braki: string[]): DaneMiesiaca => ({ ok: false, braki, rozliczenia: [], zaplatyReczne: [] });
  const wyliczenie = (d: DaneMiesiaca) => listaKontrolna(daneKlienta({ wyliczenie: ok(d) })).find((w) => w.id === 'wyliczenie')!.zdanie;

  const ZUS = 'Stawki na 2026 r. (składki ZUS) sprawdza jeszcze FaktWay, więc tej kwoty na razie nie pokazujemy. Biuro nie musi sprawdzać tych stawek.';
  const ZDROWOTNA = 'Stawki na 2026 r. (składka zdrowotna) sprawdza jeszcze FaktWay, więc tej kwoty na razie nie pokazujemy. Biuro nie musi sprawdzać tych stawek.';
  const OBIE = 'Stawki na 2026 r. (składki ZUS i składka zdrowotna) sprawdza jeszcze FaktWay, więc tych kwot na razie nie pokazujemy. Biuro nie musi sprawdzać tych stawek.';
  const powody = (d: DaneMiesiaca) => kwotyKlienta(d).flatMap((p) => (p.stan === 'brak' ? [p.powod] : []));

  it.each([
    ['obie składki bez podpisu', dane(bezPodpisu('zus_spoleczne', zModulu(2026, 'zus')), bezPodpisu('zdrowotna', zModulu(2026, 'zdrowotna')))],
    ['program nie ma żadnej kwoty', bezKwot(zModulu(2026, 'ryczalt'), zModulu(2026, 'zus'), zModulu(2026, 'zdrowotna'))],
  ])('%s: każda składka i „Wyliczenie” mówią, że sprawdza FaktWay, a zdanie w „Wyliczenie” jest jedno', (_opis, d) => {
    expect(powody(d)).toEqual([ZUS, ZDROWOTNA]);
    expect(wyliczenie(d)).toBe(`Policzone składki: 0 z 2. ${OBIE}`);
    expect(powody(d).join() + wyliczenie(d)).not.toMatch(/księgow|ryczałt/i);
  });

  it('powód przy zatwierdzaniu nie przeczy podpowiedzi o kwocie z programu biura (Z-103)', () => {
    const lista = przeszkody(daneKlienta({ wyliczenie: ok(bezKwot(zModulu(2026, 'ryczalt'), zModulu(2026, 'zus'), zModulu(2026, 'zdrowotna'))) }));
    const podpowiedz = 'Możesz wpisać kwotę z programu biura w części „Kwoty”.';
    expect(lista).toEqual(expect.arrayContaining([`Składki społeczne ZUS: brak kwoty. ${ZUS} ${podpowiedz}`, `Składka zdrowotna: brak kwoty. ${ZDROWOTNA} ${podpowiedz}`]));
    expect(lista.join(' ')).not.toMatch(/nic do zrobienia|księgow/i);
  });

  it('jedna sekcja bez podpisu: druga składka ma swój powód albo kwotę', () => {
    expect(wyliczenie(dane(bezPodpisu('zus_spoleczne', zModulu(2026, 'zus')), SKLADKI[1]!))).toBe(`Policzone składki: 1 z 2. ${ZUS}`);
    expect(powody(dane(bezPodpisu('zus_spoleczne', zModulu(2026, 'zus')), bezPodpisu('zdrowotna', 'Brak przychodu.')))).toEqual([ZUS, 'Brak przychodu.']);
  });

  it('styczeń przy skali: składki ZUS z nowego roku, zdrowotna z poprzedniego', () => {
    const d = dane(bezPodpisu('zus_spoleczne', zModulu(2027, 'zus')), bezPodpisu('zdrowotna', zModulu(2026, 'zdrowotna')));
    expect(wyliczenie(d)).toContain('Stawki na 2027 r. (składki ZUS) i na 2026 r. (składka zdrowotna) sprawdza jeszcze FaktWay, więc tych kwot');
  });

  it('rok, którego w programie nie ma, zostaje ze zdaniem modułu także obok sekcji bez podpisu', () => {
    const bezRoku = brakujace(2025, ['zdrowotna'])[0]!.komunikat;
    expect(powody(bezKwot(zModulu(2026, 'skala'), zModulu(2026, 'zus'), bezRoku))).toEqual([ZUS, bezRoku]);
  });

  it('jedyny powód to stawki podatku bez podpisu: zdanie o FaktWay, a nie nieudane liczenie', () => {
    const d = bezKwot(zModulu(2026, 'ryczalt'));
    const zdanie = 'Stawki na 2026 r. (ryczałt) sprawdza jeszcze FaktWay, więc tej kwoty na razie nie pokazujemy. Biuro nie musi sprawdzać tych stawek.';
    expect(powody(d)).toEqual([zdanie, zdanie]);
    expect(wyliczenie(d)).toBe(`Policzone składki: 0 z 2. ${zdanie}`);
  });

  it('treść spełnia NZ-TRESC-04: brak ma nazwę w pierwszym zdaniu i skutek, bez trybu rozkazującego', () => {
    for (const zdanie of [ZUS, ZDROWOTNA, OBIE]) {
      expect(zdanie.split('. ')[0]).toMatch(/Stawki/);
      expect(zdanie).toMatch(/kwot\p{L}* na razie nie pokazujemy/u);
      expect(zdanie).not.toMatch(/(?<!\p{L})(?:sprawdź|uzupełnij|wpisz|podpisz|potwierdź|musisz|należy|trzeba)(?!\p{L})|[–—]/iu);
    }
  });
});
