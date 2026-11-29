import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KADRY_KLUCZ_ENV, zaszyfrujDaneOsobowe } from '@/lib/kadry/dane-osobowe';

/**
 * Odczyt z bazy i przygotowanie zgłoszenia ZUS (plan kadr i płac, K11; I-9,
 * I-11, I-17). Atrapa udaje tylko klienta bazy. Czerwień przed K11: modułu
 * `lib/kadry/zgloszenia/przygotuj.ts` nie ma.
 */
const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { KadryOdmowaError } from '@/lib/kadry/osoby';
import { REJESTR_ZGLOSZEN_ZUS } from '@/lib/kadry/zgloszenia/rejestr';
import { przygotujZgloszenieDlaUmowy } from '@/lib/kadry/zgloszenia/przygotuj';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OSOBA = '22222222-2222-4222-8222-222222222222';
const PRACOWNIK = '33333333-3333-4333-8333-333333333333';
const UMOWA = '55555555-5555-4555-8555-555555555555';
const kontekst = { tenantId: TENANT };
const PODPISANY = { ...REJESTR_ZGLOSZEN_ZUS, sprawdzila: { kto: 'Księgowa Testowa', data: '2026-11-30' } };

function atrapa(tabele: Record<string, unknown>) {
  const odczyty: string[] = [];
  const klient = {
    from(tabela: string) {
      odczyty.push(tabela);
      const l: Record<string, unknown> = {};
      const wynik = () => Promise.resolve({ data: tabele[tabela] ?? null, error: null });
      Object.assign(l, { select: () => l, eq: () => l, maybeSingle: wynik });
      return l;
    },
  };
  return { klient: klient as never, odczyty };
}

function dane() {
  return {
    kadry_umowy_o_prace: { pracownik_id: PRACOWNIK, rodzaj: 'nieokreslony', data_rozpoczecia_pracy: '2026-03-02', data_do: null, etat_licznik: 1, etat_mianownik: 1 },
    kadry_pracownicy: { osoba_id: OSOBA },
    kadry_osoby: {
      imie: 'Jan', nazwisko: 'Testowy',
      dane_osobowe_enc: zaszyfrujDaneOsobowe({ pesel: '44051401359' }, { tenantId: TENANT, osobaId: OSOBA }),
      // odczytajDaneOsoby czyta tę samą tabelę
    },
  };
}

beforeEach(() => {
  wlaczone.wartosc = true;
  process.env[KADRY_KLUCZ_ENV] = 'k'.repeat(40);
});

describe('przygotujZgloszenieDlaUmowy', () => {
  it('niepodpisany rejestr: odmowa przed jakimkolwiek odczytem danych osobowych (I-11, I-9)', async () => {
    const a = atrapa(dane());
    const w = await przygotujZgloszenieDlaUmowy(a.klient, kontekst, { umowaId: UMOWA, rodzaj: 'ZUA', dzis: '2026-03-02' }, REJESTR_ZGLOSZEN_ZUS);
    expect(w.ok).toBe(false);
    expect(a.odczyty).toEqual([]);
  });

  it('podpisany rejestr: składa zestawienie z danych umowy, kartoteki i odszyfrowanego PESEL', async () => {
    const a = atrapa(dane());
    const w = await przygotujZgloszenieDlaUmowy(a.klient, kontekst, { umowaId: UMOWA, rodzaj: 'ZUA', dzis: '2026-03-02' }, PODPISANY);
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    const pola = Object.fromEntries(w.zgloszenie.pola.map((p) => [p.nazwa, p.wartosc]));
    expect(pola['PESEL']).toBe('44051401359');
    expect(pola['Imię']).toBe('Jan');
    expect(w.zgloszenie.dataZdarzenia).toBe('2026-03-02');
  });

  it('brak umowy w tej firmie to odmowa nie_znaleziono, nie wyjątek', async () => {
    const d = dane();
    const a = atrapa({ ...d, kadry_umowy_o_prace: null });
    const blad = (await przygotujZgloszenieDlaUmowy(a.klient, kontekst, { umowaId: UMOWA, rodzaj: 'ZUA', dzis: '2026-03-02' }, PODPISANY).catch((e) => e)) as KadryOdmowaError;
    expect(blad).toBeInstanceOf(KadryOdmowaError);
    expect(blad.kod).toBe('nie_znaleziono');
  });

  it('wyłączony moduł odmawia, błąd odczytu wyłącznika leci dalej (I-17)', async () => {
    const a = atrapa(dane());
    wlaczone.wartosc = false;
    const blad = (await przygotujZgloszenieDlaUmowy(a.klient, kontekst, { umowaId: UMOWA, rodzaj: 'ZUA', dzis: '2026-03-02' }, PODPISANY).catch((e) => e)) as KadryOdmowaError;
    expect(blad.kod).toBe('kadry_wylaczone');
    wlaczone.wartosc = new Error('baza padła');
    await expect(przygotujZgloszenieDlaUmowy(a.klient, kontekst, { umowaId: UMOWA, rodzaj: 'ZUA', dzis: '2026-03-02' }, PODPISANY)).rejects.toThrow('baza padła');
    expect(a.odczyty).toEqual([]);
  });
});
