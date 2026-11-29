import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * K10, warstwa zapisu listy płac (`lib/kadry/lista-plac.ts`): I-6, I-9, I-13,
 * I-17. Atrapa udaje tylko klienta bazy (odpowiedzi per tabela i operacja);
 * rachunki, odmowy i sumy narastające są prawdziwe. Czerwień przed K10:
 * modułu `lib/kadry/lista-plac.ts` nie ma.
 */
const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { KadryOdmowaError } from '@/lib/kadry/osoby';
import { przygotujListePlac, zapiszPotracenie, zatwierdzListePlac } from '@/lib/kadry/lista-plac';
import { REJESTR_PLAC_PODPISANY } from './pomocnicze-place';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PRACOWNIK = '33333333-3333-4333-8333-333333333333';
const UMOWA = '44444444-4444-4444-8444-444444444444';
const LISTA = '55555555-5555-4555-8555-555555555555';
const kontekst = { tenantId: TENANT };

interface Wywolanie { tabela: string; operacja: string; wiersz?: unknown; opcje?: unknown; zakres?: [number, number] }
type Odpowiedzi = Record<string, { data?: unknown | ((zakres: [number, number] | null) => unknown); error?: { code: string; message: string } | null }>;

function atrapa(odpowiedzi: Odpowiedzi = {}) {
  const wywolania: Wywolanie[] = [];
  const klient = {
    from(tabela: string) {
      const rekord: Wywolanie = { tabela, operacja: 'select' };
      wywolania.push(rekord);
      const lancuch: Record<string, unknown> = {};
      const wynik = () => {
        const o = odpowiedzi[`${tabela}:${rekord.operacja}`] ?? {};
        const dane = typeof o.data === 'function' ? (o.data as (z: [number, number] | null) => unknown)(rekord.zakres ?? null) : o.data;
        return Promise.resolve({ data: dane ?? [], error: o.error ?? null });
      };
      const jeden = () => wynik().then((r) => ({ data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error }));
      Object.assign(lancuch, {
        insert: (wiersz: unknown) => { rekord.operacja = 'insert'; rekord.wiersz = wiersz; return lancuch; },
        update: (wiersz: unknown) => { rekord.operacja = 'update'; rekord.wiersz = wiersz; return lancuch; },
        upsert: (wiersz: unknown, opcje: unknown) => { rekord.operacja = 'upsert'; rekord.wiersz = wiersz; rekord.opcje = opcje; return lancuch; },
        select: () => lancuch,
        eq: () => lancuch,
        in: () => lancuch,
        neq: () => lancuch,
        order: () => lancuch,
        range: (od: number, doIdx: number) => { rekord.zakres = [od, doIdx]; return lancuch; },
        maybeSingle: jeden,
        single: jeden,
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => wynik().then(ok, ko),
      });
      return lancuch;
    },
  };
  return { klient: klient as never, wywolania };
}

