import { AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listaKontrolna, type IdWiersza } from '@/lib/biuro/lista-kontrolna';
import { czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { miesiacPytania } from '@/lib/biuro/tresc-pytania';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import { sprawdzoneWyjatki, wyjatki } from '@/lib/biuro/wyjatki';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, powiazanie, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-029: odczyt miesiąca jednej firmy na bazie w pamięci. Zapytania i RLS
 * na prawdziwej bazie: `tests/rls-biuro-miesiac-klienta.test.ts`.
 */
const m = vi.hoisted(() => ({ client: null as unknown, org: vi.fn(), wlaczony: true, tenMiesiac: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: async (org: string) => { m.org(org); return m.client; } }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.wlaczony }) }));

const T = id(1);
const KTO = id(2);
const TERAZ = new Date('2026-12-10T12:00:00Z');
const BANK = { pending: [], decided: [], accounts: [], pending_total: 0, confirmed_total: 0, skipped_total: 0 };

/** Wiersz tablicy klientów (00254): z niego strona wie, czy firma jest połączona z KSeF. */
const STAN: Row = {
  tenant_id: T, nazwa: 'Klient Testowy', nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0,
  najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 0, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null,
  dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null,
};
const koszt = (n: number, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, issue_date: '2026-11-10', seller_name: 'Hurtownia', seller_nip: '525-224-15-85', gross_amount: '123.00', is_reviewed: false,
  source: 'manual', ksef_invoice_id: null, ocr_extracted_data: null, faktura: null, ...o,
});
const zKsef = (n: number, o: Row = {}) => koszt(n, { source: 'ksef_inbox', ksef_invoice_id: id(n + 500), faktura: { currency: 'PLN' }, ...o });
const faktura = (n: number, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', created_at: '2026-11-10T10:00:00Z', issue_date: '2026-11-10', net_total: '100.10',
  currency: 'PLN', invoice_kind: 'regular', advance_invoice_ids: [], fa3_data: {}, ...o,
});
const karta = (n: number, kind: string, payload: Row = {}, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, kind, status: 'open', payload, title: 'Pytanie?', created_at: '2026-12-05T10:00:00Z', expires_at: '2027-01-05T10:00:00Z', ...o,
});
/** Chwila odpowiedzi: `executeProposal` zużywa zgodę i zamyka kartę z tym samym czasem. */
const ODPOWIEDZ = '2026-12-06T10:00:00Z';
const ODPOWIEDZI = ['podwykonawca', 'inne', 'prywatne', 'nie_wiem'].map((o) => ({ id: o, label: o }));
const zgoda = (n: number, kartaNr: number, value: string, consumed_at: string | null): Row => ({
  id: id(n), tenant_id: T, proposal_id: id(kartaNr), user_id: KTO, consumed_at, snapshot: { input: { value }, payload: { odpowiedzi: ODPOWIEDZI } },
});

function baza(tabele: MemoryTables, o: { stan?: Row; padaTabela?: string; /** Pada zapytanie z `in` po tej kolumnie. */ padaKolumna?: string; padaRpc?: string; klienci?: Row[]; bank?: unknown; user?: string | null; bladSesji?: Error } = {}) {
  const pamiec = memoryClient({ biuro_klienci: [powiazanie(id(3))], ...tabele }, { maxRows: 1000 });
  const uzyte: string[] = [];
  const padnij = () => {
    const q: Record<string, unknown> = new Proxy({}, { get: (_c, k) => (k === 'then' ? (tak: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak) : () => q) });
    return q;
  };
  const client = {
    auth: { getUser: async () => ({ data: { user: o.user === null ? null : { id: o.user ?? KTO } }, error: o.bladSesji ?? null }) },
    rpc: (nazwa: string) => {
      uzyte.push(nazwa);
      if (nazwa === o.padaRpc) return padnij();
      if (nazwa === 'biuro_stan_miesiaca') return Promise.resolve({ data: [{ ...STAN, ...o.stan }], error: null });
      if (nazwa === 'bank_operations') return Promise.resolve({ data: o.bank ?? BANK, error: null });
      return memoryClient({ klienci: o.klienci ?? [{ tenant_id: T, biuro_id: id(3), rodzaj: 'dzialalnosc' }] }).from('klienci').select();
    },
    from: (tabela: string) => {
      uzyte.push(tabela);
      if (tabela === o.padaTabela) return padnij();
      const q = pamiec.from(tabela);
      const { select } = q;
      const w = q.in;
      return Object.assign(q, {
        returns: () => q,
        in: (kolumna: string, wartosci: unknown[]) => (kolumna === o.padaKolumna ? padnij() : w(kolumna, wartosci)),
        // Kolumny tabeli firm: są w niej też dane dostępowe do KSeF.
        select: (kolumny?: string) => { if (tabela === 'tenants') uzyte.push(`tenants:${kolumny}`); return select(kolumny); },
      });
    },
  };
  m.client = client;
  return uzyte;
}
async function czytaj(tabele: MemoryTables = {}, o: Parameters<typeof baza>[1] = {}): Promise<DaneKlienta> {
  baza(tabele, o);
  const wynik = await czytajMiesiacKlienta(T, '2026-11', TERAZ);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane;
}
const wiersz = (d: DaneKlienta, szukany: IdWiersza) => listaKontrolna(d).find((w) => w.id === szukany)!;
const tytuly = (d: DaneKlienta) => wyjatki(d).otwarte.map((w) => w.tytul);
const ileDoOpisania = (d: DaneKlienta) => tytuly(d).filter((t) => t.startsWith('Koszt do opisania')).length;
const historia = koszt(90, { issue_date: '2026-10-10', is_reviewed: true });

