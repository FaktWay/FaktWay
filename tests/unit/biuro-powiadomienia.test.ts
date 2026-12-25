import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Powiadomienia od biura (Z-033) na prawdziwej drodze `zapytajKlienta`.
 * Atrapą jest baza: tabele FLO, `biuro_klienta` (00246) i `app_notification_publish`
 * z kluczem unikalnym z 00188. Prawdziwą sprawdza `tests/rls-biuro-powiadomienia.test.ts`.
 */

type Wpis = { p_tenant_id: string; p_kind: string; p_object_key: string; p_title: string; p_body: string | null; p_link: string | null };

const m = vi.hoisted(() => ({
  client: null as unknown,
  biuro: 'Wzorcowe' as string | null,
  biuroWlaczone: true,
  bladBiura: false,
  bladZapisu: false,
  wpisy: [] as Wpis[],
  proby: 0,
}));
const sentry = vi.hoisted(() => ({ captureException: vi.fn(), addBreadcrumb: vi.fn() }));

vi.mock('@sentry/nextjs', () => sentry);
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/flo/db-types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/flo/db-types')>()),
  floDb: () => m.client,
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => false,
  getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' && m.biuroWlaczone,
}));

import { APP_NOTIFICATION_KINDS } from '@/lib/app-notifications/types';
import { biuroPytaniaNotification } from '@/lib/app-notifications/texts';
import { powiadomOKwotach } from '@/lib/biuro/powiadomienia';
import { zapytajKlienta, type Pytanie } from '@/lib/flo/functions/pytanie-klienta';

import { createFakeDb } from './flo-fake-db';

const TENANT = 'ten-1';
const NOW = new Date('2026-11-20T10:00:00.000Z');
/** Tytuł z modułu treści; samą odmianę sprawdza osobny opis niżej, na gotowych napisach. */
const tytul = (liczba: number) =>
  biuroPytaniaNotification({ tenantId: TENANT, nazwaBiura: 'Wzorcowe', liczba, dzien: '2026-11-20' }).title;
const przelew = (nr: number): Pytanie => ({
  rodzaj: 'payment.unknown', operacjaId: `op-${nr}`, kwotaGr: 230_000, waluta: 'PLN', odbiorca: 'Jan Testowy', data: '2026-10-31',
});
const [RECZNY, KOPIA, Z_KSEF] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string];
const AUTO: Pytanie = { rodzaj: 'expense.vehicle', expenseId: RECZNY, pojazdy: ['Skoda', 'Bus'] };

let db: ReturnType<typeof createFakeDb>;
const karty = () => db.tables.flo_proposals;
const wpisy = (rodzaj: string) => m.wpisy.filter((w) => w.p_kind === rodzaj);

