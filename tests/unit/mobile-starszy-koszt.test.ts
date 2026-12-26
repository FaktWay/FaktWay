// @vitest-environment jsdom
/**
 * Koszt spoza 200 najnowszych w aplikacji (Z-153). Prawdziwe: zapytanie `supabase-js`, klient API i hook `useKoszt`; atrapy:
 * serwer (HTTP) i stan konta. Przed zmianą formularz pisał „Nie możemy otworzyć tego wydatku” i odsyłał na komputer.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createClient } from '@supabase/supabase-js';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Koszt } from '../../mobile/src/dane-przykladowe';
import { bladTelefonu } from '../../mobile/src/lib/api/bledy';
import { utworzKlienta, zBazy, type Wynik } from '../../mobile/src/lib/api/rdzen';
import { LIMIT_LISTY, type WierszWydatku } from '../../mobile/src/lib/dane/mapowanie';
import { doczytajWydatek, zdanieBezKosztu, type Doczytany, type WidokKosztu } from '../../mobile/src/lib/wydatek/doczytanie';
import { odczytyWydatkow } from '../../mobile/src/lib/wydatek/odczyt-z-bazy';
import { czekaNaZlote, formularzZKosztu, listaPoZatwierdzeniu, zadanieZatwierdzenia } from '../../mobile/src/lib/wydatek/zatwierdzenie';

const FIRMA_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const FIRMA_B = 'bbbbbbbb-0000-4000-8000-000000000002';

const m = vi.hoisted(() => ({
  firma: null as string | null,
  koszty: [] as unknown[],
  dane: {} as Record<string, unknown>,
  doczytaj: (() => Promise.reject(new Error('brak atrapy'))) as (id: string, firma: string) => Promise<unknown>,
}));
vi.mock('../../mobile/src/stan/dane', () => ({ useKontoFirmy: () => ({ firma: m.firma ? { id: m.firma } : undefined }) }));
vi.mock('../../mobile/src/stan/faktury', () => ({ useStanFaktur: () => ({ koszty: m.koszty, dane: m.dane, doczytajKoszt: m.doczytaj }) }));

/** Po nazwie: kontrola typów strony nie wciąga ekranów aplikacji (wzór `mobile-ten-miesiac-odswiezanie.test.tsx`). */
const { useKoszt } = (await import(/* @vite-ignore */ `../../mobile/src/${'stan/koszt'}`)) as { useKoszt: (id: string | null) => WidokKosztu & { odNowa: () => void } };

const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');

let korzen: Root | undefined;
/** Rysuje hook i oddaje jego ostatni wynik. */
async function rysuj<T>(hook: () => T) {
  const wynik = { teraz: undefined as T };
  const Ekran = () => {
    wynik.teraz = hook();
    return null;
  };
  korzen = createRoot(document.createElement('div'));
  const odNowa = () => act(async () => korzen!.render(createElement(Ekran)));
  await odNowa();
  return { wynik, odNowa };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  m.firma = FIRMA_A;
  m.koszty = [];
  m.dane = { zrodlo: 'baza', stan: 'gotowe', bezSieci: false };
});
afterEach(async () => {
  await act(async () => korzen?.unmount());
  korzen = undefined;
});

const wiersz = (id: string, tenant: string, data: string): WierszWydatku & { tenant_id: string } => ({
  id, tenant_id: tenant, source: 'ocr_photo', seller_name: `Sprzedawca ${id}`, seller_nip: '1234567890', document_number: `F/${id}`, document_type: 'invoice',
  issue_date: data, net_amount: '100.00', vat_amount: '23.00', gross_amount: '123.00', kpir_column: 'col_13', category_label: 'Paliwo', is_reviewed: false,
  is_deductible: true, notes: null, ksef_invoice_id: null, slad_waluta: 'EUR', slad_zrodlo: null, slad_kurs: null, slad_zlote: null,
});

