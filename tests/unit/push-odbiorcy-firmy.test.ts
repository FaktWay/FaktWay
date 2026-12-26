import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import type { TerminNaDzis } from '@/lib/ksiegowosc/przypomnienia';

/**
 * Z-129: kto dostaje push firmy i czy wiadomo, której firmy dotyczy. Z-154: adres otwiera tę firmę, a mail idzie do klienta.
 *
 * Prawdziwe: oba zadania księgowości, zadanie o wpłacie, `lib/push/sender.ts`,
 * wpisy `tax_notifications` i mail. Atrapy: baza (tabele w pamięci
 * z wstrzykiwanym błędem odczytu), `web-push`, `resend`, wyłącznik modułu
 * i odczyt miesiąca.
 */

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  tabele: {} as Record<string, Row[]>,
  bledy: new Set<string>(),
  odczyty: [] as string[],
  wyslane: [] as { endpoint: string; payload: { title: string; body: string; url: string; tag: string } }[],
  /** Maile, które wyszły; `probyMaila`: każde wywołanie z kluczem idempotencji. */
  maile: [] as { to: string | string[]; subject: string; html: string }[],
  probyMaila: [] as string[],
}));

function zapytanie(tabela: string) {
  const filtry: ((w: Row) => boolean)[] = [];
  let zmiana: Row | null = null;
  let limit = Infinity;
  let kolejnosc: string | null = null;
  const wykonaj = (): { data: Row[] | null; error: { code: string; message: string } | null } => {
    if (!zmiana) m.odczyty.push(tabela);
    if (m.bledy.has(tabela)) return { data: null, error: { code: 'XX000', message: `awaria ${tabela}` } };
    const pasujace = (m.tabele[tabela] ?? []).filter((w) => filtry.every((f) => f(w)));
    const k = kolejnosc;
    if (k) pasujace.sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : 1));
    const wiersze = pasujace.slice(0, limit);
    if (zmiana) for (const w of wiersze) Object.assign(w, zmiana);
    return { data: wiersze.map((w) => ({ ...w })), error: null };
  };
  const l = {
    select: () => l,
    order: (k: string) => ((kolejnosc = k), l),
    limit: (n: number) => ((limit = n), l),
    eq: (k: string, v: unknown) => (filtry.push((w) => w[k] === v), l),
    gt: (k: string, v: string) => (filtry.push((w) => String(w[k]) > v), l),
    in: (k: string, v: readonly unknown[]) => (filtry.push((w) => v.includes(w[k])), l),
    update: (z: Row) => ((zmiana = z), l),
    insert: async (w: Row) => {
      const wiersze = (m.tabele[tabela] ??= []);
      // UNIQUE (tenant_id, rozliczenie, etap) z 00169.
      if (wiersze.some((x) => ['tenant_id', 'rozliczenie', 'etap'].every((k) => x[k] === w[k]))) return { error: { code: '23505', message: 'duplicate key' } };
      wiersze.push({ id: `n${wiersze.length}`, ...w });
      return { error: null };
    },
    maybeSingle: async () => {
      const { data, error } = wykonaj();
      return { data: data?.[0] ?? null, error };
    },
    then: <A, B>(ok: (v: ReturnType<typeof wykonaj>) => A, blad?: (e: unknown) => B) => Promise.resolve(wykonaj()).then(ok, blad),
  };
  return l;
}
const baza = {
  from: zapytanie,
  rpc: async () => ({ data: 1, error: null }),
  auth: { admin: { getUserById: async (id: string) => ({ data: { user: { email: `${id}@faktway.test` } }, error: null }) } },
} as unknown as SupabaseClient;

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza }));
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: async (s: { endpoint: string }, payload: string) => {
      m.wyslane.push({ endpoint: s.endpoint, payload: JSON.parse(payload) });
      return { statusCode: 201 };
    },
  },
}));
vi.mock('resend', () => ({
  Resend: class {
    // Jak Resend: powtórzony klucz idempotencji nie wysyła drugiego maila.
    emails = {
      send: async (mail: { to: string | string[]; subject: string; html: string }, opcje: { idempotencyKey: string }) => {
        if (!m.probyMaila.includes(opcje.idempotencyKey)) m.maile.push(mail);
        m.probyMaila.push(opcje.idempotencyKey);
        return { data: { id: 'm1' }, error: null };
      },
    };
  },
}));
vi.mock('@/lib/email/preferences', () => ({ canSendTo: async () => ({ ok: true }) }));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({
  czyKsiegowoscWlaczona: async () => ({ wlaczony: true }),
  statusObszaru: () => ({ wlaczony: true }),
}));
const PROFIL = vi.hoisted(() => ({
  id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false,
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => [PROFIL],
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>()),
  czytajTenMiesiac: async () => ({
    ok: true, wynik: { profil: PROFIL }, parametryWersja: 'x', rozliczenia: [],
    pozycje: [{ ok: true, rodzaj: 'ryczalt', kwotaGr: 153_600, termin: null, wejscia: {}, wejsciaHash: 'a'.repeat(64) }],
  }),
}));

