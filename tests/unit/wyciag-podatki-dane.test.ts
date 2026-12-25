import { readFileSync } from 'node:fs';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Dane sekcji „Zapłaty do ZUS i urzędu skarbowego” (krok 3.2, część 2):
 * prawdziwe `czytajPrzelewyPodatkowe`, wyłącznik modułu i propozycje; atrapy
 * tylko dla bazy (RPC `bank_tax_operations`, flaga firmy, `tax_settlements`)
 * i globalnej flagi. Dopisane po kodzie.
 */

const m = vi.hoisted(() => ({ globalStop: vi.fn(), rpc: vi.fn(), biuro: vi.fn(), sentry: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry }));
/** `biuro_klienci` czyta klient serwisowy (`firmaMaBiuro`). */
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: m.biuro }) }) }) }),
}));
// Globalny stop księgowości czyta się rozstrzygająco (F11-B6, #553):
// `czyKsiegowoscWlaczona` woła `getGlobalFlagForExecution`, więc atrapa ma obie.
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: m.globalStop,
  getGlobalFlagForExecution: m.globalStop,
}));

const { kwotyOdBiura, zaplataPoPominieciu, ZAPLATA_SKLADEK_W_APLIKACJI } = await import('@/lib/import/bank/podatki');
const { czytajPrzelewyPodatkowe } = await import('@/lib/import/bank/podatki-dane');

const TENANT = '22222222-2222-4222-8222-222222222222';
const OP_ZUS = '66666666-6666-4666-8666-666666666661';
const OP_DONE = '66666666-6666-4666-8666-666666666663';
const SP = '77777777-7777-4777-8777-777777777771';
const ZD = '77777777-7777-4777-8777-777777777772';
const RY_08 = '77777777-7777-4777-8777-777777777774';

const db = {
  flaga: true,
  bladRozliczen: false,
  rozliczenia: [
    { id: SP, okres: '2026-09-01', rodzaj: 'zus_spoleczne', wersja: 1, kwota_gr: 150000, status: 'zatwierdzone', zaplacone_o: null },
    { id: ZD, okres: '2026-09-01', rodzaj: 'zdrowotna', wersja: 1, kwota_gr: '50000', status: 'zatwierdzone', zaplacone_o: null },
    { id: RY_08, okres: '2026-08-01', rodzaj: 'ryczalt', wersja: 1, kwota_gr: 110000, status: 'zaplacone', zaplacone_o: '2026-09-18' },
  ],
};

function from(table: string) {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order']) chain[method] = () => chain;
  chain.maybeSingle = async () => {
    if (table !== 'tenant_feature_flags') throw new Error(table);
    return { data: { ksiegowosc_enabled: db.flaga }, error: null };
  };
  chain.range = async () => {
    if (table !== 'tax_settlements') throw new Error(table);
    if (db.bladRozliczen) return { data: null, count: null, error: { code: 'XX000', message: 'awaria' } };
    return { data: db.rozliczenia, count: db.rozliczenia.length, error: null };
  };
  return chain;
}

const client = { from, rpc: m.rpc } as never;

const RPC = {
  pending: [
    { id: OP_ZUS, tax_kind: 'zus', account: 'PL61109010140000071219812874', booking_date: '2026-10-15', amount: -2000, counterparty_name: 'ZUS', counterparty_account: null, title: null },
  ],
  pending_total: 1,
  decided: [
    { id: OP_DONE, tax_kind: 'us', booking_date: '2026-09-18', amount: '-1100.00', state: 'confirmed', decided_at: '2026-09-19T08:00:00Z', settlement_ids: [RY_08], marked_ids: [RY_08], title: null },
  ],
  links: [{ id: OP_DONE, booking_date: '2026-09-18', settlement_ids: [RY_08] }],
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(db, { flaga: true, bladRozliczen: false });
  m.globalStop.mockResolvedValue(false);
  m.rpc.mockResolvedValue({ data: RPC, error: null });
  m.biuro.mockResolvedValue({ data: null, error: null });
});

