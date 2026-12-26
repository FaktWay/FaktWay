import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-151: pytanie o brakujący dokument czeka na pracę biura i znika z dokumentem. Prawdziwy poranny
 * przebieg, odczyt kosztów i firm z biurem oraz akcja „Dokumenty kompletne”; atrapą jest baza i sesja.
 * Na prawdziwej bazie: `tests/rls-koszt-opisany-pytanie.test.ts`.
 */
const m = vi.hoisted(() => ({ client: null as unknown, sentry: vi.fn(), rpc: vi.fn(), zatrzymany: false }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => ({ ...(await oryginal<object>()), getGlobalFlag: async (nazwa: string) => nazwa === 'killFloAgent' && m.zatrzymany }));
vi.mock('@/lib/biuro/dostep', () => ({ maDostepDoBiura: async () => true }));
vi.mock('@/lib/supabase/auth-context', async (oryginal) => ({
  ...(await oryginal<object>()),
  requireVerifiedUser: async () => ({ supabase: { rpc: m.rpc }, user: { id: 'biuro' } }),
}));

import { oznaczDokumentyAction } from '@/app/(dashboard)/biuro/klienci/_components/oznacz-dokumenty';
import { miesiacPytania } from '@/lib/biuro/tresc-pytania';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloProposalRow } from '@/lib/flo/db-types';
import { closeCompleteMonth, closeFoundDocs } from '@/lib/flo/functions/expense-missing-close';
import { productionExpenseMissingSources, runMissingDocsSweep } from '@/lib/flo/functions/expense-missing-producer';
import { otwartePytania } from '@/lib/flo/functions/pytanie-klienta';
import { expireStale } from '@/lib/flo/proposals';

import { createFakeDb } from './flo-fake-db';

const FIRMA = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000151';
const RANO = 'T05:30:00.000Z';

let db: ReturnType<typeof createFakeDb>;
let numer = 0;

/** Koszt z datą wystawienia; `sprzedawca` tak, jak stoi na dokumencie. */
function koszt(sprzedawca: string, data: string, kwota = 49) {
  db.tables.expenses.push({ id: `koszt-${++numer}`, tenant_id: FIRMA, seller_name: sprzedawca, gross_amount: kwota, issue_date: data, ocr_extracted_data: null });
}
const coMiesiac = (sprzedawca: string, ...miesiace: string[]) => miesiace.forEach((mm) => koszt(sprzedawca, `${mm}-05`));

/** Jak `runFloTick`: najpierw terminy kart, potem reguła. */
async function rano(dzien: string) {
  const teraz = new Date(`${dzien}${RANO}`);
  await expireStale(teraz, db.client);
  return runMissingDocsSweep([FIRMA], teraz, db.client, productionExpenseMissingSources());
}

const karty = (miesiac: string) => db.tables.flo_proposals.filter((k) => k.topic_key === `expense.missing:${miesiac}`) as unknown as FloProposalRow[];
const karta = (miesiac: string) => karty(miesiac).at(-1)!;
const sprzedawcy = (miesiac: string) => (karta(miesiac).payload.missing as { sellerName: string }[]).map((s) => s.sellerName);
/** Miesiące pytań, które w tej chwili widzi klient w aplikacji i biuro w „Miesiącu klienta”: obie listy liczy `czyPytanieDoKlienta`. */
const czekaja = async (kiedy: string) => (await otwartePytania(FIRMA, new Date(kiedy))).map((k) => miesiacPytania(k, null)).sort();

function komplet(miesiac: string, chwila: string | null = '2026-12-02T09:00:00Z') {
  db.tables.biuro_miesiace.push({ id: `bm-${++numer}`, tenant_id: FIRMA, miesiac: `${miesiac}-01`, dokumenty_komplet_o: chwila });
}