const { powiadomOWyliczeniu } = await import('@/lib/jobs/runners/ksiegowosc-miesiac');
const { przypomnijOTerminie } = await import('@/lib/jobs/runners/ksiegowosc-terminy');
const { runCancelRemindersOnPayment } = await import('@/lib/jobs/runners/cancel-reminders-on-payment');
const { sendPushToTenant, sendPushToUser } = await import('@/lib/push/sender');

const FIRMA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRUGA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MIESIAC = '2026-10';
const TERMIN: TerminNaDzis = {
  miesiac: MIESIAC, grupy: ['ryczalt'], dni: 5, etap: 'termin-5:2026-11-20',
  termin: { rodzaj: 'ryczalt', nominalny: '2026-11-20', faktyczny: '2026-11-20', przesuniety: false } as unknown as TerminNaDzis['termin'],
};

let dolaczyl = 0;
/** Każda następna osoba dołącza dzień później, a `id` rośnie odwrotnie, żeby kolejność po `id` nie udawała kolejności dołączenia. */
const czlonek = (organization_id: string, user_id: string, role: string, status = 'active'): Row => {
  const n = ++dolaczyl;
  return { id: `m${String(9999 - n)}`, organization_id, user_id, role, status, joined_at: new Date(Date.UTC(2026, 0, n)).toISOString() };
};
const subskrypcja = (user_id: string): Row => ({
  id: `s-${user_id}`, user_id, endpoint: `https://fcm.googleapis.com/fcm/send/${user_id}`, p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22),
  is_active: true, notify_ksiegowosc: true, notify_inbox_new: true, notify_payment_received: true, notify_cert_expiry: true,
});
/** Osoby, do których wyszedł mail. */
const doKogo = () => m.maile.flatMap((x) => x.to).map((adres) => adres.split('@')[0]);
const odbiorcy = () => m.wyslane.map((w) => w.endpoint.split('/').pop()).sort();
/** Powiadomienia, które zostają na urządzeniu: ten sam `tag` zastępuje poprzednie (app/sw.ts, Notifications API). */
const naUrzadzeniu = (osoba: string) => [
  ...new Map(m.wyslane.filter((w) => w.endpoint.endsWith(`/${osoba}`)).map((w) => [w.payload.tag, w.payload])).values(),
];
/** Znaki niełamliwe z formatu kwoty jako zwykłe spacje, żeby oczekiwany tekst dało się przeczytać. */
const spacje = (t: string) => t.replace(/[\u00a0\u202f]/g, ' ');

