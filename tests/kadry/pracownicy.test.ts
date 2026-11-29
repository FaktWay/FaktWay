import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Kartoteka pracownika i umowa o pracę (plan kadr i płac, K9; inwarianty I-1,
 * I-9, I-11, I-14, I-15, I-17) na warstwie zapisu `lib/kadry/pracownicy.ts`.
 * Atrapa udaje tylko klienta bazy; walidacja i odmowy są prawdziwe.
 * Czerwień przed K9: modułu `lib/kadry/pracownicy.ts` nie ma.
 */

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { KadryOdmowaError } from '@/lib/kadry/osoby';
import {
  ocenGotowoscKartoteki,
  zapiszPracownika,
  zapiszUmoweOPrace,
  type WejscieUmowyOPrace,
} from '@/lib/kadry/pracownicy';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OSOBA = '22222222-2222-4222-8222-222222222222';
const PRACOWNIK = '33333333-3333-4333-8333-333333333333';
const kontekst = { tenantId: TENANT };

interface Wywolanie { tabela: string; operacja: string; wiersz?: Record<string, unknown> }

function atrapa(odpowiedz: { error?: { code: string; message: string } | null } = {}) {
  const wywolania: Wywolanie[] = [];
  const klient = {
    from(tabela: string) {
      const rekord: Wywolanie = { tabela, operacja: '' };
      wywolania.push(rekord);
      const lancuch: Record<string, unknown> = {};
      const wynik = () => Promise.resolve({ data: null, error: odpowiedz.error ?? null });
      Object.assign(lancuch, {
        insert: (wiersz: Record<string, unknown>) => { rekord.operacja = 'insert'; rekord.wiersz = wiersz; return lancuch; },
        select: () => lancuch,
        eq: () => lancuch,
        maybeSingle: wynik,
        single: wynik,
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => wynik().then(ok, ko),
      });
      return lancuch;
    },
  };
  return { klient: klient as never, wywolania };
}

const umowa: WejscieUmowyOPrace = {
  pracownikId: PRACOWNIK,
  rodzaj: 'nieokreslony',
  stanowisko: 'Specjalista',
  dataZawarcia: '2026-03-01',
  dataRozpoczeciaPracy: '2026-03-02',
  etat: { licznik: 1, mianownik: 1 },
  wynagrodzenieZasadniczeGr: 650_000,
};

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('zapis pracownika', () => {
  it('zapisuje kartotekę z oświadczeniami; bez oświadczeń zapisuje NULL (I-9)', async () => {
    const a = atrapa();
    const wynik = await zapiszPracownika(a.klient, kontekst, {
      osobaId: OSOBA,
      oswiadczenia: { kosztyUzyskania: 'podwyzszone', pit2Zlozony: true },
    });
    expect(wynik.pracownikId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.wywolania[0].wiersz).toMatchObject({
      tenant_id: TENANT, osoba_id: OSOBA, koszty_uzyskania: 'podwyzszone', pit2_zlozony: true,
    });
    const b = atrapa();
    await zapiszPracownika(b.klient, kontekst, { osobaId: OSOBA });
    expect(b.wywolania[0].wiersz).toMatchObject({ koszty_uzyskania: null, pit2_zlozony: null });
  });

  it('druga kartoteka tej samej osoby to odmowa z wyjściem, nie surowy błąd bazy', async () => {
    const { klient } = atrapa({ error: { code: '23505', message: 'duplicate key' } });
    const blad = (await zapiszPracownika(klient, kontekst, { osobaId: OSOBA }).catch((e) => e)) as KadryOdmowaError;
    expect(blad).toBeInstanceOf(KadryOdmowaError);
    expect(blad.kod).toBe('pracownik_istnieje');
    expect(blad.komunikat).toMatch(/kartotek/i);
  });

  it('wyłącznik wyłączony albo błąd jego odczytu: bez dotknięcia bazy (I-17)', async () => {
    const a = atrapa();
    wlaczone.wartosc = false;
    await expect(zapiszPracownika(a.klient, kontekst, { osobaId: OSOBA })).rejects.toMatchObject({ kod: 'kadry_wylaczone' });
    await expect(zapiszUmoweOPrace(a.klient, kontekst, umowa)).rejects.toMatchObject({ kod: 'kadry_wylaczone' });
    wlaczone.wartosc = new Error('baza niedostępna');
    await expect(zapiszPracownika(a.klient, kontekst, { osobaId: OSOBA })).rejects.toThrow();
    expect(a.wywolania).toHaveLength(0);
  });
});

