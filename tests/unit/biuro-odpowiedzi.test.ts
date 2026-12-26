import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-034: pytania i odpowiedzi klienta w odczycie biura. Kartę zamyka prawdziwa akcja
 * klienta (`approveProposal`, `dismissProposal`), a biuro czyta te same wiersze.
 * RLS i prawdziwe zapytania: `tests/rls-biuro-odpowiedzi.test.ts`.
 */
const m = vi.hoisted(() => ({ client: null as unknown, sesja: null as unknown }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), addBreadcrumb: vi.fn() }));
vi.mock('@/lib/supabase/auth-context', () => ({
  requireUserAndActiveOrg: async () => ({ tenantId: '00340034-0000-4000-8000-000000000001', user: { id: 'klient' }, role: 'owner' }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => zOsobami(m.client as FloDbClient, { biuro_klienci: klienci, biuro_pracownicy: pracownicy, memberships: [] }) }));
vi.mock('@/lib/supabase/server', () => ({ createClientForOrg: async () => m.sesja }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: async () => {} }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => false, getGlobalFlagForExecution: async (nazwa: string) => nazwa === 'biuroEnabled' }));

import { approveProposal, dismissProposal } from '@/app/actions/flo';
import { czytajOdpowiedziKlienta, type OdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { renderCopy, renderCopyVariant } from '@/lib/flo/copy';
import { formatMoneyPlain } from '@/lib/flo/money';
import { NIE_WIEM, zapytajKlienta } from '@/lib/flo/functions/pytanie-klienta';
import { listOpen } from '@/lib/flo/proposals';

import type { FloDbClient } from '@/lib/flo/db-types';

import { createFakeDb } from './flo-fake-db';
import { zOsobami } from './helpers/osoby-firmy';

const id = (n: number) => `00340034-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T = id(1);
const [KOSZT_PAZDZIERNIKA, KOSZT_LISTOPADA] = [id(10), id(11)];
/** To, co o koszcie z listopada widział klient w aplikacji. */
const O_AUTO = { pytanie: 'Którego auta dotyczy ten wydatek?', szczegoly: '284,60 zł, Stacja Testowa, 12.11.2026' };
const CZY_SIE_ZGADZA = 'Czy to wydatek Twojej firmy, a sprzedawca, kwota i data się zgadzają?';
const POJAZDY = ['Skoda WA 12345', 'Bus WB 54321'];

type Row = Record<string, unknown>;
let db: ReturnType<typeof createFakeDb>;
let osoby: Row[];
let klienci: Row[];
let pracownicy: Row[];
let padaTabela: string | null;

const koszt = (id: string, issue_date: string, o: Row = {}): Row => ({
  id, tenant_id: T, source: 'manual', ksef_invoice_id: null, seller_name: 'Stacja Testowa', gross_amount: 284.6, issue_date, kpir_column: 'col_13',
  is_reviewed: false, is_deductible: true, ocr_extracted_data: null, ...o,
});
const karta = (n: number, kind: string, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, kind, topic_key: `${kind}:${n}`, status: 'open', title: `Pytanie ${n}`, body: 'Treść', payload: {}, evidence: [], priority: 30,
  fingerprint: 'x', created_at: '2026-11-05T10:00:00Z', expires_at: '2027-01-05T10:00:00Z', approved_at: null, approved_by: null, executed_at: null,
  dismissed_reason: null, dismissed_by: null, dismissed_at: null, ...o,
});
const przegladKosztu = (n: number, expenseId: string, o: Row = {}) => karta(n, 'expense.review', { payload: { expenseId }, ...o });

/** `.returns<T>()` z supabase-js tylko zmienia typ; atrapa FLO go nie zna. */
function zReturns<Q extends object>(q: Q): Q {
  return new Proxy(q, {
    get: (cel, klucz) => {
      if (klucz === 'returns') return () => zReturns(cel);
      const pole = Reflect.get(cel, klucz) as unknown;
      if (typeof pole !== 'function' || klucz === 'then') return pole;
      return (...argumenty: unknown[]) => zReturns((pole as (...a: unknown[]) => object).apply(cel, argumenty));
    },
  });
}

const czas = (chwila: string) => vi.setSystemTime(new Date(chwila));
async function biuro(miesiac: string): Promise<OdpowiedziKlienta> {
  const wynik = await czytajOdpowiedziKlienta(T, miesiac);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.dane;
}
/** Id karty i miesiąc pytania. */
const skrot = (lista: readonly { id: string; miesiac: string }[]) => lista.map((p) => [p.id, p.miesiac]);

/** Pytanie o auto do kosztu; zwraca kartę w widoku klienta. */
async function zapytajOAuto(expenseId: string) {
  const [wynik] = await zapytajKlienta(T, [{ rodzaj: 'expense.vehicle', expenseId, pojazdy: POJAZDY }], { powiadom: false });
  if (wynik?.status !== 'created') throw new Error(wynik?.status);
  // W bazie to `DEFAULT now()`, atrapa go nie nadaje.
  Object.assign(db.tables.flo_proposals.find((k) => k.id === wynik.id)!, { created_at: new Date().toISOString() });
  return (await listOpen(T)).find((k) => k.id === wynik.id)!;
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  padaTabela = null;
  osoby = [{ id: 'klient', name: 'Osoba Testowa' }];
  klienci = [{ tenant_id: T, biuro_id: 'biuro-A', rodzaj: 'dzialalnosc' }];
  pracownicy = [{ id: 'p1', biuro_id: 'biuro-A', user_id: 'biuro' }];
  db = createFakeDb({
    flo_kind_flags: ['payment.unknown', 'expense.vehicle', 'expense.review', 'expense.rule'].map((kind) => ({ tenant_id: T, kind, enabled: true, reason: 'test' })),
    expenses: [koszt(KOSZT_PAZDZIERNIKA, '2026-10-14'), koszt(KOSZT_LISTOPADA, '2026-11-12')],
  });
  m.client = db.client;
  m.sesja = {
    auth: { getUser: async () => ({ data: { user: { id: 'biuro' } }, error: null }) },
    rpc: () => ({ eq: async () => ({ data: klienci, error: null }) }),
    from: (tabela: string) => {
      const awaria: unknown = new Proxy({}, {
        get: (_c, k) => (k === 'then' ? (tak: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak) : () => awaria),
      });
      if (tabela === padaTabela) return awaria;
      if (tabela === 'users') return zReturns(createFakeDb({ expenses: osoby }).client.from('expenses' as 'flo_proposals'));
      if (tabela === 'biuro_pracownicy') return zReturns(createFakeDb({ expenses: pracownicy }).client.from('expenses' as 'flo_proposals'));
      return zReturns(db.client.from(tabela as 'flo_proposals'));
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('odpowiedź zapisana przez klienta', () => {
  it('ma etykietę przycisku, osobę i chwilę odpowiedzi, a pytanie przestaje czekać', async () => {
    czas('2026-12-01T09:00:00Z');
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    expect(await biuro('2026-11')).toEqual({
      czekaja: [{ id: pytanie.id, ...O_AUTO, miesiac: '2026-11', od: '2026-12-01T09:00:00.000Z', zamykaKomplet: false }],
      odpowiedzi: [],
    });

    czas('2026-12-03T10:15:00Z');
    expect(await approveProposal(pytanie.id, pytanie.approvalVersion!, { value: 'pojazd_2' })).toEqual({ ok: true });
    expect(await biuro('2026-11')).toEqual({
      czekaja: [],
      odpowiedzi: [
        {
          id: pytanie.id, ...O_AUTO, miesiac: '2026-11', odpowiedz: 'Bus WB 54321', nieWiem: false,
          kto: 'Osoba Testowa', kiedy: '2026-12-03T10:15:00.000Z',
        },
      ],
    });
  });

  it('odpowiedź i odłożenie przez osobę z biura mają o tym znak, a odpowiedź klienta i osoby z innego biura nie (Z-161)', async () => {
    const zamkniecia: [number, Row][] = [
      [20, { status: 'done', approved_by: 'biuro', executed_at: '2026-12-04T13:00:00Z' }],
      [21, { status: 'dismissed', dismissed_reason: 'not_now', dismissed_by: 'biuro', dismissed_at: '2026-12-04T12:00:00Z' }],
      [22, { status: 'done', approved_by: 'klient', executed_at: '2026-12-04T11:00:00Z' }],
      [23, { status: 'done', approved_by: 'inne-biuro', executed_at: '2026-12-04T10:00:00Z' }],
    ];
    pracownicy.push({ id: 'p2', biuro_id: 'biuro-B', user_id: 'inne-biuro' });
    db.tables.flo_proposals.push(...zamkniecia.map(([n, z]) => przegladKosztu(n, KOSZT_LISTOPADA, z)));
    expect((await biuro('2026-11')).odpowiedzi.map((o) => [o.id, o.zBiura])).toEqual([[id(20), true], [id(21), true], [id(22), undefined], [id(23), undefined]]);
  });

  it('karta na stronie zostaje jak dotąd: osoba z biura może na nią odpowiedzieć, ale biuro widzi, że to nie klient (Z-161)', async () => {
    pracownicy.push({ id: 'p2', biuro_id: 'biuro-A', user_id: 'klient' });
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    expect(await approveProposal(pytanie.id, pytanie.approvalVersion!, { value: 'pojazd_2' })).toEqual({ ok: true });
    expect((await biuro('2026-11')).odpowiedzi).toMatchObject([{ id: pytanie.id, odpowiedz: 'Bus WB 54321', zBiura: true }]);
    // Osoba odchodzi z biura: jej odpowiedź dalej nie jest odpowiedzią klienta.
    pracownicy.pop();
    expect((await biuro('2026-11')).odpowiedzi).toMatchObject([{ id: pytanie.id, zBiura: true }]);
  });

  it('klient, który potem zaczął pracować w biurze, nie dostaje znaku przy dawnej odpowiedzi (Z-161)', async () => {
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    expect(await approveProposal(pytanie.id, pytanie.approvalVersion!, { value: 'pojazd_2' })).toEqual({ ok: true });
    pracownicy.push({ id: 'p2', biuro_id: 'biuro-A', user_id: 'klient' });
    const [odpowiedz] = (await biuro('2026-11')).odpowiedzi;
    expect(odpowiedz).toMatchObject({ id: pytanie.id, kto: 'Osoba Testowa' });
    expect(odpowiedz!.zBiura).toBeUndefined();
  });

  it('liczy się zgoda, która zamknęła kartę, a nie wcześniejsza zużyta z inną odpowiedzią', async () => {
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    db.tables.flo_approvals.push({
      id: id(70), proposal_id: pytanie.id, tenant_id: T, user_id: 'inna-osoba', created_at: '2026-12-10T11:00:00Z', consumed_at: '2026-12-10T11:00:01.000Z',
      expires_at: '2026-12-10T11:30:00Z', snapshot: { input: { value: 'pojazd_1' }, payload: db.tables.flo_proposals[0]!.payload },
    });
    await approveProposal(pytanie.id, pytanie.approvalVersion!, { value: 'pojazd_2' });
    expect((await biuro('2026-11')).odpowiedzi).toMatchObject([{ odpowiedz: 'Bus WB 54321', kto: 'Osoba Testowa' }]);
  });

  it('dwa przelewy na tę samą kwotę: biuro widzi odbiorcę i dzień, gdy pytanie czeka i po odpowiedzi, a brak odbiorcy ma swoje zdanie (Z-136)', async () => {
    const przelew = (operacjaId: string, odbiorca: string | null, data: string) => ({ rodzaj: 'payment.unknown' as const, operacjaId, kwotaGr: 230_000, waluta: 'PLN', odbiorca, data });
    const wyniki = await zapytajKlienta(T, [przelew('op-1', 'Jan Testowy', '2026-11-12'), przelew('op-2', 'Anna Zmyślona', '2026-11-20'), przelew('op-3', null, '2026-11-21')], { powiadom: false });
    db.tables.flo_proposals.forEach((k) => Object.assign(k, { created_at: '2026-12-01T09:00:00Z' }));
    const opisy = [
      '2 300,00 zł, odbiorca: Jan Testowy, 12.11.2026', '2 300,00 zł, odbiorca: Anna Zmyślona, 20.11.2026', '2 300,00 zł, wyciąg nie podał odbiorcy, 21.11.2026',
    ].map((szczegoly) => ['Za co był ten przelew?', szczegoly]);
    const wBiurze = (lista: readonly { pytanie: string; szczegoly: string | null }[]) => lista.map((p) => [p.pytanie, p.szczegoly?.replace(/\u00a0/g, ' ')]).sort();
    expect(wBiurze((await biuro('2026-11')).czekaja)).toEqual([...opisy].sort());
    for (const karta of await listOpen(T)) expect(await approveProposal(karta.id, karta.approvalVersion!, { value: NIE_WIEM.id })).toEqual({ ok: true });
    expect(wyniki).toHaveLength(3);
    expect(wBiurze((await biuro('2026-11')).odpowiedzi)).toEqual([...opisy].sort());
  });

  it('koszt poprawiony po zgodzie: biuro widzi kwotę i sprzedawcę, na których klient się zgodził, a nie nowe (Z-136)', async () => {
    Object.assign(db.tables.expenses.find((k) => k.id === KOSZT_LISTOPADA)!, { gross_amount: 999, seller_name: 'Inna Firma', issue_date: '2026-11-20' });
    const facts = { grossTotal: 284.6 };
    db.tables.flo_proposals.push(
      przegladKosztu(20, KOSZT_LISTOPADA, { status: 'done', approved_by: 'klient', executed_at: '2026-12-04T10:00:00Z', title: renderCopy('expense.review', { sprzedawca: 'Stacja, Testowa', kwota: formatMoneyPlain(284.6, 'PLN'), kategoria: 'Paliwo' }).title, payload: { expenseId: KOSZT_LISTOPADA, facts } }),
      przegladKosztu(21, KOSZT_LISTOPADA, { payload: { expenseId: KOSZT_LISTOPADA, facts } }),
    );
    const { odpowiedzi, czekaja } = await biuro('2026-11');
    expect(odpowiedzi).toMatchObject([{ odpowiedz: 'Zgadza się', szczegoly: '284,60 zł, Stacja, Testowa' }]);
    // Otwarte pytanie pokazuje w aplikacji obecną kwotę kosztu.
    expect(czekaja).toMatchObject([{ szczegoly: '999,00 zł, Inna Firma, 20.11.2026' }]);
  });

  it.each([
    ['karta w euro, a koszt potem przeliczono i poprawiono', formatMoneyPlain(120, 'EUR'), 'Ile ten wydatek kosztował w złotych?', '120,00 EUR, Stacja Testowa'],
    ['karta w złotych, a koszt ma teraz euro', formatMoneyPlain(1_234.5, 'PLN'), CZY_SIE_ZGADZA, '1 234,50 zł, Stacja Testowa'],
    ['tytuł w innej postaci', null, CZY_SIE_ZGADZA, 'nie wiemy, jakie dane kosztu widział wtedy klient'],
  ])('%s: biuro czyta to, co było na karcie, a nic z obecnego kosztu (Z-136)', async (_opis, kwota, pytanie, szczegoly) => {
    const obecny = kwota === null || kwota.includes('EUR') ? {} : { ocr_extracted_data: { currency: 'EUR' } };
    Object.assign(db.tables.expenses.find((k) => k.id === KOSZT_LISTOPADA)!, { gross_amount: 999, seller_name: 'Inna Firma', issue_date: '2026-11-20', ...obecny });
    const title = kwota === null ? 'Koszt do sprawdzenia' : renderCopyVariant('expense.review', 'ask', { sprzedawca: 'Stacja Testowa', kwota, powod: 'Powód.' }).title;
    const zamkniecia = [
      { status: 'done', approved_by: 'klient', executed_at: '2026-12-04T10:00:00Z' },
      { status: 'dismissed', dismissed_reason: 'not_now', dismissed_by: 'klient', dismissed_at: '2026-12-03T10:00:00Z' },
    ];
    db.tables.flo_proposals.push(...zamkniecia.map((z, i) => przegladKosztu(20 + i, KOSZT_LISTOPADA, { ...z, title })));
    const { odpowiedzi } = await biuro('2026-11');
    expect(odpowiedzi.map((o) => [o.pytanie, o.szczegoly?.replace(/\u00a0/g, ' '), o.odpowiedz])).toEqual([[pytanie, szczegoly, 'Zgadza się'], [pytanie, szczegoly, 'Nie teraz']]);
  });

  it('karta bez czytelnego ładunku nie znika biuru: zostaje jej tytuł', async () => {
    db.tables.flo_proposals.push(karta(20, 'expense.rule', { payload: { month: '2026-11' } }));
    expect((await biuro('2026-11')).czekaja).toMatchObject([{ pytanie: 'Pytanie 20', szczegoly: null }]);
  });

  it('bez zapisanej zgody odpowiedź jest na liście, ale bez zgadywania jej treści', async () => {
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    await approveProposal(pytanie.id, pytanie.approvalVersion!, { value: 'pojazd_2' });
    db.tables.flo_approvals.length = 0;
    expect((await biuro('2026-11')).odpowiedzi).toMatchObject([{ odpowiedz: null, kto: 'Osoba Testowa' }]);
  });

  it('„Nie wiem, zapytaj biuro” jest na górze, a reszta od najnowszej', async () => {
    db.tables.expenses.push(koszt(id(12), '2026-11-13'), koszt(id(13), '2026-11-14'));
    const odpowiedzi = [[KOSZT_LISTOPADA, NIE_WIEM.id], [id(12), 'pojazd_1'], [id(13), 'pojazd_2']] as const;
    for (const [i, [expenseId, value]] of odpowiedzi.entries()) {
      czas(`2026-12-0${i + 1}T10:00:00Z`);
      const pytanie = await zapytajOAuto(expenseId);
      await approveProposal(pytanie.id, pytanie.approvalVersion!, { value });
    }
    expect((await biuro('2026-11')).odpowiedzi.map((o) => [o.odpowiedz, o.nieWiem])).toEqual([
      [NIE_WIEM.label, true], [POJAZDY[1], false], [POJAZDY[0], false],
    ]);
  });

  it('odłożone pytanie ma słowa przycisku i osobę, która go kliknęła', async () => {
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    czas('2026-12-10T13:00:00Z');
    await dismissProposal(pytanie.id, 'not_now');
    expect(await biuro('2026-11')).toMatchObject({
      czekaja: [], odpowiedzi: [{ odpowiedz: 'Nie teraz', nieWiem: false, kto: 'Osoba Testowa', kiedy: '2026-12-10T13:00:00.000Z' }],
    });
  });

  it('karty bez listy odpowiedzi: słowa z przycisku na karcie', async () => {
    const regula = { primaryLabel: 'Tak, zawsze tak księguj', secondary: [{ label: 'Pytaj za każdym razem', intent: 'dismiss' }], month: '2026-11' };
    const zamknieta = { status: 'done', approved_by: 'klient', executed_at: '2026-12-02T10:00:00Z' };
    const odrzucona = { status: 'dismissed', dismissed_by: 'klient', dismissed_at: '2026-12-01T10:00:00Z' };
    db.tables.flo_proposals.push(
      przegladKosztu(20, KOSZT_LISTOPADA, { ...zamknieta, executed_at: '2026-12-04T10:00:00Z' }),
      karta(21, 'expense.rule', { ...zamknieta, executed_at: '2026-12-03T10:00:00Z', payload: regula }),
      karta(22, 'expense.rule', { ...odrzucona, dismissed_at: '2026-12-02T10:00:00Z', dismissed_reason: 'not_now', payload: regula }),
      przegladKosztu(23, KOSZT_LISTOPADA, { ...odrzucona, dismissed_reason: 'never' }),
      karta(24, 'expense.missing', { ...odrzucona, dismissed_at: '2026-11-30T10:00:00Z', dismissed_reason: 'never_subject', payload: { month: '2026-11' } }),
      karta(25, 'expense.rule', { ...odrzucona, dismissed_at: '2026-11-29T10:00:00Z', dismissed_reason: 'silence_subject', payload: regula }),
    );
    expect((await biuro('2026-11')).odpowiedzi.map((o) => o.odpowiedz)).toEqual([
      'Zgadza się', 'Tak, zawsze tak księguj', 'Pytaj za każdym razem', 'Nigdy więcej takich', 'Nie mam tych dokumentów', 'Pytaj za każdym razem',
    ]);
  });

  it('karta wygasła, cofnięta i odrzucona bez zapisanej osoby i czasu to nie odpowiedź', async () => {
    db.tables.flo_proposals.push(
      przegladKosztu(20, KOSZT_LISTOPADA, { status: 'expired', dismissed_reason: 'auto_expired' }),
      // Cofnięcie zostawia czas wykonania, ale klient tę odpowiedź wycofał (lib/flo/undo.ts).
      przegladKosztu(21, KOSZT_LISTOPADA, { status: 'dismissed', dismissed_reason: 'undone', approved_by: 'klient', executed_at: '2026-12-02T10:00:00Z' }),
      przegladKosztu(22, KOSZT_LISTOPADA, { status: 'dismissed', dismissed_reason: 'not_now' }),
    );
    expect(await biuro('2026-11')).toEqual({ czekaja: [], odpowiedzi: [] });
  });

  it('koszt połączony z fakturą z KSeF po odpowiedzi nie zabiera jej z listy, ale zamyka otwarte pytanie', async () => {
    db.tables.flo_proposals.push(
      przegladKosztu(20, KOSZT_LISTOPADA, { status: 'done', approved_by: 'klient', executed_at: '2026-12-02T10:00:00Z' }),
      przegladKosztu(21, KOSZT_LISTOPADA),
    );
    db.tables.expense_ksef_copies.push({ id: id(60), tenant_id: T, copy_expense_id: KOSZT_LISTOPADA, ksef_expense_id: id(61), status: 'linked' });
    const dane = await biuro('2026-11');
    expect(skrot(dane.odpowiedzi)).toEqual([[id(20), '2026-11']]);
    expect(dane.czekaja).toEqual([]);
  });

  it('osoba, której biuro nie widzi, i usunięte konto', async () => {
    db.tables.flo_proposals.push(
      przegladKosztu(20, KOSZT_LISTOPADA, { status: 'done', approved_by: 'odeszla', executed_at: '2026-12-02T10:00:00Z' }),
      przegladKosztu(21, KOSZT_LISTOPADA, { status: 'done', approved_by: null, executed_at: '2026-12-01T10:00:00Z' }),
    );
    expect((await biuro('2026-11')).odpowiedzi.map((o) => o.kto)).toEqual(['Osoba spoza firmy', 'Konto usunięte']);
  });
});

describe('miesiąc pytania', () => {
  it('na ekranie listopada czekają pytania z października i listopada, od najstarszego; zamknięte i po terminie nie czekają', async () => {
    db.tables.flo_proposals.push(
      przegladKosztu(21, KOSZT_LISTOPADA, { created_at: '2026-11-15T10:00:00Z' }),
      przegladKosztu(20, KOSZT_PAZDZIERNIKA, { created_at: '2026-10-20T10:00:00Z' }),
      przegladKosztu(22, KOSZT_LISTOPADA, { status: 'done', approved_by: 'klient', executed_at: '2026-12-02T10:00:00Z' }),
      przegladKosztu(23, KOSZT_LISTOPADA, { expires_at: '2026-12-10T12:00:00Z' }),
    );
    const { czekaja } = await biuro('2026-11');
    expect(skrot(czekaja)).toEqual([[id(20), '2026-10'], [id(21), '2026-11']]);
    expect(czekaja.map((p) => p.od)).toEqual(['2026-10-20T10:00:00Z', '2026-11-15T10:00:00Z']);
    // Wszystkie otwarte pytania klienta, więc na ekranie października są te same.
    expect(skrot((await biuro('2026-10')).czekaja)).toEqual(skrot(czekaja));
  });

  it('odpowiedzi od pierwszego dnia miesiąca na ekranie, każda z miesiącem swojego pytania', async () => {
    const odpowiedz = (n: number, expenseId: string, executed_at: string) =>
      przegladKosztu(n, expenseId, { status: 'done', approved_by: 'klient', executed_at });
    db.tables.flo_proposals.push(
      odpowiedz(20, KOSZT_PAZDZIERNIKA, '2026-12-03T10:00:00Z'),
      odpowiedz(21, KOSZT_PAZDZIERNIKA, '2026-10-20T10:00:00Z'),
      odpowiedz(22, KOSZT_LISTOPADA, '2026-12-02T10:00:00Z'),
    );
    expect(skrot((await biuro('2026-11')).odpowiedzi)).toEqual([[id(20), '2026-10'], [id(22), '2026-11']]);
    // Z-124, punkt 4 opisu: „Strona ma pokazywać każdą odpowiedź daną od początku miesiąca z ekranu”. Dotąd odpowiedzi na pytanie z listopada tu nie było.
    expect(skrot((await biuro('2026-10')).odpowiedzi)).toEqual([[id(20), '2026-10'], [id(22), '2026-11'], [id(21), '2026-10']]);
  });

  it('pytanie o stały opis zadane w grudniu, gdy biuro pracuje nad listopadem: odpowiedź jest na stronie obu miesięcy', async () => {
    const regula = (n: number, dnia: string, odpowiedziano: string) =>
      karta(n, 'expense.rule', { created_at: dnia, status: 'done', approved_by: 'klient', executed_at: odpowiedziano, payload: { primaryLabel: 'Tak, zawsze tak księguj' } });
    db.tables.flo_proposals.push(regula(20, '2026-12-10T10:00:00Z', '2026-12-11T10:00:00Z'), regula(21, '2026-10-10T10:00:00Z', '2026-10-11T10:00:00Z'));
    czas('2026-12-12T12:00:00Z');
    for (const miesiac of ['2026-11', '2026-12']) {
      expect((await biuro(miesiac)).odpowiedzi).toMatchObject([{ id: id(20), miesiac: '2026-12', odpowiedz: 'Tak, zawsze tak księguj' }]);
    }
  });

  it('zgoda, której wykonanie się nie udało, czeka na klienta do terminu (Z-124)', async () => {
    const chwila = '2026-12-05T10:00:00Z';
    const przerwana = (n: number, expenseId: string, value: string, o: Row = {}) => {
      db.tables.flo_proposals.push(przegladKosztu(n, expenseId, { status: 'approved', approved_at: chwila, ...o }));
      db.tables.flo_approvals.push({
        id: id(n + 50), proposal_id: id(n), tenant_id: T, user_id: 'klient', created_at: chwila, consumed_at: chwila, expires_at: chwila, snapshot: { input: { value } },
      });
    };
    przerwana(20, KOSZT_LISTOPADA, 'zgadza_sie');
    przerwana(21, KOSZT_PAZDZIERNIKA, 'zgadza_sie', { expires_at: '2026-12-10T12:00:00Z' });
    // Tej zgody klient nie ma jak domknąć, więc nikt na niego nie czeka.
    przerwana(22, KOSZT_PAZDZIERNIKA, 'col_10');
    expect(await biuro('2026-11')).toMatchObject({ czekaja: [{ id: id(20), miesiac: '2026-11' }], odpowiedzi: [] });
  });

  it.each([
    ['2026-10-31T23:00:00.000Z', 1],
    ['2026-10-31T22:59:59.999Z', 0],
  ])('pierwszy dzień miesiąca zaczyna się o północy w Polsce: %s', async (chwila, ile) => {
    for (const [n, pola] of [
      [20, { status: 'done', approved_by: 'klient', executed_at: chwila }],
      [21, { status: 'dismissed', dismissed_reason: 'not_now', dismissed_by: 'klient', dismissed_at: chwila }],
    ] as const) {
      db.tables.flo_proposals.length = 0;
      db.tables.flo_proposals.push(przegladKosztu(n, KOSZT_PAZDZIERNIKA, pola));
      expect((await biuro('2026-11')).odpowiedzi).toHaveLength(ile);
    }
  });
});

it('karty innych rodzajów i koszt ze skrzynki KSeF nie trafiają na listę: ani otwarte, ani zamknięte', async () => {
  db.tables.expenses.push(koszt(id(14), '2026-11-14', { source: 'ksef_inbox', ksef_invoice_id: id(15) }));
  const stany: Row[] = [
    {},
    { status: 'done', approved_by: 'klient', executed_at: '2026-12-02T10:00:00Z' },
    { status: 'dismissed', dismissed_reason: 'not_now', dismissed_by: 'klient', dismissed_at: '2026-12-02T10:00:00Z' },
  ];
  stany.forEach((stan, i) => {
    db.tables.flo_proposals.push(
      karta(20 + i, 'payment.chase', { payload: { month: '2026-11' }, ...stan }),
      karta(30 + i, 'invoice.draft', { payload: { month: '2026-11' }, ...stan }),
      przegladKosztu(40 + i, id(14), stan),
      // Zbiorcza karta skrzynki KSeF ma ten sam rodzaj, ale nie pyta o koszt.
      karta(50 + i, 'expense.review', stan),
    );
  });
  expect(await biuro('2026-11')).toEqual({ czekaja: [], odpowiedzi: [] });
});

describe('dostęp i awarie', () => {
  it('firma spoza listy klientów biura i zły identyfikator: brak dostępu', async () => {
    klienci = [];
    expect(await czytajOdpowiedziKlienta(T, '2026-11')).toEqual({ ok: false, powod: 'brak_dostepu' });
    expect(await czytajOdpowiedziKlienta('nie-uuid', '2026-11')).toEqual({ ok: false, powod: 'brak_dostepu' });
  });

  it.each(['flo_proposals', 'flo_approvals', 'users', 'expenses', 'biuro_pracownicy'])('błąd odczytu %s to błąd, a nie pusta albo niepełna lista', async (tabela) => {
    const pytanie = await zapytajOAuto(KOSZT_LISTOPADA);
    await approveProposal(pytanie.id, pytanie.approvalVersion!, { value: 'pojazd_2' });
    padaTabela = tabela;
    expect(await czytajOdpowiedziKlienta(T, '2026-11')).toEqual({ ok: false, powod: 'odczyt' });
  });
});