beforeEach(() => {
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  m.org.mockClear();
  m.wlaczony = true;
  m.tenMiesiac.mockReset().mockResolvedValue(wyliczenie());
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('dostęp', () => {
  it.each([
    ['firma spoza listy klientów biura', { klienci: [{ tenant_id: id(99), biuro_id: id(3), rodzaj: 'spolka' }] }],
    ['niezalogowany', { user: null }],
  ])('%s: żadnych danych i żadnego odczytu tabel', async (_opis, o) => {
    const uzyte = baza({ expenses: [koszt(10)] }, o);
    expect(await czytajMiesiacKlienta(T, '2026-11', TERAZ)).toEqual({ ok: false, powod: 'brak_dostepu' });
    expect(uzyte.filter((n) => n !== 'moi_klienci_biura')).toEqual([]);
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });

  it('błąd listy klientów to błąd odczytu, a adres bez identyfikatora firmy nie dochodzi do bazy', async () => {
    baza({}, { padaRpc: 'moi_klienci_biura' });
    expect(await czytajMiesiacKlienta(T, '2026-11', TERAZ)).toEqual({ ok: false, powod: 'odczyt' });
    baza({}, { user: null, bladSesji: new AuthRetryableFetchError('sieć', 0) });
    expect(await czytajMiesiacKlienta(T, '2026-11', TERAZ)).toEqual({ ok: false, powod: 'odczyt' });
    m.org.mockClear();
    expect(await czytajMiesiacKlienta('../inna', '2026-11', TERAZ)).toEqual({ ok: false, powod: 'brak_dostepu' });
    expect(m.org).not.toHaveBeenCalled();
  });

  it('klient z nagłówkiem tej firmy, a kwoty dla zalogowanego z sesji', async () => {
    await czytaj();
    expect(m.org).toHaveBeenCalledWith(T);
    expect(m.tenMiesiac).toHaveBeenCalledWith(m.client, T, '2026-11', { odbiorca: { biuro: KTO } });
  });
});

it('pytanie ze starszego miesiąca nie zmienia stanu, a z tego miesiąca tak (Z-117)', async () => {
  const stan = async (month: string) => {
    const d = await czytaj({ flo_proposals: [karta(20, 'payment.unknown', { month })] }, { stan: { ksef_podlaczony: true } });
    return stanFirmy(d, new Date('2026-12-23T12:00:00Z'));
  };
  expect(await stan('2026-10')).toMatchObject({ stan: 'gotowy', pytania: 0, etapy: { pytania: 'zrobione' } });
  expect(await stan('2026-11')).toMatchObject({ stan: 'czeka', pytania: 1, etapy: { pytania: 'otwarte' } });
});

it.each<[string, Parameters<typeof baza>[1], () => void]>([
  ...['expenses', 'invoices', 'flo_proposals', 'expense_ksef_copies', 'biuro_miesiace', 'biuro_kwoty_wpisane'].map(
    (padaTabela): [string, Parameters<typeof baza>[1], () => void] => [padaTabela, { padaTabela }, () => {}],
  ),
  ['wyliczenie składek', {}, () => m.tenMiesiac.mockRejectedValue(new Error('awaria'))],
])('nieudany odczyt z bazy to „nieznany”, a nie sprawa do decyzji: %s (Z-117)', async (_opis, o, ustaw) => {
  ustaw();
  const d = await czytaj({}, { ...o, stan: { ksef_podlaczony: true } });
  expect(stanFirmy(d, new Date('2026-12-23T12:00:00Z'))).toMatchObject({ stan: 'nieznany', etapy: null });
});

it.each([
  ['połączona według tablicy, także klient biura pokazowego bez danych dostępowych', true, 'ok', '1 dokument, firma jest połączona z KSeF.'],
  ['niepołączona według tablicy', false, 'uwaga', '1 dokument, komplet nieoznaczony.'],
])('o połączeniu z KSeF mówi wiersz tablicy klientów: %s', async (_opis, ksef_podlaczony, stan, zdanie) => {
  const uzyte = baza({ expenses: [koszt(10)] }, { stan: { ksef_podlaczony } });
  const wynik = await czytajMiesiacKlienta(T, '2026-11', TERAZ);
  if (!wynik.ok) throw new Error(wynik.powod);
  expect(wiersz(wynik.dane, 'dokumenty')).toMatchObject({ stan, zdanie });
  // Danych dostępowych do KSeF strona nie czyta wcale: z tabeli firm bierze tylko dzień startu działalności (Z-121).
  expect(uzyte.filter((u) => u.startsWith('tenants:'))).toEqual(['tenants:business_started_on']);
});

describe('koszty i pytania', () => {
  it('nieopisany koszt z KSeF jest do opisania, a jego karta i karta bez expenseId nie są pytaniem', async () => {
    const d = await czytaj({ expenses: [zKsef(10), historia], flo_proposals: [karta(20, 'expense.review', { expenseId: id(10) }), karta(21, 'expense.review', { count: 4 })] });
    expect(tytuly(d)).toEqual(['Koszt do opisania: Hurtownia']);
    expect(wiersz(d, 'pytania').stan).toBe('ok');
    expect(wiersz(d, 'koszty').zdanie).toBe('1 koszt na 123,00 zł brutto, 1 do opisania.');
  });

  it('nieopisany koszt spoza KSeF z otwartą kartą jest pytaniem, a po terminie karty jest do opisania', async () => {
    const tabele = (expires_at: string) => ({ expenses: [koszt(10), historia], flo_proposals: [karta(20, 'expense.review', { expenseId: id(10) }, { expires_at })] });
    const otwarte = await czytaj(tabele('2026-12-10T12:00:01Z'));
    expect([ileDoOpisania(otwarte), wiersz(otwarte, 'pytania').zdanie]).toEqual([0, '1 pytanie bez odpowiedzi, czeka od 05.12.2026.']);
    const poCzasie = await czytaj(tabele('2026-12-10T12:00:00Z'));
    expect([ileDoOpisania(poCzasie), wiersz(poCzasie, 'pytania').stan]).toEqual([1, 'ok']);
  });

  it('pytanie o koszt z innego miesiąca nie liczy się w tym miesiącu', async () => {
    const d = await czytaj({ expenses: [koszt(10, { issue_date: '2026-10-31' })], flo_proposals: [karta(20, 'expense.review', { expenseId: id(10) }, { created_at: '2026-11-15T10:00:00Z' })] });
    expect(d.pytania).toEqual({ ok: true, dane: [] });
  });

  it('połączona kopia nie zmienia liczby, sumy ani wyjątków, a jej karta nie jest pytaniem; niepołączona zmienia', async () => {
    const z = (status: string) => czytaj({
      expenses: [zKsef(10), koszt(11), historia],
      expense_ksef_copies: [{ id: id(30), tenant_id: T, ksef_expense_id: id(10), copy_expense_id: id(11), status }],
      flo_proposals: [karta(20, 'expense.review', { expenseId: id(11) })],
    });
    const polaczona = await z('linked');
    expect(wiersz(polaczona, 'koszty').zdanie).toBe('1 koszt na 123,00 zł brutto, 1 do opisania.');
    expect(wiersz(polaczona, 'pytania').stan).toBe('ok');
    expect(wyjatki(polaczona).otwarte.map((w) => w.link)).toEqual([`/expenses/${id(10)}`]);
    const kandydatka = await z('candidate');
    expect(wiersz(kandydatka, 'koszty').zdanie).toBe('2 koszty na 246,00 zł brutto, 1 do opisania, 1 czeka na odpowiedź klienta.');
  });

  it('pytanie o auto przy połączonej kopii dotyczy kosztu z KSeF: otwarte i po „nie wiem”', async () => {
    const z = (status: string) => czytaj({
      expenses: [zKsef(10), koszt(11), historia],
      expense_ksef_copies: [{ id: id(30), tenant_id: T, ksef_expense_id: id(10), copy_expense_id: id(11), status: 'linked' }],
      flo_proposals: [karta(20, 'expense.vehicle', { expenseId: id(11) }, { status, executed_at: status === 'done' ? ODPOWIEDZ : null })],
      flo_approvals: [zgoda(40, 20, 'nie_wiem', ODPOWIEDZ)],
    });
    expect(tytuly(await z('open'))).toEqual([]);
    expect(tytuly(await z('done'))).toEqual(['Koszt do opisania, klient nie zna odpowiedzi: Hurtownia']);
  });

  it('data z ładunku karty w złej postaci znika, zamiast psuć listę', async () => {
    const d = await czytaj({
      flo_proposals: [karta(20, 'payment.unknown', { month: '2026-11', data: 'wczoraj' }, { status: 'done', executed_at: ODPOWIEDZ })],
      flo_approvals: [zgoda(40, 20, 'nie_wiem', ODPOWIEDZ)],
    });
    expect(d.nieWiem.ok && d.nieWiem.dane[0]).toMatchObject({ pytanie: 'Za co był ten przelew?', szczegoly: 'wyciąg nie podał odbiorcy' });
  });

  it('„nie wiem” o usuniętym koszcie nie jest wyjątkiem', async () => {
    const d = await czytaj({
      flo_proposals: [karta(20, 'expense.vehicle', { expenseId: id(99) }, { status: 'done', created_at: '2026-11-06T10:00:00Z', executed_at: ODPOWIEDZ })],
      flo_approvals: [zgoda(40, 20, 'nie_wiem', ODPOWIEDZ)],
    });
    expect(d.nieWiem).toEqual({ ok: true, dane: [] });
  });

  it('historia to sześć poprzednich miesięcy, NIP porównujemy bez kresek, a koszt w walucie bez kursu nie jest w złotych', async () => {
    const d = await czytaj({
      expenses: [
        koszt(10, { is_reviewed: true, seller_nip: '5252241585' }), koszt(11, { issue_date: '2026-05-01' }), koszt(12, { issue_date: '2026-04-30' }), koszt(13, { issue_date: '2026-12-01' }),
        zKsef(14, { is_reviewed: true, faktura: { currency: 'EUR' } }),
      ],
    });
    expect(d.koszty.ok && [d.koszty.dane.miesiac.map((k) => k.waluta), d.koszty.dane.historia.map((k) => k.id)]).toEqual([['PLN', 'EUR'], [id(11)]]);
    expect(tytuly(d)).toEqual([]);
  });

  it('Z-106: zakup powyżej 10 000 zł czeka na decyzję, ale nie samochód z UE (ma swoją sprawę) ani koszt poza KPiR', async () => {
    const drogi = (n: number, o: Row = {}) => koszt(n, { issue_date: '2027-01-12', is_reviewed: true, is_deductible: true, net_amount: '12000.00', vat_amount: '2760.00', gross_amount: '14760.00', vat_deductible_amount: '2760.00', document_type: 'invoice', kpir_column: 'col_13', category_label: null, ...o });
    const tabele: MemoryTables = {
      tenants: [{ id: T, vat_exemption_basis: null }],
      tax_profiles: [{ id: id(30), tenant_id: T, valid_from: '2026-01-01', forma: 'liniowy' }],
      expenses: [drogi(10), drogi(11), drogi(12, { is_deductible: false }), drogi(13)],
      pojazdy_z_ue: [
        { id: id(31), tenant_id: T, expense_id: id(11), stan: 'czeka', srodek_trwaly: null },
        { id: id(32), tenant_id: T, expense_id: id(13), stan: 'zwykly', srodek_trwaly: 'srodek_trwaly', srodek_trwaly_brutto: '14760.00' },
      ],
    };
    baza(tabele);
    const w = await czytajMiesiacKlienta(T, '2027-01', new Date('2027-02-10T12:00:00Z'));
    expect(w.ok && w.dane.koszty.ok && w.dane.koszty.dane.miesiac.map((k) => k.srodekTrwaly)).toEqual([{ stan: 'czeka', korekta: false }, undefined, undefined, { stan: 'srodek_trwaly', korekta: false }]);
    expect(w.ok && wyjatki(w.dane).otwarte.map((x) => [x.tytul, x.link])).toEqual([['Czeka na decyzję: Hurtownia', `/expenses/${id(10)}`]]);

    // Korekta z lutego do środka trwałego ze stycznia: zakup jest poza okresem, a luty i tak ma wyjątek.
    tabele.expenses!.push(drogi(14, { issue_date: '2027-02-05', net_amount: '-1000.00', vat_amount: '-230.00', gross_amount: '-1230.00', vat_deductible_amount: '-230.00' }));
    const luty = await czytajMiesiacKlienta(T, '2027-02', new Date('2027-03-10T12:00:00Z'));
    expect(luty.ok && luty.dane.koszty.ok && luty.dane.koszty.dane.miesiac.map((k) => k.srodekTrwaly)).toEqual([{ stan: 'czeka', korekta: true }]);
  });

  it('miesiąc pytania: koszt, potem month z ładunku, potem utworzenie w Polsce', () => {
    const k = (payload: Row) => ({ payload, created_at: '2026-11-30T23:30:00Z' });
    expect(miesiacPytania(k({ month: '2026-09' }), { issue_date: '2026-10-31' })).toBe('2026-10');
    expect(miesiacPytania(k({ month: '2026-09' }), null)).toBe('2026-09');
    expect(miesiacPytania(k({ month: '2026-13' }), null)).toBe('2026-12');
  });

  it('„nie wiem” liczy się ze zgody, która zamknęła kartę z tego miesiąca, bez wpisu w dzienniku', async () => {
    const wczesniej = '2026-12-06T09:00:00Z';
    const przelew = (n: number, month = '2026-11') => karta(n, 'payment.unknown', { month }, { status: 'done', executed_at: ODPOWIEDZ });
    const d = await czytaj({
      flo_proposals: [przelew(20), przelew(21), przelew(22, '2026-10'), przelew(23), przelew(24)],
      flo_approvals: [
        zgoda(40, 20, 'inne', wczesniej), zgoda(41, 20, 'nie_wiem', ODPOWIEDZ),
        // Późniejsza inna odpowiedź na to samo pytanie zdejmuje wyjątek.
        zgoda(42, 21, 'nie_wiem', wczesniej), zgoda(43, 21, 'inne', ODPOWIEDZ),
        zgoda(44, 22, 'nie_wiem', ODPOWIEDZ), zgoda(45, 23, 'prywatne', ODPOWIEDZ),
        // Nieużyta zgoda nie zamknęła karty.
        zgoda(46, 24, 'nie_wiem', null),
      ],
    });
    expect(d.nieWiem.ok && d.nieWiem.dane.map((n) => n.kartaId)).toEqual([id(20)]);
  });
});

describe('przelew, do którego klient ma dokument (Z-165)', () => {
  /** Karta i zgoda jak po odpowiedzi z telefonu: przelew 1 850,00 zł z 14 listopada, chyba że test mówi inaczej. */
  const przelew = (n: number, value: string, o: Row = {}) => {
    const payload = { month: '2026-11', data: '2026-11-14', kwotaGr: 185_000, waluta: 'PLN', kontrahent: 'Jan Testowy', ...o };
    return { flo_proposals: karta(n, 'payment.unknown', payload, { status: 'done', executed_at: ODPOWIEDZ }), flo_approvals: zgoda(n + 100, n, value, ODPOWIEDZ) };
  };
  const zPrzelewami = (przelewy: ReturnType<typeof przelew>[], expenses: Row[] = [], reszta: MemoryTables = {}): MemoryTables => ({
    flo_proposals: przelewy.map((p) => p.flo_proposals), flo_approvals: przelewy.map((p) => p.flo_approvals), expenses, ...reszta,
  });
  // Baza oddaje `gross_amount` jako liczbę.
  const rachunek = (n: number, issue_date: string, gross_amount = 1850, o: Row = {}) => koszt(n, { issue_date, gross_amount, is_reviewed: true, ...o });
  const klucze = (d: DaneKlienta) => wyjatki(d).otwarte.map((w) => w.klucz);
  const pozycja = (n: number) => `pytanie:${id(n)}:dokument`;

  it('„mam rachunek” i „Inne” bez kosztu: po jednej pozycji z kwotą, dniem i odbiorcą, „Prywatne” żadnej, a „Nie wiem” ma dzisiejszą', async () => {
    const d = await czytaj(zPrzelewami([przelew(20, 'podwykonawca'), przelew(21, 'inne', { kwotaGr: 230_000, kontrahent: null }), przelew(22, 'prywatne', { kwotaGr: 1 }), przelew(23, 'nie_wiem', { kwotaGr: 2 })]));
    const [nieWiem, rachunekKlienta, inne, ...reszta] = wyjatki(d).otwarte;
    expect(reszta).toEqual([]);
    expect(nieWiem).toMatchObject({ klucz: `pytanie:${id(23)}`, tytul: 'Klient nie zna odpowiedzi' });
    expect(rachunekKlienta).toEqual({
      klucz: pozycja(20), link: null, tytul: 'Klient ma rachunek na 1 850,00 zł, jeszcze go nie dodał',
      powod: expect.stringMatching(/^Przelew z 14\.11\.2026, odbiorca: Jan Testowy\. .*od 15\.09\.2026 do 15\.12\.2026/),
    });
    expect(inne).toMatchObject({ klucz: pozycja(21), tytul: 'Przelew 2 300,00 zł bez dokumentu, klient odpowiedział „Inne”', powod: expect.stringMatching(/^Przelew z 14\.11\.2026, wyciąg nie podał odbiorcy\./) });
  });

  it.each<[string, string, Row, boolean]>([
    ['60 dni przed przelewem', '2026-09-15', {}, true],
    ['dzień wcześniej', '2026-09-14', {}, false],
    ['w dniu przelewu', '2026-11-14', {}, true],
    ['15. dnia następnego miesiąca', '2026-12-15', {}, true],
    ['16. dnia następnego miesiąca', '2026-12-16', {}, false],
    ['o grosz więcej', '2026-11-14', { gross_amount: 1850.01 }, false],
    ['w euro bez kursu', '2026-11-14', { source: 'ksef_inbox', ksef_invoice_id: id(510), faktura: { currency: 'EUR' } }, false],
    ['ze skrzynki KSeF w złotych', '2026-11-14', { source: 'ksef_inbox', ksef_invoice_id: id(510), faktura: { currency: 'PLN' } }, true],
  ])('koszt %s (%s): czy zamyka pozycję', async (_opis, dzien, o, zamyka) => {
    for (const odpowiedz of ['podwykonawca', 'inne']) {
      const d = await czytaj(zPrzelewami([przelew(20, odpowiedz)], [rachunek(10, dzien, 1850, o)]));
      expect(klucze(d).filter((k) => k.startsWith('pytanie:'))).toEqual(zamyka ? [] : [pozycja(20)]);
    }
  });

  it('jeden koszt zamyka jedną pozycję, a połączona kopia nie jest drugim kosztem; po usunięciu kosztu wraca druga', async () => {
    const dwa = [przelew(20, 'podwykonawca'), przelew(21, 'inne', { data: '2026-11-20' })];
    const zKopia = { expense_ksef_copies: [{ id: id(30), tenant_id: T, ksef_expense_id: id(10), copy_expense_id: id(11), status: 'linked' }] };
    // Także w grudniu, którego strona listopada nie ma w swoich kosztach.
    for (const dzien of ['2026-11-14', '2026-12-03']) {
      expect(klucze(await czytaj(zPrzelewami(dwa, [rachunek(10, dzien), rachunek(11, dzien)], zKopia))), dzien).toEqual([pozycja(21)]);
    }
    expect(klucze(await czytaj(zPrzelewami(dwa, [rachunek(10, '2026-11-14'), rachunek(11, '2026-11-14')])))).toEqual([]);
    expect(klucze(await czytaj(zPrzelewami(dwa)))).toEqual([pozycja(20), pozycja(21)]);
  });

  it('paragon połączony z fakturą do paragonu to jeden zakup, więc zamyka jedną pozycję', async () => {
    const dwa = [przelew(20, 'podwykonawca'), przelew(21, 'inne', { data: '2026-11-20' })];
    const para = (status: string) => ({ expense_receipt_matches: [{ id: id(31), tenant_id: T, invoice_expense_id: id(10), receipt_expense_id: id(11), status }] });
    const oba = [rachunek(10, '2026-11-18'), rachunek(11, '2026-11-14')];
    expect(klucze(await czytaj(zPrzelewami(dwa, oba, para('linked'))))).toEqual([pozycja(21)]);
    expect(klucze(await czytaj(zPrzelewami(dwa, oba, para('candidate'))))).toEqual([]);
    // Faktura do paragonu bywa wystawiona dużo później: dokumentem przelewu jest wtedy sam paragon.
    expect(klucze(await czytaj(zPrzelewami([przelew(20, 'podwykonawca')], [rachunek(10, '2027-01-20'), rachunek(11, '2026-11-14')], para('linked'))))).toEqual([]);
  });

  it('zdjęcie rachunku w euro bez kursu nie zamyka przelewu w złotych', async () => {
    const zdjecie = rachunek(10, '2026-11-14', 1850, { source: 'ocr_photo', ocr_extracted_data: { currency: 'EUR' } });
    expect(klucze(await czytaj(zPrzelewami([przelew(20, 'podwykonawca')], [zdjecie])))).toEqual([pozycja(20)]);
  });

  it('koszty rozdziela się tak, żeby zamknąć jak najwięcej pozycji', async () => {
    // Koszt z 16 września pasuje tylko do pierwszego przelewu, a z 14 grudnia do obu.
    const dwa = [przelew(20, 'podwykonawca', { data: '2026-11-15' }), przelew(21, 'podwykonawca', { data: '2026-11-28' })];
    expect(klucze(await czytaj(zPrzelewami(dwa, [rachunek(10, '2026-12-14'), rachunek(11, '2026-09-16')])))).toEqual([]);
  });

  it('koszt, który zamknął przelew z października, nie zamyka drugi raz przelewu z listopada', async () => {
    const pazdziernik = { month: '2026-10', data: '2026-10-20' };
    const koszty = [rachunek(10, '2026-11-05')];
    expect(klucze(await czytaj(zPrzelewami([przelew(20, 'podwykonawca'), przelew(21, 'inne', pazdziernik)], koszty)))).toEqual([pozycja(20)]);
    // „Prywatne” i inna kwota z października kosztu nie zajmują.
    for (const inny of [przelew(21, 'prywatne', pazdziernik), przelew(21, 'inne', { ...pazdziernik, kwotaGr: 185_001 })]) {
      expect(klucze(await czytaj(zPrzelewami([przelew(20, 'podwykonawca'), inny], koszty)))).toEqual([]);
    }
  });

  it('przelew w euro albo z nieczytelnym ładunkiem zostaje na liście, dopóki biuro go nie sprawdzi', async () => {
    const d = await czytaj(zPrzelewami([przelew(20, 'podwykonawca', { waluta: 'EUR' }), przelew(21, 'inne', { kwotaGr: null, data: 'wczoraj' })], [rachunek(10, '2026-11-14')]));
    expect(wyjatki(d).otwarte.map((w) => [w.tytul, w.powod])).toEqual([
      ['Klient ma rachunek na 1 850,00 EUR, jeszcze go nie dodał', 'Przelew z 14.11.2026, odbiorca: Jan Testowy. Wyjaśnij to z klientem i oznacz jako sprawdzone.'],
      ['Przelew bez dokumentu, klient odpowiedział „Inne”', 'Nie znamy dnia przelewu, nie znamy jego kwoty, odbiorca: Jan Testowy. Wyjaśnij to z klientem i oznacz jako sprawdzone.'],
    ]);
  });

  it('„Sprawdzone” zamyka pozycję na stałe', async () => {
    const d = await czytaj(zPrzelewami([przelew(20, 'podwykonawca')], [], { biuro_miesiace: [{ ...zapis(), tenant_id: T, sprawdzone_wyjatki: [pozycja(20)] }] }));
    expect(klucze(d)).toEqual([]);
    expect(sprawdzoneWyjatki(d).map((w) => w.zapisane)).toEqual([[pozycja(20)]]);
  });

  it('dawne „Sprawdzone” przy „nie wiem” nie zamyka rachunku, o którym klient powiedział później na tej samej karcie', async () => {
    const wczesniej = '2026-12-05T10:00:00Z';
    const tabele = zPrzelewami([przelew(20, 'podwykonawca')], [], { biuro_miesiace: [{ ...zapis(), tenant_id: T, sprawdzone_wyjatki: [`pytanie:${id(20)}`] }] });
    tabele.flo_approvals!.push(zgoda(140, 20, 'nie_wiem', wczesniej));
    expect(klucze(await czytaj(tabele))).toEqual([pozycja(20)]);
  });

  it('sama połączona kopia w okresie zamyka pozycję, gdy jej faktury z KSeF tam nie ma', async () => {
    const kopia = { expense_ksef_copies: [{ id: id(30), tenant_id: T, ksef_expense_id: id(10), copy_expense_id: id(11), status: 'linked' }] };
    expect(klucze(await czytaj(zPrzelewami([przelew(20, 'podwykonawca')], [rachunek(10, '2027-01-20'), rachunek(11, '2026-12-03')], kopia)))).toEqual([]);
  });

  it('nieudany odczyt kosztów do przelewu: komunikat zamiast pustej listy, a awaria odpowiedzi ma jeden komunikat', async () => {
    const d = await czytaj(zPrzelewami([przelew(20, 'podwykonawca')], [rachunek(10, '2026-12-03')]), { padaKolumna: 'gross_amount' });
    expect(d.koszty.ok).toBe(true);
    expect(d.bezKosztu).toEqual({ ok: false, awaria: true, komunikat: 'Nie udało się sprawdzić, czy klient dodał rachunki do przelewów.' });
    expect(wyjatki(d)).toEqual({ otwarte: [], bledy: ['Nie udało się sprawdzić, czy klient dodał rachunki do przelewów.'] });
    const bezZgod = await czytaj(zPrzelewami([przelew(20, 'podwykonawca')]), { padaTabela: 'flo_approvals' });
    expect(wyjatki(bezZgod).bledy).toEqual(['Nie udało się odczytać odpowiedzi klienta.']);
  });
});

describe('sprzedaż, bank, wyliczenie', () => {
  it('liczy tylko bieżące środowisko KSeF i rozdziela miesiące; korekta zmniejsza sumę', async () => {
    const d = await czytaj({
      invoices: [
        faktura(60), faktura(61, { net_total: '-50.05', invoice_kind: 'correction' }), faktura(62, { ksef_environment: 'production' }), faktura(63, { ksef_status: 'draft' }),
        faktura(64, { issue_date: '2026-10-31' }), faktura(65, { issue_date: '2026-09-30' }), faktura(66, { direction: 'incoming' }), faktura(67, { currency: 'EUR' }),
        faktura(68, { fa3_data: { lineAmountTotalsUnknown: 'true' }, net_total: 0 }),
      ],
    });
    expect(d.sprzedaz).toEqual({ ok: true, dane: { miesiac: { liczba: 4, nettoGr: 5_005, bezKwoty: 2, nieprzyjete: 0 }, poprzedni: { liczba: 1, nettoGr: 10_010, bezKwoty: 0, nieprzyjete: 0 }, faktury: expect.any(Array), fakturyPoprzedniego: [expect.objectContaining({ id: id(64), nettoGr: 10_010 })], korektyBezPrzyczyny: [expect.objectContaining({ id: id(61) })], bezPrzyjeciaWRoku: [] } });
    // Te same faktury, które są w sumie, każda ze swoją kwotą (Z-149).
    expect(d.sprzedaz.ok && d.sprzedaz.dane.faktury.map((f) => [f.id, f.nettoGr])).toEqual([[id(60), 10_010], [id(61), -5_005], [id(67), null], [id(68), null]]);
  });

  it('korekta bez przyczyny: z tego miesiąca i środowiska, przyjęta, także z importu; numer z oryginału', async () => {
    const korekta = (n: number, o: Row = {}) => faktura(n, { invoice_kind: 'correction', invoice_type: 'KOR', internal_number: `KOR/${n}`, origin: 'app', net_total: '-50.05', correction_cause: null, ...o });
    const d = await czytaj({
      invoices: [
        faktura(60, { correction_cause: null, invoice_type: 'VAT' }),
        korekta(61), korekta(62, { origin: 'ksef_import', invoice_kind: 'regular', fa3_data: { numerZOryginalu: 'KOR/62/A' }, issue_date: '2026-11-02', currency: 'EUR' }),
        korekta(63, { fa3_data: { lineAmountTotalsUnknown: 'true' }, net_total: 0, issue_date: '2026-11-30' }),
        korekta(64, { correction_cause: 'nowa_okolicznosc' }), korekta(65, { ksef_environment: 'production' }), korekta(66, { issue_date: '2026-10-31' }),
        korekta(67, { ksef_status: 'draft' }), korekta(68, { ksef_status: 'rejected' }), korekta(69, { direction: 'incoming' }),
      ],
    });
    expect(d.sprzedaz.ok && d.sprzedaz.dane.korektyBezPrzyczyny).toEqual([
      { id: id(62), numer: 'KOR/62/A', dataWystawienia: '2026-11-02', nettoGr: -5_005, waluta: 'EUR' },
      { id: id(61), numer: 'KOR/61', dataWystawienia: '2026-11-10', nettoGr: -5_005, waluta: 'PLN' },
      { id: id(63), numer: 'KOR/63', dataWystawienia: '2026-11-30', nettoGr: null, waluta: 'PLN' },
    ]);
  });

  it('faktura rozliczeniowa wchodzi bez rozliczonej zaliczki', async () => {
    const d = await czytaj({ invoices: [faktura(60, { net_total: 1000, invoice_kind: 'final', advance_invoice_ids: [id(61)] }), faktura(61, { net_total: '300.10', invoice_kind: 'advance', issue_date: '2026-08-01' })] });
    expect(d.sprzedaz.ok && d.sprzedaz.dane.miesiac.nettoGr).toBe(69_990);
  });

  it.each([['EUR', 'PLN'], ['PLN', 'EUR']])('faktura rozliczeniowa w %s i zaliczka w %s nie mieszają walut w sumie', async (currency, waluta) => {
    const d = await czytaj({ invoices: [faktura(60, { currency, invoice_kind: 'final', advance_invoice_ids: [id(61)] }), faktura(61, { currency: waluta, invoice_kind: 'advance', issue_date: '2026-08-01' })] });
    expect(d.sprzedaz.ok && d.sprzedaz.dane.miesiac).toMatchObject({ liczba: 1, nettoGr: 0, bezKwoty: 1 });
  });

  it('faktury wysłane, offline i odrzucone są policzone osobno, a szkic nie', async () => {
    const statusy = ['queued', 'sending', 'offline_queued', 'rejected', 'failed', 'draft'];
    const d = await czytaj({ invoices: [faktura(60), ...statusy.map((ksef_status, i) => faktura(61 + i, { ksef_status, ksef_environment: null }))] });
    expect(d.sprzedaz.ok && d.sprzedaz.dane.miesiac).toEqual({ liczba: 1, nettoGr: 10_010, bezKwoty: 0, nieprzyjete: 5 });
  });

  it('faktury bez przyjęcia w KSeF są zebrane od początku roku do końca miesiąca, z bieżącego środowiska', async () => {
    const f = (n: number, ksef_status: string, issue_date: string, o: Row = {}) => faktura(n, { ksef_status, issue_date, ksef_environment: null, internal_number: `FV/${n}`, origin: 'app', ...o });
    const d = await czytaj({
      invoices: [
        f(60, 'rejected', '2026-01-01'), f(61, 'queued', '2026-11-30'), f(62, 'offline_queued', '2026-06-15'), f(63, 'rejected', '2025-12-31'), f(64, 'queued', '2026-12-01'),
        f(65, 'failed', '2026-05-05', { ksef_environment: 'production' }), f(66, 'draft', '2026-11-10'), faktura(67),
      ],
    });
    expect(d.sprzedaz.ok && d.sprzedaz.dane.bezPrzyjeciaWRoku.map((x) => x.numer)).toEqual(['FV/60', 'FV/62', 'FV/61']);
    expect(wyjatki(d).otwarte.find((w) => w.klucz === `nieprzyjeta:${id(60)}:10010`)).toMatchObject({
      tytul: 'Faktura bez przyjęcia w KSeF: FV/60', link: `/invoices/${id(60)}`,
      powod: expect.stringContaining('Faktura sprzedaży FV/60 z 01.01.2026 na 100,10 zł netto nie jest przyjęta w KSeF, więc program jej nie policzył.'),
    });
    expect(wyjatki({ ...d, rodzaj: 'spolka' }).otwarte).toEqual([]);
  });

  it('faktura cofnięta do szkicu zostaje na liście, a szkic, którego nikt nie wysyłał, na nią nie trafia (Z-121)', async () => {
    const szkic = (n: number, o: Row = {}) => faktura(n, { ksef_status: 'draft', ksef_environment: null, issue_date: '2026-10-12', net_total: '15000.00', internal_number: `FV/${n}`, origin: 'app', created_at: '2026-10-12T10:00:00Z', ...o });
    const wpis = (n: number, o: Row = {}): Row => ({ id: id(700 + n), tenant_id: T, action: 'invoice.send_reset', entity_type: 'invoice', entity_id: id(n), ...o });
    const d = await czytaj({
      invoices: [szkic(60), szkic(61), szkic(62), szkic(63, { ksef_status: 'accepted', ksef_environment: 'test' }), szkic(64, { ksef_status: 'rejected' }), szkic(65, { issue_date: '2026-12-01' })],
      audit_logs: [wpis(60), wpis(62, { action: 'invoice.created' }), wpis(63), wpis(64), wpis(65), wpis(61, { tenant_id: id(99) })],
    });
    const otwarte = wyjatki(d).otwarte;
    expect(otwarte.map((w) => w.tytul)).toEqual(['Faktura cofnięta do szkicu: FV/60', 'Faktura bez przyjęcia w KSeF: FV/64']);
    expect(otwarte[0]).toMatchObject({
      klucz: `nieprzyjeta:${id(60)}:1500000`, link: `/invoices/${id(60)}`,
      powod: expect.stringMatching(/FV\/60 z 12\.10\.2026 na 15\s000,00 zł netto wróciła do szkicu po nieudanej wysyłce do KSeF, więc program jej nie policzył\./),
    });
  });

  it.each([
    ['dokładnie rok, więc dziennik jeszcze by pamiętał', '2025-12-10T12:00:00Z', []],
    ['bez daty', null, ['Stary szkic faktury: FV/60']],
    ['ponad rok, więc wpis mógł już zniknąć', '2025-12-10T11:59:59Z', ['Stary szkic faktury: FV/60']],
  ])('szkic bez śladu wysyłki, założony %s (Z-121)', async (_opis, created_at, tytulyWyjatkow) => {
    const d = await czytaj({ invoices: [faktura(60, { ksef_status: 'draft', ksef_environment: null, issue_date: '2026-01-05', internal_number: 'FV/60', origin: 'app', created_at })] });
    const otwarte = wyjatki(d).otwarte;
    expect(otwarte.map((w) => w.tytul)).toEqual(tytulyWyjatkow);
    for (const w of otwarte) expect(w.powod).toContain('jest starym szkicem i nie wiemy, czy była już wysyłana do KSeF, więc program jej nie policzył.');
  });

  it('nieodczytany dziennik zatrzymuje wiersz sprzedaży tylko wtedy, gdy jest o co pytać (Z-121)', async () => {
    const szkic = faktura(60, { ksef_status: 'draft', ksef_environment: null });
    expect((await czytaj({ invoices: [szkic] }, { padaTabela: 'audit_logs' })).sprzedaz).toEqual({ ok: false, komunikat: 'Nie udało się odczytać faktur sprzedaży.', awaria: true });
    expect((await czytaj({ invoices: [faktura(61)] }, { padaTabela: 'audit_logs' })).sprzedaz.ok).toBe(true);
  });

  it('faktura bez przyjęcia należy do miesiąca sprzedaży, a korekta do miesiąca wystawienia; kwota 0 zł i spółka nic nie dają', async () => {
    const f = (n: number, issue_date: string, sale_date: string | null, o: Row = {}) => faktura(n, { ksef_status: 'sending', issue_date, sale_date, ksef_environment: null, internal_number: `FV/${n}`, origin: 'app', ...o });
    const invoices = [
      f(60, '2026-12-03', '2026-11-30'), f(61, '2026-12-03', '2026-12-01'), f(62, '2026-01-05', '2025-12-31'), f(63, '2026-11-20', '2026-12-05', { ksef_status: 'failed' }),
      f(64, '2026-12-03', '2026-11-10', { invoice_kind: 'correction', invoice_type: 'KOR' }), f(65, '2026-11-12', null, { net_total: '0.00' }),
    ];
    const d = await czytaj({ invoices });
    expect(d.sprzedaz.ok && d.sprzedaz.dane.bezPrzyjeciaWRoku.map((x) => x.numer)).toEqual(['FV/65', 'FV/63', 'FV/60']);
    expect(wyjatki(d).otwarte.map((w) => w.tytul)).toEqual(['Faktura bez przyjęcia w KSeF: FV/63', 'Faktura bez przyjęcia w KSeF: FV/60']);
    expect(wyjatki(d).otwarte[0]!.powod).toContain('albo jest w innej fakturze, przyjętej w KSeF i zapisanej w FaktWay');
    const spolka = await czytaj({ invoices }, { klienci: [{ tenant_id: T, biuro_id: id(3), rodzaj: 'spolka' }] });
    expect(spolka.sprzedaz.ok && spolka.sprzedaz.dane.bezPrzyjeciaWRoku).toEqual([]);
  });

  it('przyjęta faktura bez środowiska zatrzymuje wiersz, zamiast zniknąć z sumy', async () => {
    const w = wiersz(await czytaj({ invoices: [faktura(60), faktura(61, { ksef_environment: null })] }), 'sprzedaz');
    expect([w.stan, w.zdanie]).toEqual(['brak', expect.stringContaining('nie ma ustalonego środowiska KSeF')]);
  });

  it('wpływy z miesiąca, z informacją, że lista bazy jest ucięta', async () => {
    const op = (n: number, dzien: string): Row => ({ id: id(n), account: 'PL1', booking_date: dzien, amount: '10.00', currency: 'PLN', state: 'confirmed' });
    const d = await czytaj({}, { bank: { ...BANK, pending: [op(70, '2026-11-30'), op(71, '2026-12-01')], pending_total: 3, decided: [op(72, '2026-11-01')], confirmed_total: 1 } });
    expect(d.bank).toEqual({ ok: true, dane: { czekaja: 1, rozliczone: 1, czekajaKomplet: false, rozliczoneKomplet: true } });
  });

  it('spółka nie ma wyliczenia, a wyłączony moduł to „brak” z powodem, nie błąd odczytu (Z-133)', async () => {
    const spolka = await czytaj({}, { klienci: [{ tenant_id: T, biuro_id: id(3), rodzaj: 'spolka' }] });
    expect(spolka.wyliczenie).toEqual({ ok: true, dane: null });
    m.wlaczony = false;
    const bezModulu = await czytaj();
    expect(bezModulu.wyliczenie).toMatchObject({ ok: true, dane: { ok: false, braki: ['FaktWay nie liczy składek tej firmy, kwotę wpisuje biuro.'] } });
    expect(wiersz(bezModulu, 'wyliczenie')).toMatchObject({ stan: 'brak', zdanie: 'Policzone składki: 0 z 2.' });
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });
});

describe('błąd jednej części to „brak” z komunikatem w jej wierszu', () => {
  it.each<[string, IdWiersza, Parameters<typeof baza>[1]]>([
    ['biuro_stan_miesiaca', 'dokumenty', { padaRpc: 'biuro_stan_miesiaca' }],
    ['expenses', 'koszty', { padaTabela: 'expenses' }],
    ['expense_ksef_copies', 'koszty', { padaTabela: 'expense_ksef_copies' }],
    ['invoices', 'sprzedaz', { padaTabela: 'invoices' }],
    ['flo_proposals', 'pytania', { padaTabela: 'flo_proposals' }],
    ['bank_operations', 'bank', { padaRpc: 'bank_operations' }],
    ['nieznany kształt banku', 'bank', { bank: { pending: 'x' } }],
    ['biuro_miesiace', 'zatwierdzenie', { padaTabela: 'biuro_miesiace' }],
  ])('%s: wiersz „%s”', async (_co, szukany, o) => {
    const d = await czytaj({ expenses: [koszt(10)], invoices: [faktura(60)] }, o);
    expect(wiersz(d, szukany)).toMatchObject({ stan: 'brak', zdanie: expect.stringMatching(/^Nie udało się/) });
    // Bez faktur nie wiadomo, czy są zaliczki bez dnia wykonania, a od nich zależy próg składki zdrowotnej (Z-125).
    expect(wiersz(d, 'wyliczenie').stan).toBe(o?.padaTabela === 'invoices' ? 'uwaga' : 'ok');
  });

  it('awaria odczytu zgód z odpowiedziami jest w błędach wyjątków', async () => {
    const d = await czytaj({ flo_proposals: [karta(20, 'payment.unknown', { month: '2026-11' }, { status: 'done', executed_at: ODPOWIEDZ })] }, { padaTabela: 'flo_approvals' });
    expect(wyjatki(d)).toEqual({ otwarte: [], bledy: ['Nie udało się odczytać odpowiedzi klienta.'] });
  });

  it('awaria wyliczenia nie zabiera reszty', async () => {
    m.tenMiesiac.mockRejectedValue(new Error('awaria'));
    const d = await czytaj({ expenses: [koszt(10)] });
    expect(wiersz(d, 'wyliczenie')).toMatchObject({ stan: 'brak', zdanie: 'Nie udało się odczytać wyliczenia składek.' });
    expect(wiersz(d, 'koszty').stan).toBe('uwaga');
  });
});