describe('czytajPrzelewyPodatkowe', () => {
  it('moduł wyłączony dla firmy albo globalnie: brak sekcji i propozycji, bez odczytu przelewów', async () => {
    db.flaga = false;
    expect(await czytajPrzelewyPodatkowe(client, TENANT)).toBeNull();
    db.flaga = true;
    m.globalStop.mockResolvedValue(true);
    expect(await czytajPrzelewyPodatkowe(client, TENANT)).toBeNull();
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('moduł włączony: propozycja zapłaty ZUS i opis ostatniej decyzji', async () => {
    const wynik = await czytajPrzelewyPodatkowe(client, TENANT);
    expect(m.rpc).toHaveBeenCalledWith('bank_tax_operations');
    expect(wynik).toMatchObject({ ok: true, pendingTotal: 1, bladRozliczen: false });
    if (!wynik?.ok) throw new Error('brak danych');
    expect(wynik.pending[0]?.propozycja?.przypisanie).toMatchObject({ sposob: 'kwota', opcja: { ids: [SP, ZD], wyliczoneGr: 200000 } });
    expect(wynik.pending[0]?.opis).toContain('Zapłata ZUS za wrzesień 2026');
    expect(wynik.decided[0]).toMatchObject({ id: OP_DONE, state: 'confirmed', zmienione: false });
    expect(wynik.decided[0]?.opis).toContain('Zapłata ryczałtu za sierpień 2026');
  });

  it('rozliczeń nie udało się wczytać: przelewy bez propozycji, z komunikatem', async () => {
    db.bladRozliczen = true;
    const wynik = await czytajPrzelewyPodatkowe(client, TENANT);
    expect(wynik).toMatchObject({ ok: true, bladRozliczen: true });
    if (!wynik?.ok) throw new Error('brak danych');
    expect(wynik.pending[0]).toMatchObject({ id: OP_ZUS, propozycja: null, opis: null });
  });

  it('błąd albo inny kształt RPC: komunikat zamiast pustej listy', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'brak funkcji' } });
    expect(await czytajPrzelewyPodatkowe(client, TENANT)).toEqual({ ok: false, error: expect.stringContaining('Nie udało się wczytać przelewów') });
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: [{ ...RPC.pending[0], amount: 2000 }] }, error: null });
    expect(await czytajPrzelewyPodatkowe(client, TENANT)).toMatchObject({ ok: false });
  });
});