const pracownik = { id: PRACOWNIK, koszty_uzyskania: 'zwykle', pit2_zlozony: true, ulga_dla_mlodych: false };
const umowa = {
  id: UMOWA, pracownik_id: PRACOWNIK, data_rozpoczecia_pracy: '2026-01-01', data_do: null,
  etat_licznik: 1, etat_mianownik: 1, wynagrodzenie_zasadnicze_gr: 800_000,
};
const wejscie = { okres: '2026-06', dataWyplaty: '2026-07-10', stopaWypadkowaPb: 167 };
const BAZOWE: Odpowiedzi = {
  'kadry_pracownicy:select': { data: [pracownik] },
  'kadry_umowy_o_prace:select': { data: [umowa] },
};

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('przygotowanie listy płac', () => {
  it('wyłącznik wyłączony albo błąd jego odczytu: bez dotknięcia bazy (I-17)', async () => {
    const a = atrapa(BAZOWE);
    wlaczone.wartosc = false;
    await expect(przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY)).rejects.toMatchObject({ kod: 'kadry_wylaczone' });
    wlaczone.wartosc = new Error('baza niedostępna');
    await expect(przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY)).rejects.toThrow();
    expect(a.wywolania).toHaveLength(0);
  });

  it('zapisuje szkic i pozycję w groszach, bez zatwierdzania', async () => {
    const a = atrapa(BAZOWE);
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok).toBe(true);
    const naglowek = a.wywolania.find((w) => w.tabela === 'kadry_listy_plac' && w.operacja === 'insert');
    expect(naglowek?.wiersz).toMatchObject({ tenant_id: TENANT, okres: '2026-06', data_wyplaty: '2026-07-10', stopa_wypadkowa_pb: 167 });
    expect(naglowek?.wiersz).not.toHaveProperty('status');
    const pozycje = a.wywolania.find((w) => w.tabela === 'kadry_listy_plac_pozycje' && w.operacja === 'upsert');
    const wiersz = (pozycje?.wiersz as Array<Record<string, unknown>>)[0];
    expect(wiersz).toMatchObject({
      tenant_id: TENANT, pracownik_id: PRACOWNIK, umowa_id: UMOWA,
      brutto_gr: 800_000, netto_gr: 578_391, do_wyplaty_gr: 578_391, zaliczka_gr: 49_800, koszt_pracodawcy_gr: 963_840,
    });
    expect(pozycje?.opcje).toMatchObject({ onConflict: 'lista_id,pracownik_id' });
  });

  it('kolejność: nagłówek (znacznik czasu przeliczenia) przed odczytem danych i zapisem pozycji (I-13)', async () => {
    const a = atrapa(BAZOWE);
    await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    const idx = (tabela: string, op: string) => a.wywolania.findIndex((w) => w.tabela === tabela && w.operacja === op);
    expect(idx('kadry_listy_plac', 'insert')).toBeLessThan(idx('kadry_pracownicy', 'select'));
    expect(idx('kadry_pracownicy', 'select')).toBeLessThan(idx('kadry_listy_plac_pozycje', 'upsert'));
  });

  it('ponowienie po zapisie nagłówka: istniejący szkic jest aktualizowany, nie dublowany (I-13)', async () => {
    const a = atrapa({ ...BAZOWE, 'kadry_listy_plac:select': { data: [{ id: LISTA, status: 'szkic', koryguje_id: null, okres: '2026-06' }] } });
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok && wynik.listaId).toBe(LISTA);
    expect(a.wywolania.some((w) => w.tabela === 'kadry_listy_plac' && w.operacja === 'insert')).toBe(false);
    expect(a.wywolania.some((w) => w.tabela === 'kadry_listy_plac' && w.operacja === 'update')).toBe(true);
  });

  it('lista zatwierdzona za ten okres: odmowa z wyjściem, bez zapisu pozycji (I-6)', async () => {
    const a = atrapa({ ...BAZOWE, 'kadry_listy_plac:select': { data: [{ id: LISTA, status: 'zatwierdzona', koryguje_id: null, okres: '2026-06' }] } });
    const blad = (await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY).catch((e) => e)) as KadryOdmowaError;
    expect(blad).toBeInstanceOf(KadryOdmowaError);
    expect(blad.komunikat).toMatch(/zatwierdzon/);
    expect(blad.komunikat).toMatch(/koryguj/i);
    expect(a.wywolania.some((w) => w.tabela === 'kadry_listy_plac_pozycje' && w.operacja === 'upsert')).toBe(false);
  });

  it('rejestr produkcyjny bez podpisu księgowej: odmowa dla pracownika, nic nie zapisane w pozycjach (I-9)', async () => {
    const a = atrapa(BAZOWE);
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie);
    expect(wynik.ok).toBe(false);
    if (!wynik.ok) {
      expect(wynik.odmowy[0].pracownikId).toBe(PRACOWNIK);
      expect(wynik.odmowy[0].odmowa.powod).toBe('niesprawdzone');
    }
    expect(a.wywolania.some((w) => w.tabela === 'kadry_listy_plac_pozycje' && w.operacja === 'upsert')).toBe(false);
  });

  it('jedna odmowa blokuje całą listę (brak oświadczenia pracownika)', async () => {
    const a = atrapa({ ...BAZOWE, 'kadry_pracownicy:select': { data: [{ ...pracownik, koszty_uzyskania: null }] } });
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok).toBe(false);
    if (!wynik.ok) expect(wynik.odmowy[0].odmowa.powod).toBe('brak_oswiadczenia_o_kosztach');
    expect(a.wywolania.some((w) => w.tabela === 'kadry_listy_plac_pozycje' && w.operacja === 'upsert')).toBe(false);
  });

  it('pracownik bez umowy obejmującej okres nie wchodzi na listę, a umowa z częścią miesiąca blokuje', async () => {
    const poza = atrapa({ ...BAZOWE, 'kadry_umowy_o_prace:select': { data: [{ ...umowa, data_rozpoczecia_pracy: '2026-08-01' }] } });
    const w1 = await przygotujListePlac(poza.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(w1.ok && w1.pozycji).toBe(0);
    const czesc = atrapa({ ...BAZOWE, 'kadry_umowy_o_prace:select': { data: [{ ...umowa, data_do: '2026-06-15' }] } });
    const w2 = await przygotujListePlac(czesc.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(w2.ok).toBe(false);
    if (!w2.ok) expect(w2.odmowy[0].odmowa.powod).toBe('niepelny_miesiac');
  });

  it('odczyty stronicowane po 1000 wierszy: pełna strona wymusza kolejne zapytanie (PostgREST tnie odpowiedź)', async () => {
    const dodatkowe = Array.from({ length: 1200 }, (_, i) => ({ ...pracownik, id: `p-${i}` }));
    const a = atrapa({
      ...BAZOWE,
      'kadry_pracownicy:select': { data: (zakres: [number, number] | null) => (zakres ? dodatkowe.slice(zakres[0], zakres[1] + 1) : dodatkowe) },
    });
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    const zapytania = a.wywolania.filter((w) => w.tabela === 'kadry_pracownicy' && w.operacja === 'select');
    expect(zapytania.map((z) => z.zakres)).toEqual([[0, 999], [1000, 1999]]);
    expect(wynik.ok).toBe(true);
  });

  it('brak zatwierdzonej listy za wcześniejszy miesiąc roku przy trwającej umowie: ostrzeżenie o zaniżonych sumach', async () => {
    const a = atrapa(BAZOWE);
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok).toBe(true);
    if (wynik.ok) {
      expect(wynik.ostrzezenia).toHaveLength(1);
      expect(wynik.ostrzezenia[0]).toContain('2026-01, 2026-02, 2026-03, 2026-04, 2026-05');
    }
  });

  it('styczeń nie ma ostrzeżenia o sumach, a umowa od czerwca nie ostrzega o miesiącach sprzed umowy', async () => {
    const styczen = await przygotujListePlac(atrapa(BAZOWE).klient, kontekst, { ...wejscie, okres: '2026-01', dataWyplaty: '2026-02-10' }, REJESTR_PLAC_PODPISANY);
    expect(styczen.ok && styczen.ostrzezenia).toEqual([]);
    const od = atrapa({ ...BAZOWE, 'kadry_umowy_o_prace:select': { data: [{ ...umowa, data_rozpoczecia_pracy: '2026-06-01' }] } });
    const czerwiec = await przygotujListePlac(od.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(czerwiec.ok && czerwiec.ostrzezenia).toEqual([]);
  });

  it('sumy narastające z zatwierdzonych list tego roku (limit podstawy), bez list skorygowanych i z innego roku', async () => {
    const poz = (lista: string, podstawa: number) => ({ lista_id: lista, pracownik_id: PRACOWNIK, podstawa_spoleczna_gr: podstawa, podstawa_zaliczki_gr: 0, zwolniony_z_pit_gr: 0 });
    const a = atrapa({
      ...BAZOWE,
      'kadry_listy_plac:select': {
        data: [
          { id: 'l-maj', okres: '2026-05', status: 'zatwierdzona', koryguje_id: null },
          { id: 'l-kwi', okres: '2026-04', status: 'zatwierdzona', koryguje_id: null },
          { id: 'l-kwi-k', okres: '2026-04', status: 'zatwierdzona', koryguje_id: 'l-kwi' },
          { id: 'l-2025', okres: '2025-12', status: 'zatwierdzona', koryguje_id: null },
          { id: 'l-lip', okres: '2026-07', status: 'zatwierdzona', koryguje_id: null },
        ],
      },
      'kadry_listy_plac_pozycje:select': {
        data: [poz('l-maj', 20_000_000), poz('l-kwi', 99_000_000), poz('l-kwi-k', 8_000_000), poz('l-2025', 99_000_000), poz('l-lip', 99_000_000)],
      },
    });
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok).toBe(true);
    const wiersz = (a.wywolania.find((w) => w.operacja === 'upsert')?.wiersz as Array<{ wejscie: { dotychczas: { podstawaLimituSpolecznychGr: number } } }>)[0];
    // 20 000 000 (maj) + 8 000 000 (korekta kwietnia zamiast kwietnia); 2025 i lipiec pominięte
    expect(wiersz.wejscie.dotychczas.podstawaLimituSpolecznychGr).toBe(28_000_000);
  });

  it('potrącenia obowiązujące w okresie wchodzą do listy, wygasłe nie', async () => {
    const a = atrapa({
      ...BAZOWE,
      'kadry_potracenia:select': {
        data: [
          { pracownik_id: PRACOWNIK, rodzaj: 'alimenty', kwota_gr: 100_000, obowiazuje_od: '2026-01', obowiazuje_do: null },
          { pracownik_id: PRACOWNIK, rodzaj: 'egzekucja', kwota_gr: 50_000, obowiazuje_od: '2026-01', obowiazuje_do: '2026-05' },
        ],
      },
    });
    const wynik = await przygotujListePlac(a.klient, kontekst, wejscie, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok).toBe(true);
    const wiersz = (a.wywolania.find((w) => w.operacja === 'upsert')?.wiersz as Array<{ wejscie: { potracenia: unknown[] }; do_wyplaty_gr: number }>)[0];
    expect(wiersz.wejscie.potracenia).toEqual([{ rodzaj: 'alimenty', kwotaGr: 100_000 }]);
    expect(wiersz.do_wyplaty_gr).toBe(478_391);
  });
});