const wyslijTermin = (firma: string) => przypomnijOTerminie(baza, firma, TERMIN);
const wyslijWyliczenie = (firma: string) => powiadomOWyliczeniu(baza, firma, MIESIAC);
const wplata = () =>
  runCancelRemindersOnPayment(
    { invoiceId: 'f1', paymentId: 'w1' } as never,
    { step: { run: (_n: string, fn: () => unknown) => fn() } } as unknown as JobContext,
  );
const OBA = [['przypomnienie o terminie', wyslijTermin], ['powiadomienie o wyliczonym miesiącu', wyslijWyliczenie]] as const;

beforeEach(() => {
  vi.stubEnv('VAPID_SUBJECT', 'mailto:pomoc@faktflow.pl');
  vi.stubEnv('NEXT_PUBLIC_VAPID_PUBLIC_KEY', 'fixture-public');
  vi.stubEnv('VAPID_PRIVATE_KEY', 'fixture-private');
  vi.stubEnv('RESEND_API_KEY', 're_fixture');
  m.bledy = new Set();
  m.odczyty = [];
  m.wyslane = [];
  m.maile = [];
  m.probyMaila = [];
  m.tabele = {
    global_feature_flags: [{ flag: 'biuroEnabled', enabled: true }],
    biuro_klienci: [{ biuro_id: 'biuro-A', tenant_id: FIRMA, created_at: '2026-11-10T08:00:00Z' }],
    biuro_pracownicy: [
      { id: 'bp1', biuro_id: 'biuro-A', user_id: 'z-biura' },
      { id: 'bp2', biuro_id: 'biuro-A', user_id: 'z-biura-admin' },
      { id: 'bp3', biuro_id: 'biuro-B', user_id: 'ksiegowy' },
    ],
    tenants: [{ id: FIRMA, name: 'Alfa Usługi' }, { id: DRUGA, name: 'Beta Handel' }],
    memberships: [
      czlonek(FIRMA, 'wlasciciel', 'owner'),
      czlonek(FIRMA, 'administrator', 'admin'),
      czlonek(FIRMA, 'ksiegowy', 'accountant'),
      czlonek(FIRMA, 'czlonek', 'member'),
      czlonek(FIRMA, 'z-biura', 'accountant'),
      czlonek(FIRMA, 'z-biura-admin', 'admin'),
    ],
    push_subscriptions: ['wlasciciel', 'administrator', 'ksiegowy', 'czlonek', 'z-biura', 'z-biura-admin'].map(subskrypcja),
    tax_notifications: [],
    invoices: [{ id: 'f1', tenant_id: FIRMA, internal_number: 'FV/1', paid_amount: 100, gross_total: 100, invoice_kind: 'VAT', payment_data: null, buyer_data: null, currency: 'PLN' }],
    payments: [{ id: 'w1', amount: 100, voided_at: null }],
  };
});
afterEach(() => vi.unstubAllEnvs());

describe('Z-129 (1): odbiorcy powiadomień księgowości', () => {
  it.each(OBA)('%s: właściciel i administrator, bez księgowego, członka i pracowników biura (także z rolą administratora)', async (_n, wyslij) => {
    expect(await wyslij(FIRMA)).toBe('wyslane');
    expect(odbiorcy()).toEqual(['administrator', 'wlasciciel']);
  });

  it('zawieszony administrator nie dostaje nic', async () => {
    m.tabele.memberships = [czlonek(FIRMA, 'wlasciciel', 'owner'), czlonek(FIRMA, 'administrator', 'admin', 'suspended')];
    await wyslijTermin(FIRMA);
    expect(odbiorcy()).toEqual(['wlasciciel']);
  });
});

