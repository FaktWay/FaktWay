import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';
import { rachunekZlecenia } from './pomocnicze-zus';
import { PIT_PODPISANY } from './pomocnicze-pit';

/**
 * K6: pliki PIT-11 i PIT-4R z zatwierdzonych rachunków roku. Prawdziwe są
 * agregacja, schemat pliku i odszyfrowanie danych osoby; baza w pamięci.
 * I-17: wyłączony obszar odmawia przed dotknięciem bazy. I-11: dane osobowe
 * tylko w PIT-11 (plik osoby), nigdy w PIT-4R ani w wyniku opisowym.
 * I-9: domyślny rejestr (schematów nie ma w repo) nie wydaje pliku.
 */

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { zaszyfrujDaneOsobowe } from '@/lib/kadry/dane-osobowe';
import { PitOdmowaError, przygotujPlikiPit } from '@/lib/kadry/pit/plik';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INNY = '99999999-9999-4999-8999-999999999999';
const OSOBA = '22222222-2222-4222-8222-222222222222';
const OSOBA_2 = '33333333-3333-4333-8333-333333333333';
const PESEL = '44051401359';
const KLUCZ = 'k'.repeat(40);

function wiersz(id: string, n: { przychod?: number; data?: string; tenant?: string; status?: string; koryguje?: string | null; osoba?: string } = {}) {
  const wynik = rachunekZlecenia({ przychodGr: n.przychod ?? 500_000, dataWyplaty: n.data ?? '2026-06-10' });
  return {
    id,
    tenant_id: n.tenant ?? TENANT,
    osoba_id: n.osoba ?? OSOBA,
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
  const osoba = (id: string, imie: string, nazwisko: string) => ({
    id,
    tenant_id: TENANT,
    imie,
    nazwisko,
    dane_osobowe_enc: zaszyfrujDaneOsobowe({ pesel: PESEL }, { tenantId: TENANT, osobaId: id }),
  });
  return memoryDb({
    tenants: [
      { id: TENANT, nip: '1234567890', name: 'Firma Testowa & Spółka', tax_office_code: '1471' },
      { id: INNY, nip: '0987654321', name: 'Obca', tax_office_code: '1472' },
    ],
    kadry_osoby: [osoba(OSOBA, 'Jan', 'Kowalski'), osoba(OSOBA_2, 'Anna', 'Nowak')],
    kadry_rachunki: rachunki,
  });
}

const klient = (db: MemoryDb) => fakeSupabase(db) as never;
const ctx = { tenantId: TENANT };
const pit11 = { rok: 2026, rodzaj: 'zasadnicza' as const, dokument: 'pit11' as const };
const pit4r = { rok: 2026, rodzaj: 'zasadnicza' as const, dokument: 'pit4r' as const };

const odmowa = (p: Promise<unknown>) => p.then(() => null, (x: unknown) => x as PitOdmowaError);

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('PIT-11', () => {
  it('plik osoby: płatnik z kodem urzędu, podatnik z PESEL, tytuł z sumami', async () => {
    const db = baza([wiersz('r1'), wiersz('r2', { przychod: 250_000, data: '2026-08-20' }), wiersz('r3', { osoba: OSOBA_2 })]);
    const w = await przygotujPlikiPit(klient(db), ctx, pit11, PIT_PODPISANY);
    expect(w.pliki).toHaveLength(2);
    const jan = w.pliki.find((p) => p.osobaId === OSOBA)!;
    expect(jan.xml.startsWith('<?xml')).toBe(true);
    expect(jan.xml).toContain('xmlns="urn:faktway:test:pit11"');
    expect(jan.xml).toContain('wersja_schematu="test-a"');
    expect(jan.xml).toContain('<Nip>1234567890</Nip>');
    expect(jan.xml).toContain('<KodUrzedu>1471</KodUrzedu>');
    expect(jan.xml).toContain('Firma Testowa &amp; Spółka');
    expect(jan.xml).toContain(`<Pesel>${PESEL}</Pesel>`);
    expect(jan.xml).toContain('<Przychod>7500.00</Przychod>');
    expect(jan.xml).not.toContain('Nowak');
  });

  it('osobaId zawęża do jednego pliku; nieznana osoba: odmowa brak_rachunkow', async () => {
    const db = baza([wiersz('r1'), wiersz('r3', { osoba: OSOBA_2 })]);
    const w = await przygotujPlikiPit(klient(db), ctx, { ...pit11, osobaId: OSOBA_2 }, PIT_PODPISANY);
    expect(w.pliki.map((p) => p.osobaId)).toEqual([OSOBA_2]);
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, { ...pit11, osobaId: 'nie-ma' }, PIT_PODPISANY));
    expect(e?.kod).toBe('brak_rachunkow');
  });

  it('wynik opisowy nie zawiera danych osobowych (I-11)', async () => {
    const db = baza([wiersz('r1')]);
    const w = await przygotujPlikiPit(klient(db), ctx, pit11, PIT_PODPISANY);
    const opis = JSON.stringify(w.dokumenty);
    expect(opis).not.toContain(PESEL);
    expect(opis).not.toContain('Kowalski');
  });

  it('osoba bez PESEL (tylko dokument): odmowa, plik nie powstaje', async () => {
    const db = baza([wiersz('r1')]);
    (db.tables.kadry_osoby[0] as Record<string, unknown>).dane_osobowe_enc = zaszyfrujDaneOsobowe(
      { dokument: { rodzaj: 'paszport', numer: 'AB1234567' } },
      { tenantId: TENANT, osobaId: OSOBA },
    );
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, pit11, PIT_PODPISANY));
    expect(e?.kod).toBe('brak_pesel');
  });
});