describe('przelew bez zatwierdzonego rozliczenia (Z-114)', () => {
  const OP_US = '66666666-6666-4666-8666-666666666662';
  const PRZELEWY = [
    RPC.pending[0],
    { ...RPC.pending[0], id: OP_US, tax_kind: 'us', amount: -1200, title: '/TI/N1234567890/OKR/26M09/SFP/PPE/' },
  ];
  const JAK_DOTAD = 'Miesiąc zatwierdza się w Księgowości, w „Ten miesiąc”; do tego czasu przelew czeka tutaj.';
  const BIURO_ZUS = 'Kwoty podaje biuro rachunkowe. Zapłatę składek oznacza się w aplikacji FaktWay na telefonie, w zakładce „Księgowość”. Ten przelew można tu pominąć.';
  const BIURO_US = 'Kwoty podaje biuro rachunkowe. Zapłaty podatku nie oznacza się w FaktWay. Ten przelew można tu pominąć.';
  /** Tylko `biuroEnabled`; globalny stop księgowości zostaje wyłączony. */
  const flagaBiura = (wlaczona: boolean) => m.globalStop.mockImplementation(async (flaga: string) => flaga === 'biuroEnabled' && wlaczona);
  const zBiurem = (rodzaj = 'dzialalnosc') => m.biuro.mockResolvedValue({ data: { rodzaj }, error: null });

  async function przelewy() {
    const wynik = await czytajPrzelewyPodatkowe(client, TENANT);
    if (!wynik?.ok) throw new Error('brak danych');
    return wynik;
  }
  const opisy = async () => Object.fromEntries((await przelewy()).pending.map((p) => [p.id, p.opis ?? '']));

  const zapisane = db.rozliczenia;
  beforeEach(() => {
    db.rozliczenia = [];
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: PRZELEWY, pending_total: 2, decided: [], links: [] }, error: null });
  });
  afterAll(() => { db.rozliczenia = zapisane; });

  it.each([['ZUS', OP_ZUS, BIURO_ZUS, 'podatku'], ['urzędu', OP_US, BIURO_US, 'składek']])('firma z biurem, przelew do %s: zdanie o biurze, bez odesłania do „Ten miesiąc”', async (_opis, id, zdanie, obce) => {
    flagaBiura(true);
    zBiurem();
    const opis = (await opisy())[id];
    expect(opis).toContain(zdanie);
    expect(opis).not.toContain(obce);
    expect(opis).not.toContain('Ten miesiąc');
    expect((await przelewy()).maBiuro).toBe(true);
  });

  it('spółka z biurem: aplikacja nie ma jej kwot, więc „Bank” tam nie odsyła i nie zachęca do pominięcia przelewu', async () => {
    flagaBiura(true);
    zBiurem('spolka');
    const opis = (await opisy())[OP_ZUS];
    expect(opis).toContain('Kwoty podaje biuro rachunkowe. Zapłaty składek nie da się jeszcze oznaczyć w FaktWay. Ten przelew może tu zostać.');
    expect(opis).not.toMatch(/w aplikacji|pominąć/);
    expect((await przelewy()).maBiuro).toBe('spolka');
  });

  it('przelew do urzędu bez okresu w tytule: w firmie z biurem nie każe wybierać ręcznie z pustej listy', async () => {
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: [{ ...PRZELEWY[1], title: 'PODATEK ZA WRZESIEŃ' }], pending_total: 1, decided: [], links: [] }, error: null });
    flagaBiura(true);
    expect((await opisy())[OP_US]).toContain('wybiera się ręcznie');
    zBiurem();
    const opis = (await opisy())[OP_US];
    expect(opis).toContain(BIURO_US);
    expect(opis).not.toContain('ręcznie');
  });

  it.each([
    ['firma bez biura', () => flagaBiura(true)],
    ['wyłączona flaga', () => { flagaBiura(false); zBiurem(); }],
  ])('%s: tekst jak dotąd', async (_opis, ustaw) => {
    ustaw();
    for (const opis of Object.values(await opisy())) expect(opis).toContain(JAK_DOTAD);
    expect((await przelewy()).maBiuro).toBe(false);
  });

  it('nie udało się sprawdzić biura: przelewy zostają, bez wskazania złego miejsca, z wpisem w Sentry', async () => {
    flagaBiura(true);
    m.biuro.mockResolvedValue({ data: null, error: { message: 'awaria' } });
    const lista = Object.values(await opisy());
    expect(lista).toHaveLength(2);
    for (const opis of lista) {
      expect(opis).toContain('Nie udało się sprawdzić, czy kwoty tej firmy podaje biuro rachunkowe.');
      expect(opis).not.toContain('Ten miesiąc');
      expect(opis).not.toContain('pominąć');
    }
    expect(m.sentry).toHaveBeenCalledTimes(1);
  });

  it('do aplikacji i do pominięcia przelewu ZUS odsyła dopiero z ekranem zapłaty składek (Z-036)', () => {
    // Sam odczyt `biuro/kwoty` nie wystarcza: arkusz przelewu musi wysyłać zapłatę.
    const arkusz = readFileSync('mobile/src/komponenty/kwoty-biura.tsx', 'utf8').split('export function ArkuszKwotyBiura')[1] ?? '';
    const maEkran = /`biuro\/kwoty\/\$\{s\.id\}\/zaplata`, \{ metoda: 'POST'/.test(arkusz) && readFileSync('mobile/src/app/(zakladki)/ksiegowosc/przelew.tsx', 'utf8').includes('<ArkuszKwotyBiura ');
    expect(ZAPLATA_SKLADEK_W_APLIKACJI && !maEkran).toBe(false);

    const zAplikacja = 'Zapłatę składek oznacza się w aplikacji FaktWay na telefonie, w zakładce „Księgowość”.';
    expect(kwotyOdBiura('zus', true)).toBe(`Kwoty podaje biuro rachunkowe. ${zAplikacja} Ten przelew można tu pominąć.`);
    expect(zaplataPoPominieciu('zus', true, true)).toBe(zAplikacja);
    for (const zdanie of [kwotyOdBiura('zus', false), zaplataPoPominieciu('zus', true, false)]) expect(zdanie).not.toMatch(/w aplikacji|pominąć/);
    for (const wAplikacji of [true, false]) expect(kwotyOdBiura('us', wAplikacji)).toBe(BIURO_US);
  });

  it('bez przelewów do sprawdzenia o biuro nie pyta', async () => {
    flagaBiura(true);
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: [], pending_total: 0 }, error: null });
    await przelewy();
    expect(m.biuro).not.toHaveBeenCalled();
  });
});