describe('Z-129 (2) i (3): nazwa firmy i tag', () => {
  const dwieFirmy = () => m.tabele.memberships!.push(czlonek(DRUGA, 'wlasciciel', 'owner'));

  it.each(OBA)('właściciel dwóch firm: %s stoi na urządzeniu osobno dla każdej firmy, z jej nazwą', async (_n, wyslij) => {
    dwieFirmy();
    await wyslij(FIRMA);
    await wyslij(DRUGA);
    const tytuly = naUrzadzeniu('wlasciciel').map((p) => p.title);
    expect(tytuly).toHaveLength(2);
    expect(tytuly[0]).toMatch(/^Alfa Usługi · /);
    expect(tytuly[1]).toMatch(/^Beta Handel · /);
    // Administrator pierwszej firmy ma tylko ją, więc w tym samym przebiegu dostaje tytuł bez nazwy.
    expect(naUrzadzeniu('administrator').map((p) => p.title)).toEqual([tytuly[0]!.replace('Alfa Usługi · ', '')]);
  });

  it('nazwa firmy jest też w temacie maila', async () => {
    dwieFirmy();
    await wyslijTermin(FIRMA);
    await wyslijTermin(DRUGA);
    expect(m.maile.map((x) => x.subject)).toEqual([
      'Alfa Usługi · Termin 20.11.2026: rozliczenie za październik 2026',
      'Beta Handel · Termin 20.11.2026: rozliczenie za październik 2026',
    ]);
  });

  it('nazwa firmy z HTML: w treści maila stoją encje (React Email koduje `{tytul}`), a w temacie i w pushu zwykły tekst w jednej linii', async () => {
    dwieFirmy();
    m.tabele.tenants![0]!.name = '<a href="https://zly.test">Alfa</a> & "Spółka"\r\nBcc: x@zly.test';
    await wyslijTermin(FIRMA);
    const nazwa = '<a href="https://zly.test">Alfa</a> & "Spółka" Bcc: x@zly.test';
    expect(m.maile[0]!.subject).toBe(`${nazwa} · Termin 20.11.2026: rozliczenie za październik 2026`);
    expect(naUrzadzeniu('wlasciciel')[0]!.title).toBe(m.maile[0]!.subject);
    expect(m.maile[0]!.html).toContain('&lt;a href=&quot;https://zly.test&quot;&gt;Alfa&lt;/a&gt; &amp; &quot;Spółka&quot; Bcc: x@zly.test · Termin');
    expect(m.maile[0]!.html).not.toContain('<a href="https://zly.test"');
  });

  it.each(OBA)('powtórka w jednej firmie zastępuje poprzednią: %s', async (_n, wyslij) => {
    dwieFirmy();
    await wyslij(FIRMA);
    // Push wyszedł, ale zapis „sent” się nie udał: kolejka ponawia i wysyła jeszcze raz.
    m.tabele.tax_notifications![0]!.status = 'failed';
    await wyslij(FIRMA);
    expect(m.wyslane.filter((w) => w.endpoint.endsWith('/wlasciciel'))).toHaveLength(2);
    expect(naUrzadzeniu('wlasciciel')).toHaveLength(1);
  });

  it('właściciel jednej firmy: treść pusha i maila co do znaku jak przed zmianą, a nieaktywne członkostwo to nie druga firma', async () => {
    m.tabele.biuro_klienci = [];
    m.tabele.memberships!.push(czlonek(DRUGA, 'wlasciciel', 'owner', 'revoked'));
    await wyslijTermin(FIRMA);
    await wyslijWyliczenie(FIRMA);
    const { tag: _t1, ...termin } = m.wyslane.find((w) => w.payload.tag.includes('termin') && w.endpoint.endsWith('/wlasciciel'))!.payload;
    const { tag: _t2, ...wyliczone } = m.wyslane.find((w) => w.payload.tag.includes('wyliczone') && w.endpoint.endsWith('/wlasciciel'))!.payload;
    expect({ ...termin, body: spacje(termin.body) }).toEqual({
      title: 'Termin 20.11.2026: rozliczenie za październik 2026',
      body: 'Za 5 dni, 20.11.2026, mija termin za październik 2026. Bez oznaczonej zapłaty: ryczałt 1536,00 zł. Według Twoich danych i stawek na 2026 r.',
      url: '/reports/ten-miesiac?month=10&year=2026',
    });
    expect({ ...wyliczone, body: spacje(wyliczone.body) }).toEqual({
      title: 'Rozliczenie za październik 2026 jest wyliczone',
      body: 'Do zapłaty: ryczałt 1536,00 zł. Według Twoich danych i stawek na 2026 r. Szczegóły i zatwierdzenie są w zakładce „Ten miesiąc”.',
      url: '/reports/ten-miesiac?month=10&year=2026',
    });
    expect(m.maile).toHaveLength(1);
    expect(m.maile[0]!.subject).toBe('Termin 20.11.2026: rozliczenie za październik 2026');
    expect(m.maile[0]!.html).toContain('>Termin 20.11.2026: rozliczenie za październik 2026<');
    expect(m.maile[0]!.html).toContain(termin.body);
    expect(m.maile[0]!.html).not.toContain('Alfa Usługi');
  });
});