describe('PIT-4R', () => {
  it('plik płatnika z sumami roku i miesiącami, bez dotykania kart osób (I-11)', async () => {
    const db = baza([wiersz('r1', { data: '2026-02-10' }), wiersz('r2', { data: '2026-11-10', osoba: OSOBA_2 })]);
    const w = await przygotujPlikiPit(klient(db), ctx, pit4r, PIT_PODPISANY);
    expect(w.pliki).toHaveLength(1);
    expect(w.pliki[0].osobaId).toBeNull();
    expect(w.pliki[0].xml).toContain('xmlns="urn:faktway:test:pit4r"');
    expect(w.pliki[0].xml).toContain('<Nip>1234567890</Nip>');
    expect(w.pliki[0].xml).toContain(`<ZaliczkiRazem>`);
    expect(w.pliki[0].xml).not.toContain(PESEL);
    expect(db.touched).not.toContain('kadry_osoby');
  });

  it('kwoty w pliku to złote z groszami z kropką i zgadzają się z dokumentem', async () => {
    const db = baza([wiersz('r1')]);
    const w = await przygotujPlikiPit(klient(db), ctx, pit4r, PIT_PODPISANY);
    const gr = w.dokumenty.pit4r.zaliczkiRazemGr;
    const zl = `${Math.floor(gr / 100)}.${String(gr % 100).padStart(2, '0')}`;
    expect(w.pliki[0].xml).toContain(`<ZaliczkiRazem>${zl}</ZaliczkiRazem>`);
  });
});

describe('zakres odczytu i korekty', () => {
  it('nie bierze szkiców ani rachunków innej firmy', async () => {
    const db = baza([wiersz('r1'), wiersz('r2', { status: 'szkic', przychod: 900_000 }), wiersz('r3', { tenant: INNY, przychod: 800_000 })]);
    const w = await przygotujPlikiPit(klient(db), ctx, pit4r, PIT_PODPISANY);
    expect(w.dokumenty.pit4r.przychodGr).toBe(500_000);
  });

  it('korekta zatwierdzona zastępuje pierwotny rachunek także w pliku (I-6)', async () => {
    const db = baza([wiersz('r1'), wiersz('r2', { przychod: 400_000, koryguje: 'r1' })]);
    const w = await przygotujPlikiPit(klient(db), ctx, { ...pit11, rodzaj: 'korygujaca' }, PIT_PODPISANY);
    expect(w.dokumenty.pit11[0].razem.przychodGr).toBe(400_000);
    expect(w.pliki[0].xml).toContain('rodzaj="korygujaca"');
  });
});

