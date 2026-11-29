import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';
import { KADRY_PODPISANE, rachunekZlecenia, ZUS_PODPISANY } from './pomocnicze-zus';

/**
 * K5: plik dla e-Płatnika (RCA i DRA) z zatwierdzonych rachunków. Prawdziwe są
 * agregacja, schemat pliku i odszyfrowanie danych osoby; baza w pamięci.
 * I-17: wyłączony obszar odmawia przed dotknięciem bazy. I-11: dane osobowe
 * tylko w pliku, nie w wyniku opisowym ani w logach.
 */

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { zaszyfrujDaneOsobowe } from '@/lib/kadry/dane-osobowe';
import { ZusOdmowaError, przygotujPlikZus } from '@/lib/kadry/zus/plik';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INNY = '99999999-9999-4999-8999-999999999999';
const OSOBA = '22222222-2222-4222-8222-222222222222';
const PESEL = '44051401359';
const KLUCZ = 'k'.repeat(40);

function wiersz(id: string, n: { przychod?: number; data?: string; tenant?: string; status?: string; koryguje?: string | null } = {}) {
  const wynik = rachunekZlecenia({ przychodGr: n.przychod ?? 500_000, dataWyplaty: n.data ?? '2026-06-10' });
  return {
    id,
    tenant_id: n.tenant ?? TENANT,
    osoba_id: OSOBA,
    status: n.status ?? 'zatwierdzony',
    rok: 2026,
    data_przychodu: n.data ?? '2026-06-10',
    koryguje_id: n.koryguje ?? null,
    wejscie: { typUmowy: 'zlecenie', tytul: 'jedyny' },
    wynik,
  };
}

function baza(rachunki: ReturnType<typeof wiersz>[]): MemoryDb {
  process.env.KADRY_DANE_OSOBOWE_KEY = KLUCZ;
  return memoryDb({
    tenants: [
      { id: TENANT, nip: '1234567890', name: 'Firma Testowa & Spółka' },
      { id: INNY, nip: '0987654321', name: 'Obca' },
    ],
    kadry_osoby: [
      { id: OSOBA, tenant_id: TENANT, imie: 'Jan', nazwisko: 'Kowalski', dane_osobowe_enc: zaszyfrujDaneOsobowe({ pesel: PESEL }, { tenantId: TENANT, osobaId: OSOBA }) },
    ],
    kadry_rachunki: rachunki,
  });
}

const klient = (db: MemoryDb) => fakeSupabase(db) as never;
const wejscie = { okres: '2026-06', rodzaj: 'zasadnicza' as const };

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('plik RCA i DRA', () => {
  it('składa plik z zatwierdzonych rachunków okresu: płatnik, osoba z PESEL, kwoty DRA', async () => {
    const db = baza([wiersz('r1'), wiersz('r2', { przychod: 250_000, data: '2026-06-20' })]);
    const w = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.xml.startsWith('<?xml')).toBe(true);
    expect(w.xml).toContain('xmlns="urn:faktway:test:kedu"');
    expect(w.xml).toContain('wersja_schematu="test-1"');
    expect(w.xml).toContain('<Nip>1234567890</Nip>');
    expect(w.xml).toContain('Firma Testowa &amp; Spółka');
    expect(w.xml).toContain(`<Pesel>${PESEL}</Pesel>`);
    expect(w.xml).toContain('<KodTytulu>KOD-TEST</KodTytulu>');
    expect(w.xml).toContain('<DoZaplaty>');
    expect(w.deklaracja.rca).toHaveLength(1);
    expect(w.deklaracja.rca[0].podstawaSpolecznaGr).toBe(750_000);
  });

  it('kwoty w pliku to złote z groszami z kropką, sumy DRA zgadzają się z deklaracją', async () => {
    const db = baza([wiersz('r1')]);
    const w = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE);
    const zl = (gr: number) => `${Math.floor(gr / 100)}.${String(gr % 100).padStart(2, '0')}`;
    expect(w.xml).toContain(`<DoZaplaty>${zl(w.deklaracja.dra.doZaplatyGr)}</DoZaplaty>`);
  });

  it('wynik opisowy nie zawiera danych osobowych (I-11)', async () => {
    const db = baza([wiersz('r1')]);
    const w = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE);
    const opis = JSON.stringify(w.deklaracja);
    expect(opis).not.toContain(PESEL);
    expect(opis).not.toContain('Kowalski');
  });

  it('nie bierze szkiców ani rachunków innej firmy', async () => {
    const db = baza([wiersz('r1'), wiersz('r2', { status: 'szkic', przychod: 900_000 }), wiersz('r3', { tenant: INNY, przychod: 800_000 })]);
    const w = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.deklaracja.rca[0].podstawaSpolecznaGr).toBe(500_000);
  });

  it('korekta zatwierdzona zastępuje pierwotny rachunek także w pliku (I-6)', async () => {
    const db = baza([wiersz('r1'), wiersz('r2', { przychod: 400_000, koryguje: 'r1' })]);
    const w = await przygotujPlikZus(klient(db), { tenantId: TENANT }, { okres: '2026-06', rodzaj: 'korygujaca' }, ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.deklaracja.rca[0].podstawaSpolecznaGr).toBe(400_000);
    expect(w.xml).toContain('rodzaj="korygujaca"');
  });

  it('domyślny rejestr jest niepodpisany: odmowa z wyjściem, baza dotknięta tylko do odczytu', async () => {
    const db = baza([wiersz('r1')]);
    const e = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ZusOdmowaError);
    expect((e as ZusOdmowaError).kod).toBe('niesprawdzone_skladki');
    expect((e as ZusOdmowaError).komunikat).toMatch(/Deklaracja DRA/);
    expect((e as ZusOdmowaError).operator.length).toBeGreaterThan(10);
  });

  it('osoba bez PESEL (tylko dokument): odmowa, plik nie powstaje', async () => {
    const db = baza([wiersz('r1')]);
    (db.tables.kadry_osoby[0] as Record<string, unknown>).dane_osobowe_enc = zaszyfrujDaneOsobowe(
      { dokument: { rodzaj: 'paszport', numer: 'AB1234567' } },
      { tenantId: TENANT, osobaId: OSOBA },
    );
    const e = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE).then(
      () => null,
      (x: unknown) => x,
    );
    expect((e as ZusOdmowaError).kod).toBe('brak_pesel');
  });
});