beforeEach(() => {
  numer = 0;
  m.zatrzymany = false;
  db = createFakeDb({
    flo_kind_flags: [{ tenant_id: FIRMA, kind: 'expense.missing', enabled: true, reason: 'test' }],
    biuro_klienci: [{ id: 'bk-1', tenant_id: FIRMA }],
  });
  m.client = db.client;
  m.sentry.mockReset();
  m.rpc.mockReset().mockResolvedValue({ data: null, error: null });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('jak długo czeka pytanie', () => {
  beforeEach(() => coMiesiac('Hosting', '2026-08', '2026-09', '2026-10'));

  it('firma z biurem: pytanie z 10 listopada czeka do 20 grudnia włącznie, a grudniowe powstaje obok', async () => {
    expect(await rano('2026-11-10')).toEqual({ asked: 1, closed: 0, failed: 0 });
    for (const dzien of ['2026-11-20', '2026-12-01', '2026-12-05', '2026-12-09']) {
      await rano(dzien);
      expect(await czekaja(`${dzien}T12:00:00Z`)).toEqual(['2026-11']);
    }
    expect(await rano('2026-12-10')).toMatchObject({ asked: 1 });
    expect(await czekaja('2026-12-10T12:00:00Z')).toEqual(['2026-11', '2026-12']);
    // 20 grudnia 23:59 i 21 grudnia 0:00 w Polsce.
    expect(await czekaja('2026-12-20T22:59:59Z')).toEqual(['2026-11', '2026-12']);
    expect(await czekaja('2026-12-20T23:00:00Z')).toEqual(['2026-12']);
    await rano('2026-12-21');
    expect(karta('2026-11')).toMatchObject({ status: 'expired', dismissed_reason: 'auto_expired' });
  });

  it('firma bez biura: pytanie kończy się 1 grudnia, jak dotąd', async () => {
    db.tables.biuro_klienci.length = 0;
    await rano('2026-11-10');
    expect(await czekaja('2026-12-01T05:29:00Z')).toEqual(['2026-11']);
    expect(await czekaja('2026-12-01T05:30:00Z')).toEqual([]);
  });

  it('firma, którą biuro przejęło po zadaniu pytania, dostaje termin biura przy następnym przebiegu', async () => {
    const [biuro] = db.tables.biuro_klienci.splice(0);
    await rano('2026-11-10');
    db.tables.biuro_klienci.push(biuro!);
    await rano('2026-11-20');
    expect(karta('2026-11').expires_at).toBe('2026-12-20T23:00:00.000Z');
  });
});

describe('pytanie znika tylko z dokumentem', () => {
  beforeEach(async () => {
    coMiesiac('Hosting', '2026-08', '2026-09', '2026-10');
    await rano('2026-11-28');
    expect(await czekaja('2026-12-02T12:00:00Z')).toEqual(['2026-11']);
  });

  it.each<[string, string, string, number?]>([
    ['z grudnia', 'Hosting', '2026-12-02'],
    ['z października', 'Hosting', '2026-10-31'],
    ['od innego sprzedawcy', 'Prąd', '2026-11-25'],
    ['od sprzedawcy o podobnej nazwie', 'Hosting Plus', '2026-11-25'],
    // Skrzynka KSeF robi z korekty koszt z ujemną kwotą. Faktury za listopad dalej nie ma.
    ['będący korektą zmniejszającą', 'Hosting', '2026-11-12', -10],
  ])('koszt %s go nie zamyka', async (_opis, sprzedawca, data, kwota = 49) => {
    koszt(sprzedawca, data, kwota);
    expect(await closeFoundDocs(FIRMA)).toBe(0);
    for (const dzien of ['2026-12-03', '2026-12-09', '2026-12-15']) await rano(dzien);
    expect(await czekaja('2026-12-19T12:00:00Z')).toContain('2026-11');
    expect(sprzedawcy('2026-11')).toEqual(['Hosting']);
    expect(m.sentry).not.toHaveBeenCalled();
  });

  it('koszt innej firmy go nie zamyka', async () => {
    koszt('Hosting', '2026-11-25');
    db.tables.expenses.at(-1)!.tenant_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000999';
    expect(await closeFoundDocs(FIRMA)).toBe(0);
    expect(karta('2026-11').status).toBe('open');
  });

  it('poprawiona kwota starszego kosztu psuje rytm, ale dokumentu dalej nie ma, więc pytanie zostaje', async () => {
    db.tables.expenses[0]!.gross_amount = 900;
    expect(await rano('2026-11-29')).toEqual({ asked: 0, closed: 0, failed: 0 });
    expect(karta('2026-11').status).toBe('open');
    expect(sprzedawcy('2026-11')).toEqual(['Hosting']);
  });

  it('korekta zmniejszająca z listopada nie zamyka pytania także w listopadzie', async () => {
    koszt('Hosting', '2026-11-12', -10);
    expect(await rano('2026-11-29')).toEqual({ asked: 0, closed: 0, failed: 0 });
    expect(sprzedawcy('2026-11')).toEqual(['Hosting']);
  });

  it('sprzedawca pod nową nazwą we wszystkich kosztach nie stoi na karcie dwa razy', async () => {
    db.tables.expenses.forEach((k) => { k.seller_name = 'Hosting sp. z o.o.'; });
    await rano('2026-11-29');
    expect(sprzedawcy('2026-11')).toEqual(['Hosting sp. z o.o.']);
  });

  it('nieczytelna lista sprzedawców niczego nie dowodzi: pytanie zostaje', async () => {
    karta('2026-11').payload = { month: '2026-11' };
    koszt('Hosting', '2026-11-25');
    expect(await closeFoundDocs(FIRMA)).toBe(0);
    expect(karta('2026-11').status).toBe('open');
  });

  it.each(['2026-12-03', '2026-12-09'])('koszt z importu zamyka je w porannym przebiegu %s, a nowego pytania jeszcze nie ma', async (dzien) => {
    koszt(' HOSTING ', '2026-11-25');
    expect(await rano(dzien)).toEqual({ asked: 0, closed: 1, failed: 0 });
    expect(karta('2026-11')).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
    expect(karty('2026-12')).toHaveLength(0);
    expect(await rano('2026-12-10')).toMatchObject({ asked: 1 });
    expect(await czekaja('2026-12-10T12:00:00Z')).toEqual(['2026-12']);
  });

  it('przed 10. dniem firma bez otwartego pytania nie kosztuje odczytu kosztów ani listy biur', async () => {
    db.tables.flo_proposals.length = 0;
    const odczyty: string[] = [];
    const zdrowa = db.client as unknown as { from: (t: string) => unknown };
    m.client = { from: (t: string) => (odczyty.push(t), zdrowa.from(t)) };
    expect(await rano('2026-12-03')).toEqual({ asked: 0, closed: 0, failed: 0 });
    expect(odczyty).toEqual([]);
  });
});

describe('karta o dwóch sprzedawcach', () => {
  beforeEach(async () => {
    for (const s of ['Hosting', 'Prąd']) coMiesiac(s, '2026-08', '2026-09', '2026-10');
    await rano('2026-11-10');
    expect(sprzedawcy('2026-11').sort()).toEqual(['Hosting', 'Prąd']);
  });

  it('traci tego, którego dokument jest, i zostaje przy drugim z tym samym terminem i zwykłą kwotą', async () => {
    const przed = structuredClone(karta('2026-11'));
    koszt('Hosting', '2026-11-25');
    expect(await closeFoundDocs(FIRMA)).toBe(0);
    const po = karta('2026-11');
    expect(po).toMatchObject({ id: przed.id, status: 'open', expires_at: przed.expires_at, title: 'Brakuje dokumentu: Prąd' });
    expect(po.payload.missing).toEqual([{ sellerName: 'Prąd', zwykle: { kwotaGr: 4900, waluta: 'PLN' } }]);
    // Odpowiedź z tą wersją dostaje 409 (`answerQuestionFromMobile` porównuje wersje).
    expect(proposalApprovalVersion(po)).not.toBe(proposalApprovalVersion(przed));

    koszt('Prąd', '2026-11-26');
    expect(await closeFoundDocs(FIRMA)).toBe(1);
    expect(karta('2026-11').status).toBe('expired');
  });

  it('zmiana karty między naszym odczytem a zapisem: przegrany czyta ją od nowa i nie przywraca sprzedawcy', async () => {
    let raz = true;
    db = createFakeDb({ ...db.tables }, () => {
      if (!raz) return;
      raz = false;
      // Równoległy zapis kosztu od „Prąd” zdjął go właśnie z karty.
      koszt('Prąd', '2026-11-26');
      const k = karta('2026-11');
      const [hosting] = (k.payload.missing as { sellerName: string }[]).filter((s) => s.sellerName === 'Hosting');
      Object.assign(k, { fingerprint: 'inny', payload: { ...k.payload, missing: [hosting] } });
    });
    m.client = db.client;
    koszt('Hosting', '2026-11-25');
    expect(await closeFoundDocs(FIRMA)).toBe(1);
    expect(karta('2026-11')).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
  });

  it('dwa koszty zapisane naraz: żaden sprzedawca nie wraca na kartę', async () => {
    koszt('Hosting', '2026-11-25');
    const pierwszy = closeFoundDocs(FIRMA);
    koszt('Prąd', '2026-11-26');
    await Promise.all([pierwszy, closeFoundDocs(FIRMA)]);
    expect(karta('2026-11')).toMatchObject({ status: 'expired', dismissed_reason: 'stale' });
  });
});

describe('dokument okazał się z innego miesiąca albo go usunięto', () => {
  const NA_CZAS = new Date('2026-12-12T12:00:00Z');
  beforeEach(async () => {
    for (const s of ['Hosting', 'Prąd']) coMiesiac(s, '2026-08', '2026-09', '2026-10');
    await rano('2026-11-28');
    // Zdjęcie grudniowej faktury odczytane z datą listopadową.
    koszt('Hosting', '2026-11-12');
    await rano('2026-11-29');
    expect(sprzedawcy('2026-11')).toEqual(['Prąd']);
  });
  const popraw = () => { db.tables.expenses.at(-1)!.issue_date = '2026-12-11'; };

  it('sprzedawca wraca na otwartą kartę także po następnym przebiegu, który ją odświeżył', async () => {
    await rano('2026-11-30');
    popraw();
    await rano('2026-12-12');
    expect(sprzedawcy('2026-11').sort()).toEqual(['Hosting', 'Prąd']);
  });

  it('karta zamknięta przez dokumenty otwiera się z dawnym terminem i tylko o tego sprzedawcę', async () => {
    const termin = karta('2026-11').expires_at;
    koszt('Prąd', '2026-11-20');
    const pomylka = db.tables.expenses.splice(-2, 1)[0]!;
    db.tables.expenses.push(pomylka);
    expect(await rano('2026-12-03')).toEqual({ asked: 0, closed: 1, failed: 0 });
    expect(await rano('2026-12-04')).toEqual({ asked: 0, closed: 0, failed: 0 });
    popraw();
    expect(await closeFoundDocs(FIRMA, db.client, NA_CZAS)).toBe(0);
    expect(karty('2026-11')).toHaveLength(1);
    expect(karta('2026-11')).toMatchObject({ status: 'open', dismissed_reason: null, expires_at: termin });
    expect(sprzedawcy('2026-11')).toEqual(['Hosting']);
  });

  it.each<[string, () => unknown, Date?]>([
    ['po „Dokumenty kompletne”, także cofniętych', () => closeCompleteMonth(FIRMA, '2026-11')],
    ['po terminie', () => undefined, new Date('2026-12-21T12:00:00Z')],
    ['gdy klient odpowiedział już na inną kartę o tym miesiącu', () => db.tables.flo_proposals.push({ ...karta('2026-11'), id: 'odp', status: 'dismissed', dismissed_reason: 'never_subject' } as never)],
  ])('karta zamknięta przez dokument nie wraca %s', async (_opis, zdarzenie, teraz = NA_CZAS) => {
    koszt('Prąd', '2026-11-20');
    await rano('2026-12-03');
    await zdarzenie();
    db.tables.expenses.length = 6;
    await closeFoundDocs(FIRMA, db.client, teraz);
    expect(karty('2026-11').filter((k) => k.status === 'open')).toHaveLength(0);
  });
});

describe('powrót pytania ma te same zasady co nowe pytanie', () => {
  const usun = (id: string) => { db.tables.expenses.splice(db.tables.expenses.findIndex((k) => k.id === id), 1); };
  const ostatni = () => String(db.tables.expenses.at(-1)!.id);
  beforeEach(() => coMiesiac('Hosting', '2026-08', '2026-09', '2026-10'));
  /** Listopadowe pytanie zamknięte przez koszt z błędną datą; zwraca id tego kosztu. */
  async function zamknieta(): Promise<string> {
    await rano('2026-11-10');
    koszt('Hosting', '2026-11-12');
    await rano('2026-11-12');
    expect(karta('2026-11').status).toBe('expired');
    return ostatni();
  }

  it('druga karta tego samego miesiąca nie zasłania sprzedawcy zdjętego z pierwszej', async () => {
    coMiesiac('Prąd', '2026-08', '2026-09', '2026-10', '2026-11');
    const prad = ostatni();
    const hosting = await zamknieta();
    usun(prad);
    expect(await rano('2026-11-14')).toMatchObject({ asked: 1 });
    expect(sprzedawcy('2026-11')).toEqual(['Prąd']);
    db.tables.expenses.find((k) => k.id === hosting)!.issue_date = '2026-12-01';
    await rano('2026-12-03');
    expect(karty('2026-11')).toHaveLength(2);
    expect(sprzedawcy('2026-11').sort()).toEqual(['Hosting', 'Prąd']);
  });

  it('po „Nie mam” z innego miesiąca pytanie o tego sprzedawcę nie wraca', async () => {
    const id = await zamknieta();
    db.tables.flo_proposals.push({ ...karta('2026-11'), id: 'nie-mam', topic_key: 'expense.missing:2026-10', status: 'dismissed', dismissed_reason: 'never_subject', payload: { missing: [{ sellerName: 'Hosting' }] } } as never);
    // Bez późniejszego zakupu: koszt z października cofnąłby tę odpowiedź.
    db.tables.expenses = db.tables.expenses.filter((k) => k.id !== id && !String(k.issue_date).startsWith('2026-10'));
    db = createFakeDb(db.tables);
    m.client = db.client;
    expect(await rano('2026-12-03')).toEqual({ asked: 0, closed: 0, failed: 0 });
    expect(karta('2026-11').status).toBe('expired');
  });

  it('nazwa zmieniona we wszystkich kosztach: dokument jest pod nową, więc pytanie nie wraca', async () => {
    await zamknieta();
    db.tables.expenses.forEach((k) => { k.seller_name = 'Hosting sp. z o.o.'; });
    await rano('2026-12-03');
    expect(karta('2026-11').status).toBe('expired');
  });

  it.each<[string, () => unknown]>([
    ['zatrzymanym agencie (killFloAgent)', () => { m.zatrzymany = true; }],
    ['wyłączonym rodzaju', () => { db.tables.flo_kind_flags[0]!.enabled = false; }],
    ['wyciszonym rodzaju', () => db.tables.flo_decisions.push({ tenant_id: FIRMA, kind: 'expense.missing', accepted: 0, dismissed: 2, muted_until: '2027-02-01T00:00:00Z' })],
  ])('przy %s nie wraca, a zamykanie dalej działa', async (_opis, ustaw) => {
    const id = await zamknieta();
    ustaw();
    usun(id);
    await rano('2026-12-03');
    expect(karta('2026-11').status).toBe('expired');

    Object.assign(karta('2026-11'), { status: 'open', payload: { missing: [{ sellerName: 'Hosting' }] } });
    koszt('Hosting', '2026-11-20');
    expect(await rano('2026-12-04')).toMatchObject({ closed: 1 });
  });

  it('komplet oznaczony między odczytem a powrotem wygrywa', async () => {
    const id = await zamknieta();
    let raz = true;
    db = createFakeDb({ ...db.tables }, () => {
      if (raz) karta('2026-11').dismissed_reason = 'auto_expired';
      raz = false;
    });
    m.client = db.client;
    usun(id);
    expect(await closeFoundDocs(FIRMA, db.client, new Date('2026-12-03T12:00:00Z'))).toBe(0);
    expect(karta('2026-11')).toMatchObject({ status: 'expired', dismissed_reason: 'auto_expired' });
  });

  it('nowa karta postawiona w tej samej chwili (23505): powrót ustępuje i nie rzuca', async () => {
    const id = await zamknieta();
    usun(id);
    const zdrowa = db.client;
    const kolizja: object = { eq: () => kolizja, select: async () => ({ data: null, error: { code: '23505', message: 'flo_proposals_topic_live' } }) };
    let raz = true;
    const zKolizja = { from: (t: 'flo_proposals') => ({ ...zdrowa.from(t), update: (...a: Parameters<ReturnType<typeof zdrowa.from>['update']>) => {
      if (!raz) return zdrowa.from(t).update(...a);
      raz = false;
      db.tables.flo_proposals.push({ ...karta('2026-11'), id: 'nowa', status: 'open', dismissed_reason: null, payload: { missing: [{ sellerName: 'Hosting' }] } } as never);
      return kolizja;
    } }) } as unknown as typeof zdrowa;
    expect(await closeFoundDocs(FIRMA, zKolizja, new Date('2026-12-03T12:00:00Z'))).toBe(0);
    expect(karty('2026-11').map((k) => k.status)).toEqual(['expired', 'open']);
  });
});

describe('„Dokumenty kompletne”', () => {
  const oznacz = (zaznacz: boolean, miesiac = '2026-11') => oznaczDokumentyAction({ tenantId: FIRMA, miesiac, komplet: zaznacz });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T09:00:00Z'));
    coMiesiac('Hosting', '2026-08', '2026-09', '2026-10');
    await rano('2026-11-10');
    await rano('2026-12-10');
    db.tables.flo_proposals.push({ id: 'inne', tenant_id: FIRMA, kind: 'payment.unknown', topic_key: 'payment.unknown:x', status: 'open', payload: { month: '2026-11' }, expires_at: '2027-01-10T00:00:00Z' });
  });
  afterEach(() => vi.useRealTimers());

  it('zamyka pytanie o ten miesiąc, a o grudniu i inne zostawia', async () => {
    expect(await oznacz(true)).toEqual({ success: true });
    expect(karta('2026-11').status).toBe('expired');
    expect(karta('2026-12').status).toBe('open');
    expect(db.tables.flo_proposals.find((k) => k.id === 'inne')!.status).toBe('open');
  });

  it('cofnięcie niczego nie otwiera, także w następnym porannym przebiegu tego samego miesiąca', async () => {
    await oznacz(true, '2026-12');
    expect(await oznacz(false, '2026-12')).toEqual({ success: true });
    expect(await rano('2026-12-13')).toEqual({ asked: 0, closed: 0, failed: 0 });
    expect(karty('2026-12').map((k) => k.status)).toEqual(['expired']);
  });

  it('powrót karty między dwoma zapisami kompletu nie zostawia otwartego pytania', async () => {
    koszt('Hosting', '2026-11-12');
    await closeFoundDocs(FIRMA);
    db.tables.expenses.pop();
    // Drugi zapis kompletu zastaje bazę po próbie powrotu karty.
    let zapisy = 0;
    const powrot = createFakeDb(db.tables).client;
    db = createFakeDb({ ...db.tables }, () => {
      zapisy += 1;
      const k = karta('2026-11');
      if (zapisy === 2 && k.dismissed_reason === 'stale') Object.assign(k, { status: 'open', dismissed_reason: null });
    });
    await closeCompleteMonth(FIRMA, '2026-11', db.client);
    expect(await closeFoundDocs(FIRMA, powrot)).toBe(0);
    expect(karta('2026-11')).toMatchObject({ status: 'expired', dismissed_reason: 'auto_expired' });
  });

  it('odmowa bazy: pytanie zostaje', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } });
    expect(await oznacz(true)).toMatchObject({ success: false });
    expect(karta('2026-11').status).toBe('open');
  });

  it('błąd zamykania karty: oznaczenie zostaje, biuro widzi sukces, błąd jest w Sentry, a pytanie zamyka następny poranek', async () => {
    m.client = { from: () => { throw new Error('baza nie odpowiada'); } };
    expect(await oznacz(true)).toEqual({ success: true });
    expect(m.sentry).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'baza nie odpowiada' }),
      { tags: { step: 'close-complete-month', tenant_id: FIRMA }, extra: { miesiac: '2026-11' } },
    );
    m.client = db.client;
    komplet('2026-11');
    expect(await rano('2026-12-13')).toEqual({ asked: 0, closed: 1, failed: 0 });
    expect(karta('2026-11').status).toBe('expired');
  });
});

it.each([
  ['oznaczony komplet', '2026-11-08T09:00:00Z', 0],
  ['cofnięty komplet', null, 1],
])('miesiąc bez pytania, %s', async (_opis, chwila, ile) => {
  coMiesiac('Hosting', '2026-08', '2026-09', '2026-10');
  komplet('2026-11', chwila);
  expect(await rano('2026-11-10')).toEqual({ asked: ile, closed: 0, failed: 0 });
});

it('błąd listy firm z biurem: nic nie powstaje ani nie znika, a przebieg zgłasza awarię i nie rzuca', async () => {
  coMiesiac('Hosting', '2026-08', '2026-09', '2026-10');
  m.client = { from: () => { throw new Error('baza nie odpowiada'); } };
  expect(await rano('2026-11-10')).toEqual({ asked: 0, closed: 0, failed: 1 });
  expect(m.sentry).toHaveBeenCalledTimes(1);
  expect(db.tables.flo_proposals).toHaveLength(0);
});