describe('fail-closed z wyjściem (I-9)', () => {
  it.each([pit11, pit4r])('domyślny rejestr (brak schematu MF w repo): odmowa z wyjściem dla %o', async (wej) => {
    const db = baza([wiersz('r1')]);
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, wej));
    expect(e).toBeInstanceOf(PitOdmowaError);
    expect(e?.kod).toBe('brak_schematu');
    expect(e?.komunikat).toMatch(/Informacja roczna/);
    expect(e?.komunikat).not.toMatch(/\d/);
    expect(e?.operator.length).toBeGreaterThan(20);
  });

  it('schemat bez podpisu porównania: niesprawdzony_schemat', async () => {
    const db = baza([wiersz('r1')]);
    const rejestr = { 2026: { ...PIT_PODPISANY[2026], pit4r: { ...PIT_PODPISANY[2026].pit4r, sprawdzila: null } } };
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, pit4r, rejestr));
    expect(e?.kod).toBe('niesprawdzony_schemat');
  });

  it('podpis jednego dokumentu nie odblokowuje drugiego', async () => {
    const db = baza([wiersz('r1')]);
    const rejestr = { 2026: { ...PIT_PODPISANY[2026], pit11: { ...PIT_PODPISANY[2026].pit11, sprawdzila: null } } };
    expect((await odmowa(przygotujPlikiPit(klient(db), ctx, pit11, rejestr)))?.kod).toBe('niesprawdzony_schemat');
    await expect(przygotujPlikiPit(klient(db), ctx, pit4r, rejestr)).resolves.toBeTruthy();
  });

  it('rok bez wpisu w rejestrze: brak_schematu', async () => {
    const db = baza([wiersz('r1')]);
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, pit4r, {}));
    expect(e?.kod).toBe('brak_schematu');
  });

  it.each(['123-456-78-90', 'PL1234567890', '12345'])('NIP %s: odmowa z komunikatem o formacie', async (nip) => {
    const db = baza([wiersz('r1')]);
    (db.tables.tenants[0] as Record<string, unknown>).nip = nip;
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, pit4r, PIT_PODPISANY));
    expect(e?.kod).toBe('dane_platnika');
    expect(e?.komunikat).toMatch(/same cyfry/);
  });

  it.each([null, '14', '14711', 'abcd'])('kod urzędu skarbowego %s: odmowa dane_platnika', async (kod) => {
    const db = baza([wiersz('r1')]);
    (db.tables.tenants[0] as Record<string, unknown>).tax_office_code = kod;
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, pit4r, PIT_PODPISANY));
    expect(e?.kod).toBe('dane_platnika');
  });
});

describe('I-17: wyłącznik kadry', () => {
  it.each([false, new Error('baza')])('wyłączony obszar (%s) odmawia przed dotknięciem bazy', async (wartosc) => {
    wlaczone.wartosc = wartosc;
    const db = baza([wiersz('r1')]);
    const e = await odmowa(przygotujPlikiPit(klient(db), ctx, pit4r, PIT_PODPISANY));
    expect(e?.kod).toBe('kadry_wylaczone');
    expect(db.touched).toEqual([]);
  });
});

describe('I-4, I-11 i I-15 dla kodu PIT', () => {
  const KATALOG = join(process.cwd(), 'lib/kadry/pit');
  const DOZWOLONE = new Set(['0', '1', '2', '60', '100', '10000']);
  const bez = (z: string) => z.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const pliki = () => readdirSync(KATALOG).filter((p) => p.endsWith('.ts'));

  it('poza rejestrem parametrów nie ma stawek ani progów w literałach', () => {
    const bezRejestru = pliki().filter((p) => p !== 'parametry.ts');
    expect(bezRejestru).toEqual(expect.arrayContaining(['roczne.ts', 'xml.ts', 'plik.ts']));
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

  it('komunikaty odmów bez doradzania i bez myślników', async () => {
    const zrodlo = readFileSync(join(KATALOG, 'roczne.ts'), 'utf8');
    expect(zrodlo).not.toMatch(/zapłać|zaplac|zalecamy|radzimy|opłaca się|—|–/i);
  });
});