describe('zapis umowy o pracę', () => {
  it('zapisuje umowę w groszach, bez danych osobowych (I-1, I-11)', async () => {
    const { klient, wywolania } = atrapa();
    const wynik = await zapiszUmoweOPrace(klient, kontekst, umowa);
    expect(wynik.umowaId).toMatch(/^[0-9a-f-]{36}$/);
    expect(wywolania[0].tabela).toBe('kadry_umowy_o_prace');
    expect(wywolania[0].wiersz).toMatchObject({
      tenant_id: TENANT, pracownik_id: PRACOWNIK, rodzaj: 'nieokreslony', stanowisko: 'Specjalista',
      etat_licznik: 1, etat_mianownik: 1, wynagrodzenie_zasadnicze_gr: 650_000, data_do: null,
    });
  });

  it('kwota z ułamkiem, zerowa i ujemna to odmowa przed bazą (I-1)', async () => {
    const { klient, wywolania } = atrapa();
    for (const zla of [10.5, 0, -1, Number.NaN]) {
      await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, wynagrodzenieZasadniczeGr: zla })).rejects.toMatchObject({ kod: 'zla_kwota' });
    }
    expect(wywolania).toHaveLength(0);
  });

  it('wymiar etatu: licznik i mianownik całkowite, licznik od 1 do mianownika', async () => {
    const { klient, wywolania } = atrapa();
    for (const etat of [{ licznik: 0, mianownik: 1 }, { licznik: 2, mianownik: 1 }, { licznik: 1.5, mianownik: 2 }, { licznik: 1, mianownik: 0 }]) {
      await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, etat })).rejects.toMatchObject({ kod: 'zly_etat' });
    }
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, etat: { licznik: 1, mianownik: 2 } })).resolves.toBeDefined();
    expect(wywolania).toHaveLength(1);
  });

  it('rodzaj a data końca: określony i próbna wymagają daty końca, nieokreślony jej nie ma', async () => {
    const { klient, wywolania } = atrapa();
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, rodzaj: 'okreslony' })).rejects.toMatchObject({ kod: 'brak_daty_konca' });
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, rodzaj: 'probna' })).rejects.toMatchObject({ kod: 'brak_daty_konca' });
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, dataDo: '2027-03-01' })).rejects.toMatchObject({ kod: 'zle_daty' });
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, rodzaj: 'okreslony', dataDo: '2026-03-01' })).rejects.toMatchObject({ kod: 'zle_daty' });
    expect(wywolania).toHaveLength(0);
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, rodzaj: 'okreslony', dataDo: '2027-03-01' })).resolves.toBeDefined();
  });

  it('brak stanowiska i zła data to odmowa z nazwą dokumentu', async () => {
    const { klient } = atrapa();
    const blad = (await zapiszUmoweOPrace(klient, kontekst, { ...umowa, stanowisko: '  ' }).catch((e) => e)) as KadryOdmowaError;
    expect(blad.kod).toBe('brak_stanowiska');
    expect(blad.komunikat).toMatch(/umow/i);
    await expect(zapiszUmoweOPrace(klient, kontekst, { ...umowa, dataZawarcia: '01.03.2026' })).rejects.toMatchObject({ kod: 'zle_daty' });
  });

  it('praca zaczęta przed datą zawarcia umowy: zapis z ostrzeżeniem, bez porady', async () => {
    const { klient } = atrapa();
    const wynik = await zapiszUmoweOPrace(klient, kontekst, { ...umowa, dataRozpoczeciaPracy: '2026-02-20' });
    expect(wynik.ostrzezenia).toHaveLength(1);
    expect(wynik.ostrzezenia[0]).toMatch(/przed zawarciem/i);
    expect((await zapiszUmoweOPrace(klient, kontekst, umowa)).ostrzezenia).toEqual([]);
  });
});

describe('gotowość kartoteki do listy płac (I-9, fail-closed z wyjściem)', () => {
  const pelny = { oswiadczenia: { kosztyUzyskania: 'zwykle' as const, pit2Zlozony: false } };
  const trwajaca = {
    rodzaj: 'nieokreslony' as const,
    dataRozpoczeciaPracy: '2026-03-02',
    dataDo: null,
    etat: { licznik: 1, mianownik: 1 },
    wynagrodzenieZasadniczeGr: 650_000,
  };

  it('komplet danych i obowiązująca umowa: gotowa', () => {
    expect(ocenGotowoscKartoteki(pelny, trwajaca, '2026-06-30')).toEqual({ gotowa: true, braki: [] });
  });

  it('brak oświadczenia o kosztach albo informacji PIT-2: brak z nazwą dokumentu i tym, co zrobić', () => {
    const wynik = ocenGotowoscKartoteki({ oswiadczenia: null }, trwajaca, '2026-06-30');
    expect(wynik.gotowa).toBe(false);
    expect(wynik.braki.map((b) => b.kod)).toEqual(['brak_kosztow', 'brak_pit2']);
    for (const b of wynik.braki) {
      expect(b.komunikat).toMatch(/uzupełnij|dodaj|podaj/i);
      expect(b.operator.length).toBeGreaterThan(10);
    }
    expect(wynik.braki[0].komunikat).toMatch(/koszt/i);
    expect(wynik.braki[1].komunikat).toContain('PIT-2');
  });

  it('brak umowy albo umowa poza dniem rozliczenia: brak, nie domyślne dane', () => {
    expect(ocenGotowoscKartoteki(pelny, null, '2026-06-30').braki.map((b) => b.kod)).toEqual(['brak_umowy']);
    expect(ocenGotowoscKartoteki(pelny, { ...trwajaca, dataRozpoczeciaPracy: '2026-07-01' }, '2026-06-30').braki.map((b) => b.kod)).toEqual(['umowa_nie_obowiazuje']);
    expect(ocenGotowoscKartoteki(pelny, { ...trwajaca, rodzaj: 'okreslony', dataDo: '2026-06-29' }, '2026-06-30').braki.map((b) => b.kod)).toEqual(['umowa_nie_obowiazuje']);
    expect(ocenGotowoscKartoteki(pelny, { ...trwajaca, rodzaj: 'okreslony', dataDo: '2026-06-30' }, '2026-06-30').gotowa).toBe(true);
  });
});

describe('teksty obszaru (I-15)', () => {
  it('komunikaty nie zalecają formy umowy ani nie nakazują płatności', () => {
    const kod = readFileSync(join(process.cwd(), 'lib', 'kadry', 'pracownicy.ts'), 'utf8');
    for (const zakazane of [/zalecamy/i, /najlepiej/i, /warto zawrzeć/i, /zapłać/i, /radzimy/i]) {
      expect(kod).not.toMatch(zakazane);
    }
  });
});