describe('Z-129 (4): pozostałe pushe firmy klienta', () => {
  const nowaFaktura = () => sendPushToTenant(FIRMA, 'inbox_new', { title: 'Nowa faktura w skrzynce KSeF', body: 'FV/1', tag: `inbox-new-${FIRMA}` });

  it('nowa faktura: nikt z biura tej firmy, a księgowy spoza niego i członek dostają jak dotąd', async () => {
    await nowaFaktura();
    expect(odbiorcy()).toEqual(['administrator', 'czlonek', 'ksiegowy', 'wlasciciel']);
  });

  it('wpłata i certyfikat KSeF: tak samo', async () => {
    await wplata();
    expect(odbiorcy()).toEqual(['administrator', 'czlonek', 'ksiegowy', 'wlasciciel']);
    m.wyslane = [];
    await sendPushToTenant(FIRMA, 'cert_expiry', { title: 'Certyfikat', body: 'b' });
    expect(odbiorcy()).toEqual(['administrator', 'czlonek', 'ksiegowy', 'wlasciciel']);
  });

  it('panel biura wyłączony albo firma bez biura: wszyscy aktywni członkowie jak dotąd', async () => {
    const wszyscy = ['administrator', 'czlonek', 'ksiegowy', 'wlasciciel', 'z-biura', 'z-biura-admin'];
    m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }];
    await nowaFaktura();
    expect(odbiorcy()).toEqual(wszyscy);
    m.wyslane = [];
    m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: true }];
    m.tabele.biuro_klienci = [];
    await nowaFaktura();
    expect(odbiorcy()).toEqual(wszyscy);
  });
});