describe('zatwierdzenie listy płac', () => {
  it('zmienia tylko status szkicu; warunek statusu w UPDATE (I-13)', async () => {
    const a = atrapa({ 'kadry_listy_plac:update': { data: [{ id: LISTA }] } });
    const w = await zatwierdzListePlac(a.klient, kontekst, LISTA);
    expect(w).toEqual({ zatwierdzona: true, juzBylo: false });
    expect(a.wywolania[0].wiersz).toEqual({ status: 'zatwierdzona' });
  });

  it('ponowne zatwierdzenie zatwierdzonej listy jest bezpieczne', async () => {
    const a = atrapa({ 'kadry_listy_plac:select': { data: [{ id: LISTA, status: 'zatwierdzona' }] } });
    expect(await zatwierdzListePlac(a.klient, kontekst, LISTA)).toEqual({ zatwierdzona: true, juzBylo: true });
  });

  it('brak listy: odmowa nie_znaleziono; odmowa strażnika bazy przechodzi jako komunikat z wyjściem', async () => {
    await expect(zatwierdzListePlac(atrapa().klient, kontekst, LISTA)).rejects.toMatchObject({ kod: 'nie_znaleziono' });
    const a = atrapa({ 'kadry_listy_plac:update': { error: { code: '23514', message: 'po ostatnim przeliczeniu zatwierdzono inną listę płac tego roku, przelicz szkic i zatwierdź go ponownie' } } });
    const blad = (await zatwierdzListePlac(a.klient, kontekst, LISTA).catch((e) => e)) as KadryOdmowaError;
    expect(blad).toBeInstanceOf(KadryOdmowaError);
    expect(blad.komunikat).toMatch(/przelicz szkic/);
  });

  it('wyłącznik wyłączony: bez dotknięcia bazy (I-17)', async () => {
    const a = atrapa();
    wlaczone.wartosc = false;
    await expect(zatwierdzListePlac(a.klient, kontekst, LISTA)).rejects.toMatchObject({ kod: 'kadry_wylaczone' });
    expect(a.wywolania).toHaveLength(0);
  });
});

describe('zapis potrącenia', () => {
  it('zapisuje potrącenie w groszach; kwota z ułamkiem, zerowa, zły rodzaj i zły okres to odmowa przed bazą', async () => {
    const a = atrapa();
    await zapiszPotracenie(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'alimenty', kwotaGr: 100_000, obowiazujeOd: '2026-01' });
    expect(a.wywolania[0].wiersz).toMatchObject({ tenant_id: TENANT, pracownik_id: PRACOWNIK, rodzaj: 'alimenty', kwota_gr: 100_000, obowiazuje_od: '2026-01', obowiazuje_do: null });
    const b = atrapa();
    for (const zle of [
      { kwotaGr: 10.5 }, { kwotaGr: 0 }, { rodzaj: 'inne' }, { obowiazujeOd: '2026-13' }, { obowiazujeOd: '2026-06', obowiazujeDo: '2026-05' },
    ]) {
      await expect(
        zapiszPotracenie(b.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'alimenty', kwotaGr: 1_000, obowiazujeOd: '2026-01', ...zle } as never),
      ).rejects.toBeInstanceOf(KadryOdmowaError);
    }
    expect(b.wywolania).toHaveLength(0);
  });
});
