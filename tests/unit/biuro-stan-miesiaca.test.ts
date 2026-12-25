import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { domyslnyMiesiacBiura, miesiacBiura, miesiacTrwa } from '@/lib/biuro/stan-miesiaca';
import { czytajKlientowBezDostepu, czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

/** Z-019: miesiąc z adresu i odczyt funkcji bazy. Reguła stanu: `biuro-stan-klienta.test.ts`. */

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

describe('miesiąc, który trwa (Z-080)', () => {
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