describe('Z-129: błąd odczytu ponawia zadanie i nikogo nie zawiadamia dwa razy', () => {
  it.each(['global_feature_flags', 'biuro_klienci', 'biuro_pracownicy'])('wpłata, awaria %s: zadanie rzuca przed pierwszą wysyłką, ponowienie wysyła każdemu raz', async (tabela) => {
    m.bledy.add(tabela);
    await expect(wplata()).rejects.toMatchObject({ name: 'PushReadError' });
    expect(m.wyslane).toEqual([]);
    m.bledy.clear();
    await wplata();
    expect(odbiorcy()).toEqual(['administrator', 'czlonek', 'ksiegowy', 'wlasciciel']);
  });

  it.each(['biuro_pracownicy', 'tenants'])('wyliczony miesiąc, awaria %s: wpis „failed”, ponowienie wysyła każdemu raz', async (tabela) => {
    m.tabele.memberships!.push(czlonek(DRUGA, 'wlasciciel', 'owner'));
    m.bledy.add(tabela);
    await expect(wyslijWyliczenie(FIRMA)).rejects.toThrow(`awaria ${tabela}`);
    expect(m.wyslane).toEqual([]);
    expect(m.tabele.tax_notifications).toMatchObject([{ status: 'failed' }]);
    m.bledy.clear();
    expect(await wyslijWyliczenie(FIRMA)).toBe('wyslane');
    expect(odbiorcy()).toEqual(['administrator', 'wlasciciel']);
    expect(await wyslijWyliczenie(FIRMA)).toBe('duplikaty');
    expect(m.wyslane).toHaveLength(2);
  });

  it('przypomnienie o terminie, awaria push_subscriptions po wysłanym mailu: ponowienie wysyła każdemu jeden push i nie wysyła drugiego maila', async () => {
    m.bledy.add('push_subscriptions');
    await expect(wyslijTermin(FIRMA)).rejects.toThrow('awaria push_subscriptions');
    expect([m.wyslane.length, m.maile.length]).toEqual([0, 1]);
    expect(m.tabele.tax_notifications).toMatchObject([{ status: 'failed' }]);
    m.bledy.clear();
    expect(await wyslijTermin(FIRMA)).toBe('wyslane');
    expect(odbiorcy()).toEqual(['administrator', 'wlasciciel']);
    expect(m.maile).toHaveLength(1);
    expect(m.probyMaila).toHaveLength(2);
    expect(await wyslijTermin(FIRMA)).toBe('duplikaty');
    expect([m.wyslane.length, m.probyMaila.length]).toEqual([2, 2]);
  });

  // Z-154: od kiedy mail pomija pracowników biura, bez tej listy nie wiadomo, do kogo ma iść, więc nie wychodzi nic.
  it('przypomnienie o terminie, awaria biuro_pracownicy: ani maila, ani pusha, a ponowienie wysyła oba raz', async () => {
    m.bledy.add('biuro_pracownicy');
    await expect(wyslijTermin(FIRMA)).rejects.toThrow('awaria biuro_pracownicy');
    expect([m.wyslane.length, m.probyMaila.length]).toEqual([0, 0]);
    expect(m.tabele.tax_notifications).toMatchObject([{ status: 'failed' }]);
    m.bledy.clear();
    expect(await wyslijTermin(FIRMA)).toBe('wyslane');
    expect(odbiorcy()).toEqual(['administrator', 'wlasciciel']);
    expect(doKogo()).toEqual(['wlasciciel']);
  });
});

/** Adres, który przełącza na podaną firmę i otwiera cel; zapisany ręcznie, nie przez `adresWFirmie`. */
const wFirmie = (firma: string, cel: string) => `/otworz-firme?firma=${firma}&cel=${encodeURIComponent(cel)}`;
const TEN_MIESIAC = '/reports/ten-miesiac?month=10&year=2026';
const adresy = (osoba: string) => m.wyslane.filter((w) => w.endpoint.endsWith(`/${osoba}`)).map((w) => w.payload.url);