/** Klient jak PostgREST na produkcji: odpowiedź o rachunkach ucięta do 1000 wierszy bez błędu, `gt`/`order`/`limit` respektowane. */
function klientZUcieciem(db: MemoryDb) {
  const reszta = fakeSupabase(db) as unknown as { from: (t: string) => unknown };
  return {
    from(tabela: string) {
      if (tabela !== 'kadry_rachunki') return reszta.from(tabela);
      const filtry: ((r: Record<string, unknown>) => boolean)[] = [];
      let limit = 1000;
      const q = {
        select: () => q,
        eq: (k: string, v: unknown) => (filtry.push((r) => r[k] === v), q),
        gt: (k: string, v: string) => (filtry.push((r) => String(r[k]) > v), q),
        order: () => q,
        limit: (n: number) => ((limit = n), q),
        then: (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => {
          const wiersze = (db.tables.kadry_rachunki as Record<string, unknown>[])
            .filter((r) => filtry.every((f) => f(r)))
            .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1))
            .slice(0, Math.min(limit, 1000));
          return Promise.resolve({ data: wiersze, error: null }).then(ok, fail);
        },
      };
      return q;
    },
  } as never;
}

function wielu(n: number) {
  const wzor = wiersz('x');
  return Array.from({ length: n }, (_, i) => ({ ...wzor, id: `r${String(i).padStart(6, '0')}`, wynik: { ...wzor.wynik } }));
}

describe('odczyt rachunków roku przy ucinaniu odpowiedzi do 1000 wierszy', () => {
  it('firma z ponad 1000 rachunków w roku: deklaracja dostaje wszystkie, nie pierwsze 1000', async () => {
    const db = baza(wielu(1200));
    const w = await przygotujPlikZus(klientZUcieciem(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE);
    expect(w.deklaracja.rca[0].rachunki).toHaveLength(1200);
  });

  it('więcej rachunków niż limit: odmowa za_duzo_rachunkow, nie ucięcie', async () => {
    const db = baza(wielu(5001));
    const e = await przygotujPlikZus(klientZUcieciem(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE).then(
      () => null,
      (x: unknown) => x,
    );
    expect((e as ZusOdmowaError).kod).toBe('za_duzo_rachunkow');
  });
});

describe('dane płatnika', () => {
  it.each(['123-456-78-90', 'PL1234567890', '12345'])('NIP %s: odmowa z komunikatem o formacie', async (nip) => {
    const db = baza([wiersz('r1')]);
    (db.tables.tenants[0] as Record<string, unknown>).nip = nip;
    const e = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE).then(
      () => null,
      (x: unknown) => x,
    );
    expect((e as ZusOdmowaError).kod).toBe('dane_platnika');
    expect((e as ZusOdmowaError).komunikat).toMatch(/same cyfry/);
  });
});

describe('I-17: wyłącznik kadry', () => {
  it.each([false, new Error('baza')])('wyłączony obszar (%s) odmawia przed dotknięciem bazy', async (wartosc) => {
    wlaczone.wartosc = wartosc;
    const db = baza([wiersz('r1')]);
    const e = await przygotujPlikZus(klient(db), { tenantId: TENANT }, wejscie, ZUS_PODPISANY, KADRY_PODPISANE).then(
      () => null,
      (x: unknown) => x,
    );
    expect((e as ZusOdmowaError).kod).toBe('kadry_wylaczone');
    expect(db.touched).toEqual([]);
  });
});

describe('I-4 i I-11 dla kodu pliku', () => {
  const KATALOG = join(process.cwd(), 'lib/kadry/zus');
  const DOZWOLONE = new Set(['0', '1', '2', '60', '100', '10000']);
  const bez = (z: string) => z.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const pliki = () => readdirSync(KATALOG).filter((p) => p.endsWith('.ts'));

  it('poza rejestrem parametrów nie ma stawek ani progów w literałach', () => {
    const bezRejestru = pliki().filter((p) => p !== 'parametry.ts');
    expect(bezRejestru).toEqual(expect.arrayContaining(['deklaracja.ts', 'kedu.ts', 'plik.ts']));
    for (const plik of bezRejestru) {
      const kod = bez(readFileSync(join(KATALOG, plik), 'utf8')).replace(/(\d)_(?=\d)/g, '$1').replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, ' ');
      const liczby = (kod.match(/\d[\d_]*(?:\.\d+)?/g) ?? []).filter((l) => !DOZWOLONE.has(l));
      expect(liczby, `${plik}: ${liczby.join(', ')}`).toEqual([]);
    }
  });

  it('kod nie loguje, nie pisze do audit_logs ani nie wysyła zdarzeń', () => {
    for (const plik of pliki()) {
      const kod = bez(readFileSync(join(KATALOG, plik), 'utf8'));
      expect(kod, plik).not.toMatch(/\bconsole\.|logAudit|lib\/jobs|pg-boss/);
    }
  });
});