/** PostgREST z tymi filtrami, których używa telefon; bez nagłówka firmy RLS nie oddaje nic. */
function baza(wiersze: ReturnType<typeof wiersz>[]) {
  const adresy: URL[] = [];
  let siec = true;
  const klient = createClient('http://baza.test', 'klucz-publiczny', {
    auth: { persistSession: false },
    global: {
      fetch: async (adres, opcje) => {
        if (!siec) throw new TypeError('Network request failed');
        const u = new URL(String(adres));
        adresy.push(u);
        const h = new Headers(opcje?.headers);
        const rowne = (pole: 'id' | 'tenant_id') => u.searchParams.get(pole)?.replace(/^eq\./, '');
        const limit = Number(u.searchParams.get('limit') ?? Infinity);
        const lista = wiersze
          .filter((w) => h.get('Authorization') === 'Bearer token-telefonu' && w.tenant_id === h.get('x-active-org'))
          .filter((w) => w.tenant_id === rowne('tenant_id') && (rowne('id') === undefined || w.id === rowne('id')))
          .sort((a, b) => b.issue_date!.localeCompare(a.issue_date!))
          .slice(0, limit);
        return new Response(JSON.stringify(lista), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    },
  });
  const odczyty = odczytyWydatkow({
    klient: () => klient as never,
    czytaj: (zapytanie) => zBazy({ token: async () => ({ token: 'token-telefonu' }), odswiez: async () => 'koniec' }, (t) => zapytanie(t, new AbortController().signal)),
  });
  return { ...odczyty, adresy, bezSieci: () => void (siec = false) };
}

describe('koszt spoza 200 najnowszych', () => {
  const nowe = Array.from({ length: LIMIT_LISTY }, (_, i) => wiersz(`nowy-${i}`, FIRMA_A, `2026-12-${String((i % 25) + 1).padStart(2, '0')}`));
  const STARY = '11111111-0000-4000-8000-000000000001';
  const CUDZY = '22222222-0000-4000-8000-000000000002';
  const USUNIETY = '33333333-0000-4000-8000-000000000003';
  const stary = wiersz(STARY, FIRMA_A, '2025-02-01');
  const cudzy = wiersz(CUDZY, FIRMA_B, '2025-02-01');
  let teraz: string | null;
  const doczytaj = (b: ReturnType<typeof baza>, id: string, firma = FIRMA_A) =>
    doczytajWydatek(id, firma, { pobierz: b.pobierzWydatek, firmaTeraz: () => teraz, poBledzie: () => undefined });

  beforeEach(() => {
    teraz = FIRMA_A;
  });

  it('nie ma go na liście, a po id daje ten sam obiekt, który dałaby lista', async () => {
    const b = baza([...nowe, stary, cudzy]);
    const lista = await b.pobierzWydatki(FIRMA_A);
    expect(lista.ok && [lista.dane.lista.length, lista.dane.pelna, lista.dane.lista.some((k) => k.id === STARY)]).toEqual([LIMIT_LISTY, false, false]);

    const zListy = await baza([stary]).pobierzWydatki(FIRMA_A);
    const poId = await doczytaj(b, STARY);
    expect(poId).toEqual({ rodzaj: 'koszt', koszt: zListy.ok && zListy.dane.lista[0] });
    expect(poId).toMatchObject({ koszt: { id: STARY, brutto: 12_300, walutaKwot: 'EUR' } });
    // Te same kolumny co lista.
    expect(b.adresy[1]!.searchParams.get('select')).toBe(b.adresy[0]!.searchParams.get('select'));
  });

  it('koszt usunięty i koszt innej firmy: „nie ma”, a nie dane', async () => {
    const b = baza([stary, cudzy]);
    expect(await doczytaj(b, USUNIETY)).toEqual({ rodzaj: 'brak' });
    expect(await doczytaj(b, CUDZY)).toEqual({ rodzaj: 'brak' });
    // Baza odrzuciłaby id, które nie jest UUID, błędem „spróbuj ponownie”, który nigdy by nie minął.
    const przed = b.adresy.length;
    expect(await doczytaj(b, 'stary-link')).toEqual({ rodzaj: 'brak' });
    expect(b.adresy).toHaveLength(przed);
  });

  it('brak internetu to błąd do ponowienia, nie „nie ma”', async () => {
    const b = baza([stary]);
    b.bezSieci();
    expect(await doczytaj(b, STARY)).toEqual({ rodzaj: 'blad', bezSieci: true, zdanie: bladTelefonu('polaczenie').komunikat });
  });

  it('koniec sesji i utrata firmy idą do tych samych reakcji co przy pobieraniu', async () => {
    const bledy: string[] = [];
    const w = await doczytajWydatek(STARY, FIRMA_A, { pobierz: async () => ({ ok: false, blad: bladTelefonu('sesja') }), firmaTeraz: () => FIRMA_A, poBledzie: (b) => void bledy.push(b.rodzaj) });
    expect([w.rodzaj, bledy]).toEqual(['blad', ['sesja']]);
  });

  it('odczyt, który wraca po zmianie firmy, jest odrzucony, a po zmianie nie wychodzi wcale', async () => {
    const b = baza([stary]);
    let oddaj!: (w: Wynik<Koszt | null>) => void;
    const wDrodze = doczytajWydatek(STARY, FIRMA_A, { pobierz: () => new Promise((r) => (oddaj = r)), firmaTeraz: () => teraz, poBledzie: () => undefined });
    teraz = FIRMA_B;
    oddaj(await b.pobierzWydatek(FIRMA_A, STARY));
    expect(await wDrodze).toEqual({ rodzaj: 'inna-firma' });
    const przed = b.adresy.length;
    expect(await doczytaj(b, STARY)).toEqual({ rodzaj: 'inna-firma' });
    expect(b.adresy).toHaveLength(przed);
  });

  it('każdy stan ma swoje zdanie, a o komputerze mówi tylko koszt, którego nie ma', () => {
    const brak = zdanieBezKosztu({ rodzaj: 'brak' });
    const inna = zdanieBezKosztu({ rodzaj: 'inna-firma' });
    const siec = zdanieBezKosztu({ rodzaj: 'blad', bezSieci: true, zdanie: bladTelefonu('polaczenie').komunikat });
    expect(new Set([brak.opis, inna.opis, siec.opis]).size).toBe(3);
    expect(brak).toMatchObject({ tytul: 'Nie ma takiego wydatku', opis: expect.stringContaining('komputerze') });
    expect(inna.opis).toContain('Więcej');
    expect(siec.opis).toContain('Sprawdź internet');
    expect(`${inna.opis} ${siec.opis}`).not.toContain('komputer');
  });

  describe('ekran kosztu', () => {
    const NA_LISCIE = { id: 'k1', dostawca: 'Z listy' } as Koszt;
    const DOCZYTANY = { id: 'k1', dostawca: 'Po id' } as Koszt;
    let odpowiedzi: { id: string; firma: string; oddaj: (w: Doczytany) => Promise<void> }[];

    beforeEach(() => {
      odpowiedzi = [];
      m.doczytaj = (id, firma) => new Promise((r) => odpowiedzi.push({ id, firma, oddaj: (w) => act(async () => r(w)) }));
    });

    it('koszt z listy otwiera się od razu, bez pytania', async () => {
      m.koszty = [NA_LISCIE];
      const { wynik } = await rysuj(() => useKoszt('k1'));
      expect(wynik.teraz).toMatchObject({ rodzaj: 'koszt', koszt: NA_LISCIE });
      expect(odpowiedzi).toEqual([]);
    });

    it('brakujący: ładowanie, pytanie w wybranej firmie, koszt; lista się nie zmienia', async () => {
      const lista = [{ id: 'inny' }];
      m.koszty = lista;
      const { wynik } = await rysuj(() => useKoszt('k1'));
      expect(wynik.teraz.rodzaj).toBe('ladowanie');
      expect(odpowiedzi.map((o) => [o.id, o.firma])).toEqual([['k1', FIRMA_A]]);
      await odpowiedzi[0]!.oddaj({ rodzaj: 'koszt', koszt: DOCZYTANY });
      expect(wynik.teraz).toMatchObject({ rodzaj: 'koszt', koszt: DOCZYTANY });
      expect(m.koszty).toBe(lista);
      expect(lista).toEqual([{ id: 'inny' }]);
    });

    it('brak internetu ma ponowienie, które pyta jeszcze raz', async () => {
      const { wynik } = await rysuj(() => useKoszt('k1'));
      await odpowiedzi[0]!.oddaj({ rodzaj: 'blad', bezSieci: true, zdanie: 'Nie możemy się połączyć.' });
      expect(wynik.teraz).toMatchObject({ rodzaj: 'blad', bezSieci: true });
      await act(async () => wynik.teraz.odNowa());
      expect(wynik.teraz.rodzaj).toBe('ladowanie');
      await odpowiedzi[1]!.oddaj({ rodzaj: 'koszt', koszt: DOCZYTANY });
      expect(wynik.teraz.rodzaj).toBe('koszt');
    });

    it('spóźniona odpowiedź na wcześniejsze pytanie nie zastępuje nowszej', async () => {
      const { wynik } = await rysuj(() => useKoszt('k1'));
      await act(async () => wynik.teraz.odNowa());
      await odpowiedzi[1]!.oddaj({ rodzaj: 'koszt', koszt: DOCZYTANY });
      await odpowiedzi[0]!.oddaj({ rodzaj: 'brak' });
      expect(wynik.teraz.rodzaj).toBe('koszt');
    });

    it('zmiana firmy: ekran mówi o innej firmie, a spóźniona odpowiedź nie wraca na ekran', async () => {
      const { wynik, odNowa } = await rysuj(() => useKoszt('k1'));
      m.firma = FIRMA_B;
      await odNowa();
      await odpowiedzi[0]!.oddaj({ rodzaj: 'koszt', koszt: DOCZYTANY });
      expect(wynik.teraz.rodzaj).toBe('inna-firma');
      expect(odpowiedzi).toHaveLength(1);
    });

    it('koszt, który po zapisie wypadł z 200 najnowszych, zostaje na ekranie do nowego odczytu', async () => {
      m.koszty = [NA_LISCIE];
      const { wynik, odNowa } = await rysuj(() => useKoszt('k1'));
      m.koszty = [];
      await odNowa();
      expect(wynik.teraz).toMatchObject({ rodzaj: 'koszt', koszt: NA_LISCIE });
      await odpowiedzi[0]!.oddaj({ rodzaj: 'blad', bezSieci: true, zdanie: 'Nie możemy się połączyć.' });
      expect(wynik.teraz.rodzaj).toBe('koszt');
      await act(async () => wynik.teraz.odNowa());
      await odpowiedzi[1]!.oddaj({ rodzaj: 'brak' });
      expect(wynik.teraz.rodzaj).toBe('brak');
    });

    it('zanim konto poda firmę: ładowanie; konto bez połączenia: błąd z ponowieniem konta', async () => {
      m.firma = null;
      let ponowione = 0;
      m.dane = { zrodlo: 'baza', stan: 'ladowanie', bezSieci: false, odswiez: async () => void (ponowione += 1) };
      const { wynik, odNowa } = await rysuj(() => useKoszt('k1'));
      expect(wynik.teraz.rodzaj).toBe('ladowanie');
      m.dane = { ...m.dane, stan: 'blad', bezSieci: true, blad: 'Nie możemy się połączyć.' };
      await odNowa();
      expect(wynik.teraz).toMatchObject({ rodzaj: 'blad', bezSieci: true, zdanie: 'Nie możemy się połączyć.' });
      await act(async () => wynik.teraz.odNowa());
      expect([ponowione, odpowiedzi.length]).toEqual([1, 0]);
    });

    it('w trakcie pierwszego wczytywania listy nie pyta o koszt, który może z nią przyjść', async () => {
      m.dane = { ...m.dane, stan: 'ladowanie' };
      const { wynik, odNowa } = await rysuj(() => useKoszt('k1'));
      expect([wynik.teraz.rodzaj, odpowiedzi.length]).toEqual(['ladowanie', 0]);
      m.dane = { ...m.dane, stan: 'gotowe' };
      m.koszty = [NA_LISCIE];
      await odNowa();
      expect([wynik.teraz.rodzaj, odpowiedzi.length]).toEqual(['koszt', 0]);
    });

    it('lista wczytywana od nowa nie zamyka otwartego formularza doczytanego kosztu', async () => {
      const { wynik, odNowa } = await rysuj(() => useKoszt('k1'));
      await odpowiedzi[0]!.oddaj({ rodzaj: 'koszt', koszt: DOCZYTANY });
      m.dane = { ...m.dane, stan: 'ladowanie' };
      await odNowa();
      expect(wynik.teraz).toMatchObject({ rodzaj: 'koszt', koszt: DOCZYTANY });
    });

    it('nowy wydatek: bez pytania do bazy, a formularz dostaje zdjęcie z trasy', async () => {
      await rysuj(() => useKoszt(null));
      expect(odpowiedzi).toEqual([]);
      const ekran = plik('app/(zakladki)/koszty/[id].tsx');
      expect(ekran).toContain('useKoszt(id === NOWY_WYDATEK ? null : id)');
      expect(ekran.match(/<FormularzKosztu key=[^\n]* zdjecie=\{zdjecie\} /g)).toHaveLength(2);
    });

    it('dane przykładowe: bez pytania do bazy', async () => {
      m.firma = null;
      m.dane = { zrodlo: 'przyklad', stan: 'gotowe', bezSieci: false };
      const { wynik } = await rysuj(() => useKoszt('k1'));
      expect([wynik.teraz.rodzaj, odpowiedzi.length]).toEqual(['brak', 0]);
    });
  });

  it('zapis doczytanego kosztu idzie tą samą trasą, z tą samą firmą i treścią co z listy, a lista bez niego się nie zmienia', async () => {
    const zListy = await baza([stary]).pobierzWydatki(FIRMA_A);
    const poId = await doczytaj(baza([...nowe, stary]), STARY);
    if (!zListy.ok || poId.rodzaj !== 'koszt') throw new Error('brak kosztu');
    const zadania: unknown[] = [];
    const zapytaj = utworzKlienta({
      adres: 'http://strona.test',
      token: async () => ({ token: 'token-telefonu' }),
      odswiez: async () => 'koniec',
      pobierz: async (adres, opcje) => (zadania.push([adres, opcje.method, opcje.headers, opcje.body]), new Response('{}', { status: 200 })) as never,
    });
    for (const k of [zListy.dane.lista[0]!, poId.koszt]) {
      const { sciezka, opcje } = zadanieZatwierdzenia(k.id, { ...formularzZKosztu(k), zlotePotwierdzone: true }, czekaNaZlote(k), FIRMA_A);
      await zapytaj(sciezka, opcje);
    }
    expect(zadania[0]).toMatchObject([`http://strona.test/api/mobile/v1/wydatki/${STARY}/zatwierdzenie`, 'POST', { 'X-Active-Org': FIRMA_A }, expect.stringContaining('"confirmPlnAmounts":true')]);
    expect(zadania[1]).toEqual(zadania[0]);

    const lista = [{ id: 'inny', brutto: 5_000, doOpisania: true, wKpir: true } as Koszt];
    expect(listaPoZatwierdzeniu(lista, STARY, { opisany: true, wKpir: false })).toBe(lista);
    expect(listaPoZatwierdzeniu(lista, 'inny', { opisany: true, wKpir: false })).toEqual([{ id: 'inny', brutto: 5_000, doOpisania: false, wKpir: false }]);
  });

  it('stan konta: odczyt po id pyta w firmie z chwili pytania, a błąd ma te same reakcje co zapis', () => {
    expect(plik('stan/dane.tsx')).toMatch(/doczytajKoszt: \(id, firma\) =>\s*doczytajWydatek\(id, firma, \{ pobierz: pobierzWydatek, firmaTeraz: \(\) => firmaTeraz\.current, poBledzie: \(b\) => void bladZapisu\(b\) \}\)/);
  });

  it('faktura ze skrzynki KSeF otwiera swój wydatek także spoza listy', () => {
    const ekran = plik('app/(zakladki)/koszty/ksef/[id].tsx');
    expect(ekran).toContain('{wydatekId ? (');
    expect(ekran).not.toContain('koszty.some');
  });
});
