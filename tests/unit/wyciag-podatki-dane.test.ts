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
  const zBiurem = () => m.biuro.mockResolvedValue({ data: { biuro_id: 'biuro-1' }, error: null });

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

  it('przelew do urzędu bez okresu w tytule: w firmie z biurem nie każe wybierać ręcznie z pustej listy', async () => {
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: [{ ...PRZELEWY[1], title: 'PODATEK ZA WRZESIEŃ' }], pending_total: 1, decided: [], links: [] }, error: null });
    flagaBiura(true);
    expect((await opisy())[OP_US]).toContain('wybiera się ręcznie');
    zBiurem();
    const opis = (await opisy())[OP_US];
    expect(opis).toContain(BIURO_US);
    expect(opis).not.toContain('ręcznie');
  });

  it('rozliczenia sprzed przyjścia biura: przelew, który do nich nie pasuje, też ma zdanie o biurze', async () => {
    db.rozliczenia = zapisane;
    const niepasujace = [{ ...PRZELEWY[0], amount: -1999 }, { ...PRZELEWY[1], title: 'PODATEK' }];
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: niepasujace, decided: [], links: [], pending_total: 2 }, error: null });
    flagaBiura(true);
    for (const opis of Object.values(await opisy())) expect(opis).not.toContain('biuro');
    zBiurem();
    const teraz = await opisy();
    expect(teraz[OP_ZUS]).toContain(BIURO_ZUS);
    expect(teraz[OP_US]).toContain(BIURO_US);
  });

  it.each([
    ['jeden taki miesiąc', ['2026-09-01']],
    ['dwa takie miesiące', ['2026-08-01', '2026-09-01']],
  ])('składki równe starym rozliczeniom, %s: w firmie z biurem bez gotowej propozycji, ze zdaniem o biurze', async (_opis, okresy) => {
    db.rozliczenia = okresy.map((okres, i) => ({ ...zapisane[0]!, id: `stare-${i}`, okres, kwota_gr: 200000 }));
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: [{ ...PRZELEWY[0], booking_date: '2026-12-18' }], decided: [], links: [] }, error: null });
    flagaBiura(true);
    expect((await przelewy()).pending[0]!.propozycja!.przypisanie === null).toBe(okresy.length > 1);
    zBiurem();
    const [przelew] = (await przelewy()).pending;
    expect(przelew!.propozycja).toMatchObject({ przypisanie: null });
    expect(przelew!.propozycja!.opcje).toHaveLength(okresy.length);
    expect(przelew!.opis).toContain(BIURO_ZUS);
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

  it('zakładka „Księgowość”, na którą wskazuje zdanie o składkach, jest w aplikacji', () => {
    expect(readFileSync('mobile/src/app/(zakladki)/_layout.tsx', 'utf8')).toContain('Księgowość');
  });

  it('bez przelewów do sprawdzenia o biuro nie pyta', async () => {
    flagaBiura(true);
    m.rpc.mockResolvedValue({ data: { ...RPC, pending: [], pending_total: 0 }, error: null });
    await przelewy();
    expect(m.biuro).not.toHaveBeenCalled();
  });
});