/** Karta, która już czeka w bazie. */
function karta(id: string, pola: Record<string, unknown> = {}) {
  karty().push({
    id, tenant_id: TENANT, kind: 'payment.unknown', topic_key: `stara:${id}`, status: 'open', payload: {},
    created_at: '2026-11-10T10:00:00.000Z', expires_at: '2026-12-10T10:00:00.000Z', ...pola,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  sentry.captureException.mockClear();
  Object.assign(m, { biuro: 'Wzorcowe', biuroWlaczone: true, bladBiura: false, bladZapisu: false, wpisy: [], proby: 0 });
  db = createFakeDb({
    flo_kind_flags: ['payment.unknown', 'expense.vehicle'].map((kind) => ({ tenant_id: TENANT, kind, enabled: true, reason: 'test' })),
    expenses: [RECZNY, KOPIA, Z_KSEF].map((id) => ({
      id, tenant_id: TENANT, source: id === Z_KSEF ? 'ksef_inbox' : 'manual', ksef_invoice_id: null,
      seller_name: 'Stacja Testowa', gross_amount: 284.6, issue_date: '2026-11-12', ocr_extracted_data: null,
    })),
  });
  // Baza sama wpisuje datę utworzenia; atrapa jej nie zna.
  const push = karty().push.bind(karty());
  karty().push = (...nowe) => push(...nowe.map((k) => ({ created_at: new Date().toISOString(), ...k })));

  const rpc = async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'biuro_klienta') {
      if (m.bladBiura) return { data: null, error: { message: 'connection reset' } };
      return { data: m.biuro ? [{ biuro_id: 'biuro-1', nazwa: m.biuro, logo_storage_key: null }] : [], error: null };
    }
    if (fn !== 'app_notification_publish') throw new Error(`nieoczekiwane RPC ${fn}`);
    m.proby += 1;
    if (m.bladZapisu) return { data: null, error: { message: 'connection reset' } };
    const wpis = args as Wpis;
    const klucz = (w: Wpis) => [w.p_tenant_id, w.p_kind, w.p_object_key].join('|');
    if (m.wpisy.some((w) => klucz(w) === klucz(wpis))) return { data: 0, error: null };
    m.wpisy.push(wpis);
    return { data: 1, error: null };
  };
  m.client = { ...(db.client as object), rpc };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('powiadomienie o pytaniach', () => {
  it('dwa pytania utworzone razem: jedno powiadomienie z liczbą 2 i nazwą biura; ponowienie nie dodaje drugiego', async () => {
    await zapytajKlienta(TENANT, [przelew(1), AUTO]);
    const oczekiwane = [{
      p_tenant_id: TENANT, p_kind: 'biuro_pytania', p_object_key: '2026-11-20', p_title: 'Biuro Wzorcowe: 2 krótkie pytania',
      p_body: 'Odpowiesz na nie w aplikacji FaktWay na telefonie.', p_link: null,
    }];
    expect(m.wpisy).toEqual(oczekiwane);

    await zapytajKlienta(TENANT, [przelew(1), AUTO]);
    // Nowe pytanie tego samego dnia: dalej jedno powiadomienie dziennie.
    await zapytajKlienta(TENANT, [przelew(2)]);
    expect(m.wpisy).toEqual(oczekiwane);
  });

  it('błąd bazy po pierwszym pytaniu: klient dostaje powiadomienie o tym, które powstało (Z-135)', async () => {
    const { client } = m as { client: { from: (nazwa: string) => unknown } };
    let zapisane = 0;
    m.client = { ...client, from: (nazwa: string) => {
      const tabela = client.from(nazwa) as { insert: (row: unknown) => unknown };
      if (nazwa !== 'flo_proposals') return tabela;
      return { ...tabela, insert: (row: unknown) => {
        if (++zapisane === 2) throw new Error('zerwane połączenie');
        return tabela.insert(row);
      } };
    } };
    await expect(zapytajKlienta(TENANT, [przelew(1), przelew(2)])).rejects.toThrow('zerwane połączenie');
    expect(m.wpisy.map((w) => w.p_title)).toEqual([tytul(1)]);
  });

  it('liczy wszystkie otwarte pytania do klienta, a nie tylko nowe', async () => {
    karta('stara');
    karta('zdjecie', { kind: 'expense.review', payload: { expenseId: RECZNY } });
    // Karty, które nie są pytaniem do klienta.
    karta('po-terminie', { expires_at: NOW.toISOString() });
    karta('zamknieta', { status: 'done' });
    karta('podatek', { kind: 'tax.deadline' });
    karta('z-ksef', { kind: 'expense.review', payload: { expenseId: Z_KSEF } });
    karta('kopia', { kind: 'expense.review', payload: { expenseId: KOPIA } });
    karta('zly-koszt', { kind: 'expense.review', payload: { expenseId: 'nie-uuid' } });
    karta('cudza', { tenant_id: 'ten-2' });
    db.tables.expense_ksef_copies.push(
      { tenant_id: TENANT, copy_expense_id: KOPIA, status: 'linked' },
      { tenant_id: TENANT, copy_expense_id: RECZNY, status: 'rejected' },
    );
    await zapytajKlienta(TENANT, [przelew(1)]);
    expect(wpisy('biuro_pytania').map((w) => w.p_title)).toEqual(['Biuro Wzorcowe: 3 krótkie pytania']);
  });

  it('więcej kart niż jedna strona odczytu: liczba jest pełna', async () => {
    // Pytania o reguły: o przelew i auto czeka naraz najwyżej pięć (Z-135).
    for (let i = 0; i < 230; i++) karta(`k-${String(i).padStart(3, '0')}`, { kind: 'expense.rule' });
    await zapytajKlienta(TENANT, [przelew(1)]);
    expect(wpisy('biuro_pytania').map((w) => w.p_title)).toEqual(['Biuro Wzorcowe: 231 krótkich pytań']);
  });

  it('dzień według Europe/Warsaw: 23:30 i 0:30 to dwa dni, choć w UTC jeden', async () => {
    vi.setSystemTime(new Date('2026-11-20T22:30:00.000Z'));
    await zapytajKlienta(TENANT, [przelew(1)]);
    vi.setSystemTime(new Date('2026-11-20T23:30:00.000Z'));
    await zapytajKlienta(TENANT, [przelew(2)]);
    expect(m.wpisy.map((w) => w.p_object_key)).toEqual(['2026-11-20', '2026-11-21']);
    expect(m.wpisy.map((w) => w.p_title)).toEqual([tytul(1), tytul(2)]);
  });

  it('karta sprzed północy, liczenie po północy: powiadomienie jest', async () => {
    vi.setSystemTime(new Date('2026-11-20T22:59:59.000Z'));
    const { rpc } = m.client as { rpc: (fn: string, args: Record<string, unknown>) => Promise<unknown> };
    Object.assign(m.client as object, {
      rpc: (fn: string, args: Record<string, unknown>) => {
        // Odczyt biura jest między utworzeniem karty a liczeniem.
        if (fn === 'biuro_klienta') vi.setSystemTime(new Date('2026-11-20T23:00:01.000Z'));
        return rpc(fn, args);
      },
    });
    await zapytajKlienta(TENANT, [przelew(1)]);
    expect(m.wpisy.map((w) => w.p_object_key)).toEqual(['2026-11-21']);
    expect(m.wpisy.map((w) => w.p_title)).toEqual([tytul(1)]);
  });

  it('te same pytania następnego dnia: bez przypomnienia', async () => {
    await zapytajKlienta(TENANT, [przelew(1)]);
    vi.setSystemTime(new Date('2026-11-21T10:00:00.000Z'));
    expect(await zapytajKlienta(TENANT, [przelew(1)])).toMatchObject([{ status: 'updated' }]);
    expect(m.wpisy).toHaveLength(1);
  });

  it('bez nowej karty (koszt, którego nie ma) powiadomienia nie ma, choć czekają starsze pytania', async () => {
    karta('stara');
    expect(await zapytajKlienta(TENANT, [{ ...AUTO, expenseId: 'brak' } as Pytanie])).toEqual([{ status: 'no_expense' }]);
    expect(m.proby).toBe(0);
  });

  it.each([
    ['firma bez biura', { biuro: null }, undefined],
    ['wyłączona flaga biur', { biuroWlaczone: false }, undefined],
    ['powiadom: false', {}, { powiadom: false }],
  ])('%s: karta powstaje, powiadomienia nie ma', async (_opis, stan, opcje) => {
    Object.assign(m, stan);
    expect(await zapytajKlienta(TENANT, [przelew(1)], opcje)).toMatchObject([{ status: 'created' }]);
    expect(karty()).toHaveLength(1);
    expect(m.proby).toBe(0);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it.each([['zapis', { bladZapisu: true }], ['odczyt biura', { bladBiura: true }]])(
    'nieudany %s: karty zostają, błąd jest zgłoszony, a ponowienie tego dnia zapisuje powiadomienie',
    async (_opis, awaria) => {
      Object.assign(m, awaria);
      expect(await zapytajKlienta(TENANT, [przelew(1), AUTO])).toMatchObject([{ status: 'created' }, { status: 'created' }]);
      expect(karty().map((k) => k.status)).toEqual(['open', 'open']);
      expect(m.wpisy).toEqual([]);
      expect(sentry.captureException).toHaveBeenCalledTimes(1);

      Object.assign(m, { bladZapisu: false, bladBiura: false });
      expect(await zapytajKlienta(TENANT, [przelew(1), AUTO])).toMatchObject([{ status: 'updated' }, { status: 'updated' }]);
      expect(m.wpisy.map((w) => w.p_title)).toEqual(['Biuro Wzorcowe: 2 krótkie pytania']);
    },
  );
});

describe('powiadomienie o kwotach', () => {
  it('jedno na wersję; poprawka dostaje własne, z innym tekstem i bez kwoty (Z-145)', async () => {
    const wyslij = (wersja: number, poprawka: boolean) => powiadomOKwotach(TENANT, '2026-11', { wersja, poprawka });
    expect(await wyslij(1, false)).toEqual({ status: 'zapisane', nowe: 1 });
    expect(await wyslij(1, false)).toEqual({ status: 'zapisane', nowe: 0 });
    expect(await wyslij(2, true)).toEqual({ status: 'zapisane', nowe: 1 });
    expect(await wyslij(2, true)).toEqual({ status: 'zapisane', nowe: 0 });
    const wpis = { p_tenant_id: TENANT, p_kind: 'biuro_kwoty', p_link: null };
    expect(m.wpisy).toEqual([
      { ...wpis, p_object_key: '2026-11:1', p_title: 'Biuro Wzorcowe: kwoty do zapłaty za listopad', p_body: 'Kwoty i terminy są w aplikacji FaktWay na telefonie.' },
      {
        ...wpis, p_object_key: '2026-11:2', p_title: 'Biuro Wzorcowe: poprawione kwoty za listopad',
        p_body: 'Kwoty wysłane wcześniej się zmieniły. Aktualne kwoty i terminy są w aplikacji FaktWay na telefonie.',
      },
    ]);
  });

  it('firma bez biura nie dostaje wpisu, a błąd zapisu wraca jako wynik', async () => {
    m.biuro = null;
    expect(await powiadomOKwotach(TENANT, '2026-11', { wersja: 1, poprawka: false })).toEqual({ status: 'bez_biura' });
    Object.assign(m, { biuro: 'Wzorcowe', bladZapisu: true });
    expect(await powiadomOKwotach(TENANT, '2026-11', { wersja: 1, poprawka: false })).toEqual({ status: 'blad' });
    expect(m.wpisy).toEqual([]);
  });

  it.each([['2026-13', 1], ['2026-11-01', 1], ['2026-11', 0], ['2026-11', 1.5]])(
    'miesiąc %s i wersja %s: błąd bez zapisu',
    async (miesiac, wersja) => {
      expect(await powiadomOKwotach(TENANT, miesiac, { wersja, poprawka: false })).toEqual({ status: 'blad' });
      expect(m.proby).toBe(0);
    },
  );
});

describe('treść', () => {
  const pytania = (liczba: number, nazwaBiura = 'Wzorcowe') =>
    biuroPytaniaNotification({ tenantId: TENANT, nazwaBiura, liczba, dzien: '2026-11-20' }).title;

  it.each([
    [1, '1 krótkie pytanie'],
    [2, '2 krótkie pytania'],
    [5, '5 krótkich pytań'],
    [22, '22 krótkie pytania'],
  ])('odmiana dla %i', (liczba, tekst) => {
    expect(pytania(liczba)).toBe(`Biuro Wzorcowe: ${tekst}`);
  });

  it('nazwa, która sama zaczyna się od „Biuro”, nie powtarza tego słowa', () => {
    expect(pytania(1, 'Biuro Wzorcowe')).toBe('Biuro Wzorcowe: 1 krótkie pytanie');
    expect(pytania(1, 'BIURO KWIATEK')).toBe('BIURO KWIATEK: 1 krótkie pytanie');
    expect(pytania(1, 'Biurowiec')).toBe('Biuro Biurowiec: 1 krótkie pytanie');
  });

  it('oba rodzaje bez kwoty i nazwy kontrahenta, z pustym linkiem', async () => {
    await zapytajKlienta(TENANT, [przelew(1), AUTO]);
    await powiadomOKwotach(TENANT, '2026-11', { wersja: 1, poprawka: false });
    await powiadomOKwotach(TENANT, '2026-11', { wersja: 2, poprawka: true });
    expect(m.wpisy.map((w) => w.p_kind)).toEqual(['biuro_pytania', 'biuro_kwoty', 'biuro_kwoty']);
    for (const w of m.wpisy) {
      const tekst = `${w.p_title} ${w.p_body}`;
      expect(tekst).not.toMatch(/zł|PLN|\d[ \u00a0]?\d|\d,\d|2300|284/);
      expect(tekst).not.toMatch(/Testow|Stacja/);
      expect(w.p_link).toBeNull();
    }
  });
});

it('oba rodzaje są na liście, a moduł nie sięga po push', () => {
  expect(APP_NOTIFICATION_KINDS).toEqual(expect.arrayContaining(['biuro_pytania', 'biuro_kwoty']));
  for (const plik of ['lib/biuro/powiadomienia.ts', 'lib/flo/functions/pytanie-klienta.ts', 'lib/app-notifications/publish.ts']) {
    expect(readFileSync(join(process.cwd(), plik), 'utf8'), plik).not.toMatch(/push\/|sendPush/);
  }
});