describe('Z-154 (1): adres otwiera firmę, której dotyczy wiadomość', () => {
  beforeEach(() => m.tabele.memberships!.push(czlonek(DRUGA, 'wlasciciel', 'owner')));

  it.each(OBA)('%s: osoba z dwiema firmami dostaje adres z firmą, a osoba z jedną zwykły', async (_n, wyslij) => {
    m.tabele.biuro_klienci = [];
    await wyslij(FIRMA);
    await wyslij(DRUGA);
    expect(adresy('wlasciciel')).toEqual([wFirmie(FIRMA, TEN_MIESIAC), wFirmie(DRUGA, TEN_MIESIAC)]);
    expect(adresy('administrator')).toEqual([TEN_MIESIAC]);
  });

  it('miesiąc prowadzi biuro: push otwiera Pulpit tej firmy, a nie wybranej', async () => {
    await wyslijTermin(FIRMA);
    expect([adresy('wlasciciel'), adresy('administrator')]).toEqual([[wFirmie(FIRMA, '/dashboard')], ['/dashboard']]);
  });

  it('mail o terminie ma w przycisku ten sam adres co push', async () => {
    await wyslijTermin(DRUGA);
    const href = /href="([^"]*otworz-firme[^"]*)"/.exec(m.maile[0]!.html)?.[1]?.replaceAll('&amp;', '&');
    expect(href).toMatch(/^https?:\/\//);
    const url = new URL(href!);
    expect(url.pathname + url.search).toBe(wFirmie(DRUGA, TEN_MIESIAC));
    expect(m.maile[0]!.html).not.toContain('href="/');
  });

  it('wpłata, nowa faktura i certyfikat: adres z firmą, a tytuł i treść bez zmian', async () => {
    await wplata();
    await sendPushToTenant(FIRMA, 'inbox_new', { title: 'Nowa faktura w skrzynce KSeF', body: 'FV/1', url: '/inbox', tag: 't1' });
    await sendPushToTenant(FIRMA, 'cert_expiry', { title: 'Certyfikat KSeF wkrótce wygaśnie', body: 'b', url: '/settings/ksef', tag: 't2' });
    expect(adresy('wlasciciel')).toEqual([wFirmie(FIRMA, '/invoices/f1'), wFirmie(FIRMA, '/inbox'), wFirmie(FIRMA, '/settings/ksef')]);
    expect(adresy('administrator')).toEqual(['/invoices/f1', '/inbox', '/settings/ksef']);
    const bezAdresu = (osoba: string) => naUrzadzeniu(osoba).map(({ url: _url, ...p }) => p);
    expect(bezAdresu('wlasciciel')).toEqual(bezAdresu('administrator'));
  });

  it('push do jednej osoby (wynik wysyłki faktury, koszt ze zdjęcia): adres z firmą tylko przy kilku firmach', async () => {
    const koszt = { title: 'Wydatek rozpoznany', body: 'b', url: '/expenses/k1', tag: 'ocr-1' };
    await sendPushToUser('wlasciciel', 'inbox_new', koszt, DRUGA);
    await sendPushToUser('administrator', 'inbox_new', koszt, FIRMA);
    expect(m.wyslane.map((w) => w.payload)).toEqual([{ ...koszt, url: wFirmie(DRUGA, '/expenses/k1') }, koszt]);
  });

  it('nieaktywne członkostwo to nie druga firma, a nieudany odczyt firm odbiorcy rzuca przed wysyłką', async () => {
    m.tabele.memberships!.at(-1)!.status = 'revoked';
    await sendPushToUser('wlasciciel', 'inbox_new', { title: 't', body: 'b', url: '/expenses' }, FIRMA);
    expect(adresy('wlasciciel')).toEqual(['/expenses']);
    m.wyslane = [];
    m.bledy.add('memberships');
    await expect(sendPushToUser('wlasciciel', 'inbox_new', { title: 't', body: 'b', url: '/expenses' }, FIRMA)).rejects.toMatchObject({ name: 'PushReadError' });
    expect(m.wyslane).toEqual([]);
  });
});

describe('Z-154 (2): mail o terminie dostaje klient, nie pracownik biura', () => {
  /** Kolejność na liście to kolejność dołączenia (`joined_at` z `czlonek`). */
  const osoby = (...lista: Row[]) => (m.tabele.memberships = lista);

  it('firmę założył pracownik biura, a klient jest administratorem: mail idzie do klienta', async () => {
    osoby(czlonek(FIRMA, 'z-biura', 'owner'), czlonek(FIRMA, 'z-biura-admin', 'admin'), czlonek(FIRMA, 'administrator', 'admin'));
    expect(await wyslijTermin(FIRMA)).toBe('wyslane');
    expect(doKogo()).toEqual(['administrator']);
    expect(odbiorcy()).toEqual(['administrator']);
  });

  it('ostatnia próba bez listy osób z biura: mail idzie do właściciela, żeby przypomnienie nie przepadło', async () => {
    m.bledy.add('biuro_pracownicy');
    // Push dalej rzuca (nie wie, kogo pominąć), więc wpis jest „failed”, jak przed zmianą.
    await expect(przypomnijOTerminie(baza, FIRMA, TERMIN, { ostatniaProba: true })).rejects.toThrow('awaria biuro_pracownicy');
    expect(doKogo()).toEqual(['wlasciciel']);
    expect(m.wyslane).toEqual([]);
  });

  // Świadomy wybór: bez tej listy nie wiadomo, kto jest z biura. Pracownik ma dostęp do firmy i sam ją założył, więc nie jest to
  // wyciek, a cisza znaczyłaby, że o terminie nie wie nikt. Prób jest pięć, a awaria idzie do Sentry.
  it('ta sama awaria, gdy firmę założył pracownik biura: mail idzie do niego, jak przed zmianą, a po naprawie odczytu do klienta', async () => {
    osoby(czlonek(FIRMA, 'z-biura', 'owner'), czlonek(FIRMA, 'administrator', 'admin'));
    m.bledy.add('biuro_pracownicy');
    for (let proba = 0; proba < 4; proba++) await expect(wyslijTermin(FIRMA)).rejects.toThrow('awaria biuro_pracownicy');
    expect(m.probyMaila).toEqual([]);
    await expect(przypomnijOTerminie(baza, FIRMA, TERMIN, { ostatniaProba: true })).rejects.toThrow('awaria biuro_pracownicy');
    expect(doKogo()).toEqual(['z-biura']);
  });

  it('po stronie klienta nikt nie ma konta (albo jest tylko członkiem): bez maila, a zadanie kończy się dobrze', async () => {
    osoby(czlonek(FIRMA, 'z-biura', 'owner'), czlonek(FIRMA, 'czlonek', 'member'), czlonek(FIRMA, 'ksiegowy', 'accountant'), czlonek(FIRMA, 'administrator', 'admin', 'suspended'));
    expect(await wyslijTermin(FIRMA)).toBe('wyslane');
    expect(m.probyMaila).toEqual([]);
    expect(m.tabele.tax_notifications).toMatchObject([{ status: 'sent', wynik: { mail: false, push: 0 } }]);
  });

  it('właściciel spoza biura wygrywa z wcześniejszym administratorem i z wcześniejszym właścicielem z biura', async () => {
    osoby(czlonek(FIRMA, 'z-biura', 'owner'), czlonek(FIRMA, 'administrator', 'admin'), czlonek(FIRMA, 'wlasciciel', 'owner'), czlonek(FIRMA, 'drugi-wlasciciel', 'owner'));
    await wyslijTermin(FIRMA);
    expect(doKogo()).toEqual(['wlasciciel']);
  });

  it.each([
    ['firma bez biura', () => (m.tabele.biuro_klienci = [])],
    ['panel biura wyłączony', () => (m.tabele.global_feature_flags = [{ flag: 'biuroEnabled', enabled: false }])],
    ['firmę prowadzi inne biuro', () => (m.tabele.biuro_klienci![0]!.biuro_id = 'biuro-B')],
  ])('%s: mail dostaje najwcześniejszy właściciel, jak dotąd', async (_n, ustaw) => {
    osoby(czlonek(FIRMA, 'z-biura', 'owner'), czlonek(FIRMA, 'administrator', 'admin'), czlonek(FIRMA, 'wlasciciel', 'owner'));
    ustaw();
    await wyslijTermin(FIRMA);
    expect(doKogo()).toEqual(['z-biura']);
  });

  it('mail i push nigdy nie idą do osoby bez aktywnego członkostwa w tej firmie', async () => {
    osoby(czlonek(DRUGA, 'wlasciciel', 'owner'), czlonek(FIRMA, 'wlasciciel', 'owner', 'revoked'), czlonek(FIRMA, 'administrator', 'admin'));
    await wyslijTermin(FIRMA);
    expect(doKogo()).toEqual(['administrator']);
    expect(odbiorcy()).toEqual(['administrator']);
  });
});
