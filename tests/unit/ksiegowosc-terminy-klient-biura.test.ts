import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';

/**
 * Z-138: przypomnienie o terminie składek u klienta biura, któremu FaktWay ich nie liczy.
 *
 * Prawdziwe: całe zadanie `cron.ksiegowosc-terminy`, wyłącznik modułu i flaga `biuroEnabled` (z tabel), odczyt wysłanych
 * kwot, `lib/push/sender.ts`, szablon maila i wpisy `tax_notifications`. Atrapy: baza w pamięci z wstrzykiwanym błędem
 * odczytu, `web-push`, `resend`, ustawienia podatkowe i wyliczenie miesiąca (tylko dla firmy z modułem).
 */

type Row = Record<string, unknown>;

const m = vi.hoisted(() => ({
  dzis: '2026-12-16',
  tabele: {} as Record<string, Row[]>,
  /** Tabela, której odczyt pada; z firmą: tylko odczyt z filtrem na tę firmę, `lista`: tylko odczyt bez takiego filtra. */
  bledy: [] as { tabela: string; firma?: string }[],
  odczyty: [] as string[],
  pushe: [] as { osoba: string; payload: { title: string; body: string; url: string } }[],
  maile: [] as { to: string[]; html: string }[],
  dzwonki: [] as Row[],
  zUstawieniami: new Set<string>(),
  /** Rozliczenia z „Ten miesiąc” firmy z ustawieniami. */
  rozliczenia: [] as Row[],
  sentry: vi.fn(),
}));

function zapytanie(tabela: string) {
  const filtry: ((w: Row) => boolean)[] = [];
  const kolejnosc: [pole: string, rosnaco: boolean][] = [];
  let firma: unknown;
  let zmiana: Row | null = null;
  let limit = Infinity;
  const wykonaj = (): { data: Row[] | null; count: number | null; error: { code: string; message: string } | null } => {
    if (!zmiana) m.odczyty.push(tabela);
    if (m.bledy.some((b) => b.tabela === tabela && (b.firma === undefined || b.firma === (firma ?? 'lista')))) return { data: null, count: null, error: { code: 'XX000', message: `awaria ${tabela}` } };
    const wiersze = (m.tabele[tabela] ?? []).filter((w) => filtry.every((f) => f(w)));
    for (const [pole, rosnaco] of [...kolejnosc].reverse()) {
      wiersze.sort((a, b) => (a[pole] === b[pole] ? 0 : (a[pole] as string) < (b[pole] as string) === rosnaco ? -1 : 1));
    }
    if (zmiana) for (const w of wiersze) Object.assign(w, zmiana);
    return { data: wiersze.slice(0, limit).map((w) => ({ ...w })), count: wiersze.length, error: null };
  };
  const l = {
    select: () => l,
    order: (k: string, o?: { ascending: boolean }) => (kolejnosc.push([k, o?.ascending ?? true]), l),
    limit: (n: number) => ((limit = n), l),
    // `czytajRozliczenia`: miesiące do rozliczanego i jego warunek na zapłaty; w tych testach są tylko wiersze zapłacone, które go spełniają.
    lte: (k: string, v: string) => (filtry.push((w) => (w[k] as string) <= v), l),
    or: () => l,
    range: async () => wykonaj(),
    gt: (k: string, v: string) => (filtry.push((w) => (w[k] as string) > v), l),
    not: (k: string, _is: 'is', v: null) => (filtry.push((w) => w[k] !== v), l),
    eq: (k: string, v: unknown) => {
      if (k === 'tenant_id') firma = v;
      filtry.push((w) => w[k] === v);
      return l;
    },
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
  rpc: async (_fn: string, args: Row) => (m.dzwonki.push(args), { data: 1, error: null }),
  auth: { admin: { getUserById: async (id: string) => ({ data: { user: { email: `${id}@faktway.test` } }, error: null }) } },
} as unknown as SupabaseClient;

vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza }));
vi.mock('@/lib/format/warsaw-date', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/format/warsaw-date')>();
  return { ...prawdziwe, todayInWarsaw: (chwila?: Date) => (chwila ? prawdziwe.todayInWarsaw(chwila) : m.dzis) };
});
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: async (s: { endpoint: string }, payload: string) => {
      m.pushe.push({ osoba: s.endpoint.split('/').pop()!, payload: JSON.parse(payload) });
      return { statusCode: 201 };
    },
  },
}));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: async (mail: { to: string[]; html: string }) => (m.maile.push(mail), { data: { id: 'm1' }, error: null }) };
  },
}));
vi.mock('@/lib/email/preferences', () => ({ canSendTo: async () => ({ ok: true }) }));
const PROFIL = vi.hoisted(() => ({
  id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false,
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async (_c: unknown, tenantId: string) => (m.zUstawieniami.has(tenantId) ? [PROFIL] : []),
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>()),
  czytajTenMiesiac: async () => ({ ok: true, wynik: { profil: PROFIL }, parametryWersja: 'x', rozliczenia: m.rozliczenia, pozycje: [] }),
}));

const { PONOWIENIA_TERMINOW, runKsiegowoscTerminy } = await import('@/lib/jobs/runners/ksiegowosc-terminy');

const KLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRUGI = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BEZ_BIURA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PIEC_DNI_PRZED = '2026-12-16'; // składki za listopad: 20.12.2026 to niedziela, termin 21.12.2026
const DZIEN_PRZED = '2026-12-20';
const PIEC_DNI_PRZED_VAT = '2026-12-23';
const POCZATEK = 'Za 5 dni, 21.12.2026, mija termin za listopad 2026.';
const OBIE = `${POCZATEK} Bez oznaczonej zapłaty: składki społeczne, składka zdrowotna.`;
const BEZ_ZDANIA_O_ZAPLACIE = `${POCZATEK} Kwotę podaje biuro: składki społeczne, składka zdrowotna.`;
const O_APLIKACJI = 'są w aplikacji FaktWay na telefonie';

const powiazanie = (tenant_id: string, rodzaj = 'dzialalnosc'): Row => ({ id: `bk-${tenant_id}`, biuro_id: 'biuro-A', tenant_id, rodzaj, created_at: '2026-11-10T08:00:00Z' });
/** Wersja kwot za listopad wysłana 10.12.2026: 1 200,00 zł i 498,35 zł, niezapłacone. */
const kwoty = (tenant_id: string, zmiany: { zus_spoleczne?: Row; zdrowotna?: Row } = {}): Row[] =>
  ([['zus_spoleczne', 120_000], ['zdrowotna', 49_835]] as const).map(([rodzaj, kwota_gr]) => ({
    id: `${tenant_id}-${rodzaj}`, biuro_id: 'biuro-A', tenant_id, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21', zatwierdzil: 'z-biura',
    zatwierdzono_o: '2026-12-10T09:00:00Z', wyslano_o: '2026-12-10T10:00:00Z', zaplacono_o: null, zaplacil: null, zrodlo: 'biuro', ...zmiany[rodzaj],
  }));
const modul = (tenant_id: string): Row => ({ tenant_id, ksiegowosc_enabled: true });
const flaga = (flag: string, enabled: boolean) => {
  m.tabele.global_feature_flags = [...m.tabele.global_feature_flags!.filter((f) => f.flag !== flag), { flag, enabled }];
};
const uruchom = (attempt = 0) =>
  runKsiegowoscTerminy({ attempt, step: { run: (_n: string, fn: () => unknown) => fn() }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as JobContext);
/** Treść pusha właściciela firmy; `null`, gdy nic do niego nie wyszło. */
const pushDo = (firma: string) => m.pushe.filter((p) => p.osoba === `wlasciciel-${firma[0]}`).map((p) => p.payload.body);
/** Treść maila bez znaczników i znaków niełamliwych. */
const tekst = (html: string) => html.replace(/<head[\s\S]*?<\/head>|<[^>]*>/g, ' ').replace(/[\s\u00a0\u202f]+/g, ' ');

beforeEach(() => {
  vi.stubEnv('VAPID_SUBJECT', 'mailto:pomoc@faktflow.pl');
  vi.stubEnv('NEXT_PUBLIC_VAPID_PUBLIC_KEY', 'fixture-public');
  vi.stubEnv('VAPID_PRIVATE_KEY', 'fixture-private');
  vi.stubEnv('RESEND_API_KEY', 're_fixture');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  m.dzis = PIEC_DNI_PRZED;
  m.bledy = [];
  m.odczyty = [];
  m.pushe = [];
  m.maile = [];
  m.dzwonki = [];
  m.zUstawieniami = new Set();
  m.rozliczenia = [];
  m.sentry.mockClear();
  const osoby = [KLIENT, DRUGI, BEZ_BIURA].map((f) => [f, `wlasciciel-${f[0]}`] as const);
  m.tabele = {
    global_feature_flags: [{ flag: 'biuroEnabled', enabled: true }, { flag: 'killKsiegowosc', enabled: false }],
    tenant_feature_flags: [],
    biuro_klienci: [powiazanie(KLIENT)],
    biuro_miesiace: [],
    biuro_pracownicy: [{ id: 'bp1', biuro_id: 'biuro-A', user_id: 'z-biura' }],
    biuro_kwoty: kwoty(KLIENT),
    memberships: osoby.map(([organization_id, user_id], i) => ({ id: `m${i}`, joined_at: `2026-01-0${i + 1}T00:00:00Z`, organization_id, user_id, role: 'owner', status: 'active' })),
    push_subscriptions: osoby.map(([, user_id]) => ({
      id: `s-${user_id}`, user_id, endpoint: `https://fcm.googleapis.com/fcm/send/${user_id}`, p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22), is_active: true, notify_ksiegowosc: true,
    })),
    tax_notifications: [],
    tax_settlements: [],
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Z-138 (1): klient biura bez wyliczenia dostaje przypomnienie o składkach od biura', () => {
  const BEZ_WYLICZENIA: [string, () => void][] = [
    ['moduł wyłączony w firmie', () => undefined],
    ['moduł zatrzymany globalnie', () => { m.tabele.tenant_feature_flags = [modul(KLIENT)]; m.zUstawieniami.add(KLIENT); flaga('killKsiegowosc', true); }],
    ['moduł włączony, firma bez ustawień podatkowych', () => { m.tabele.tenant_feature_flags = [modul(KLIENT)]; }],
  ];

  it.each(BEZ_WYLICZENIA)('%s: 5 dni przed terminem obie składki w pushu, mailu i dzwonku, bez kwot i bez słowa o podatku', async (_n, ustaw) => {
    ustaw();
    expect(await uruchom()).toMatchObject({ wyslane: 1 });
    expect(pushDo(KLIENT)).toEqual([OBIE]);
    expect(m.maile).toHaveLength(1);
    expect(m.maile[0]!.to).toEqual(['wlasciciel-a@faktway.test']);
    expect(tekst(m.maile[0]!.html)).toContain(OBIE);
    expect(JSON.stringify(m.dzwonki)).toContain(OBIE);
    for (const tresc of [m.pushe[0]!.payload.title, tekst(m.maile[0]!.html), JSON.stringify(m.dzwonki)]) expect(tresc).not.toMatch(/\d\s*zł|1\s?200|498|ryczałt|PIT|VAT/);
  });

  it.each(BEZ_WYLICZENIA)('%s: push i dzwonek otwierają Pulpit, a mail zamiast przycisku mówi o aplikacji', async (_n, ustaw) => {
    ustaw();
    await uruchom();
    expect(m.pushe[0]!.payload.url).toBe('/dashboard');
    expect(m.dzwonki).toEqual([expect.objectContaining({ p_link: '/dashboard' })]);
    expect(m.maile[0]!.html).not.toMatch(/ten-miesiac|„Ten miesiąc”/);
    expect(tekst(m.maile[0]!.html)).toContain(O_APLIKACJI);
  });

  it('przy wyłączonym module nie czyta danych modułu (NZ-WYL-01)', async () => {
    await uruchom();
    expect(m.pushe).toHaveLength(1);
    expect(m.odczyty).not.toContain('tax_settlements');
  });

  it('dzień przed terminem przypomina drugi raz, a w dniu przypomnienia o VAT nie pisze nic', async () => {
    await uruchom();
    m.dzis = DZIEN_PRZED;
    expect(await uruchom()).toMatchObject({ wyslane: 1 });
    m.dzis = PIEC_DNI_PRZED_VAT;
    expect(await uruchom()).toMatchObject({ wyslane: 0 });
    expect(pushDo(KLIENT)).toEqual([OBIE, OBIE.replace('Za 5 dni', 'Jutro')]);
  });
});

describe('Z-138 (2): kiedy przypomnienia nie ma', () => {
  const ZAPLACONA = { zaplacono_o: '2026-12-12T10:00:00Z' };

  it.each<[string, () => void]>([
    ['obie składki zapłacone', () => { m.tabele.biuro_kwoty = kwoty(KLIENT, { zus_spoleczne: ZAPLACONA, zdrowotna: ZAPLACONA }); }],
    ['kwoty zatwierdzone, ale niewysłane', () => { m.tabele.biuro_kwoty = kwoty(KLIENT, { zus_spoleczne: { wyslano_o: null }, zdrowotna: { wyslano_o: null } }); }],
    ['biuro nic nie zatwierdziło', () => { m.tabele.biuro_kwoty = []; }],
    ['spółka', () => { m.tabele.biuro_klienci = [powiazanie(KLIENT, 'spolka')]; }],
    ['spółka z modułem bez ustawień', () => { m.tabele.biuro_klienci = [powiazanie(KLIENT, 'spolka')]; m.tabele.tenant_feature_flags = [modul(KLIENT)]; }],
    ['firma odpięta od biura', () => { m.tabele.biuro_klienci = []; }],
    ['firma odpięta od biura, z modułem bez ustawień', () => { m.tabele.biuro_klienci = []; m.tabele.tenant_feature_flags = [modul(KLIENT)]; }],
  ])('%s', async (_n, ustaw) => {
    ustaw();
    expect(await uruchom()).toMatchObject({ wyslane: 0 });
    expect([m.pushe, m.maile, m.dzwonki, m.tabele.tax_notifications]).toEqual([[], [], [], []]);
  });

  it.each([['zapłacona', ZAPLACONA], ['0,00 zł', { kwota_gr: 0 }]])('składka społeczna %s: przypomnienie wymienia tylko zdrowotną', async (_n, zmiana) => {
    m.tabele.biuro_kwoty = kwoty(KLIENT, { zus_spoleczne: zmiana });
    await uruchom();
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} Bez oznaczonej zapłaty: składka zdrowotna.`]);
  });

  const zaplataReczna = (rodzaj: string, okres: string): Row => ({
    id: `r-${rodzaj}-${okres}`, tenant_id: KLIENT, okres, rodzaj, wersja: 1, kwota_gr: 49_835, termin: '2026-12-21', status: 'zaplacone',
    wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-12-11T10:00:00Z', zaplacone_o: '2026-12-11', spoleczne_bez_fp: 0, reczna: true,
  });

  it('moduł włączony bez ustawień: zapłata wpisana ręcznie w „Ten miesiąc” liczy się tak jak w Z-112', async () => {
    m.tabele.tenant_feature_flags = [modul(KLIENT)];
    m.tabele.tax_settlements = [zaplataReczna('zdrowotna', '2026-11-01')];
    await uruchom();
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} Bez oznaczonej zapłaty: składki społeczne.`]);
  });

  it('ręczna zapłata tej samej składki za październik nie wycisza przypomnienia za listopad', async () => {
    m.tabele.tenant_feature_flags = [modul(KLIENT)];
    // `czytajRozliczenia` oddaje też zapłacone wersje z wcześniejszych miesięcy.
    m.tabele.tax_settlements = [zaplataReczna('zus_spoleczne', '2026-10-01'), zaplataReczna('zdrowotna', '2026-10-01')].map((r) => ({ ...r, kwota_gr: 120_000 }));
    await uruchom();
    expect(pushDo(KLIENT)).toEqual([OBIE]);
  });

  it('wyłączona zgoda „Księgowość” zatrzymuje push', async () => {
    m.tabele.push_subscriptions![0]!.notify_ksiegowosc = false;
    expect(await uruchom()).toMatchObject({ wyslane: 1 });
    expect(m.pushe).toEqual([]);
    expect(m.maile).toHaveLength(1);
  });
});

describe('Z-138 (4): jedna lista firm, jedno przypomnienie', () => {
  it('firma z modułem i z biurem jest raz, a ponowienie zadania niczego nie dubluje', async () => {
    m.tabele.tenant_feature_flags = [modul(KLIENT)];
    m.zUstawieniami.add(KLIENT);
    expect(await uruchom()).toMatchObject({ firmy: 1, wyslane: 1 });
    expect(await uruchom(1)).toMatchObject({ firmy: 1, wyslane: 0, duplikaty: 1 });
    expect([m.pushe.length, m.maile.length, m.dzwonki.length, m.tabele.tax_notifications!.length]).toEqual([1, 1, 1, 1]);
    // Przy module i ustawieniach lista pozycji jest jak po Z-112: podatek też stoi w przypomnieniu.
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} Bez oznaczonej zapłaty: składki społeczne, składka zdrowotna. Kwotę podaje biuro: ryczałt.`]);
  });

  it('wyłączona flaga biuroEnabled: tylko firmy z modułem, bez pytania o klientów biur', async () => {
    flaga('biuroEnabled', false);
    m.tabele.tenant_feature_flags = [modul(BEZ_BIURA)];
    m.zUstawieniami.add(BEZ_BIURA);
    expect(await uruchom()).toMatchObject({ firmy: 1, wyslane: 1 });
    expect(pushDo(KLIENT)).toEqual([]);
    expect(pushDo(BEZ_BIURA)).toHaveLength(1);
    expect(m.odczyty).not.toContain('biuro_klienci');
  });

  it.each<[string, () => void]>([
    ['moduł włączony bez ustawień', () => undefined],
    ['moduł zatrzymany globalnie', () => { m.zUstawieniami.add(KLIENT); flaga('killKsiegowosc', true); }],
  ])('wyłączona flaga biuroEnabled, firma z biurem i wysłanymi kwotami, %s: cisza, bez odczytu tabel biura', async (_n, ustaw) => {
    m.tabele.tenant_feature_flags = [modul(KLIENT)];
    ustaw();
    flaga('biuroEnabled', false);
    // Firma jest na liście przez swój moduł, więc zatrzymuje ją dopiero pytanie o jej biuro.
    expect(await uruchom()).toMatchObject({ firmy: 1, wyslane: 0, pominiete: 1 });
    expect([m.pushe, m.maile, m.dzwonki, m.tabele.tax_notifications]).toEqual([[], [], [], []]);
    expect(m.odczyty.filter((t) => t.startsWith('biuro_'))).toEqual([]);
  });

  it('lista klientów biur dłuższa niż strona odczytu nie gubi ostatniego', async () => {
    const wielu = Array.from({ length: 501 }, (_, i) => powiazanie(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`));
    m.tabele.biuro_klienci = [...wielu, powiazanie(KLIENT)];
    expect(await uruchom()).toMatchObject({ firmy: 502, wyslane: 1 });
    expect(pushDo(KLIENT)).toEqual([OBIE]);
  });
});

describe('Z-138 (5): nieudany odczyt', () => {
  const zKrokiem = (krok: string) => expect.objectContaining({ tags: { area: 'ksiegowosc.terminy' }, extra: expect.objectContaining({ krok }) });
  beforeEach(() => {
    m.tabele.biuro_klienci!.push(powiazanie(DRUGI));
    m.tabele.biuro_kwoty!.push(...kwoty(DRUGI));
  });

  it('kwoty jednej firmy: ponowienie, a druga dostaje swoje; ostatnia próba bez zdania o zapłacie i z wpisem w Sentry', async () => {
    m.bledy = [{ tabela: 'biuro_kwoty', firma: KLIENT }];
    await expect(uruchom()).rejects.toThrow('1 przypomnień do ponowienia');
    expect([pushDo(KLIENT), pushDo(DRUGI)]).toEqual([[], [OBIE]]);
    expect(await uruchom(PONOWIENIA_TERMINOW)).toMatchObject({ wyslane: 1, duplikaty: 1 });
    expect([pushDo(KLIENT), pushDo(DRUGI)]).toEqual([[BEZ_ZDANIA_O_ZAPLACIE], [OBIE]]);
    expect(m.sentry).toHaveBeenCalledWith(expect.anything(), zKrokiem('kwoty-biura-ostatnia-proba'));
  });

  it('zapłaty wpisane ręcznie w module: ponowienie, a ostatnia próba wymienia tylko składki niezapłacone w aplikacji', async () => {
    m.tabele.tenant_feature_flags = [modul(KLIENT)];
    m.tabele.biuro_kwoty = [...kwoty(KLIENT, { zus_spoleczne: { zaplacono_o: '2026-12-12T10:00:00Z' } })];
    m.bledy = [{ tabela: 'tax_settlements' }];
    await expect(uruchom()).rejects.toThrow('1 przypomnień do ponowienia');
    expect(await uruchom(PONOWIENIA_TERMINOW)).toMatchObject({ wyslane: 1 });
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} Kwotę podaje biuro: składka zdrowotna.`]);
  });

  it('po udanym ponowieniu wychodzi zwykłe przypomnienie', async () => {
    m.bledy = [{ tabela: 'biuro_kwoty', firma: KLIENT }];
    await expect(uruchom()).rejects.toThrow('do ponowienia');
    m.bledy = [];
    await uruchom(1);
    expect(pushDo(KLIENT)).toEqual([OBIE]);
  });

  it('lista klientów biur: firmy z modułem dostają swoje, a zadanie się ponawia', async () => {
    m.tabele.tenant_feature_flags = [modul(BEZ_BIURA)];
    m.zUstawieniami.add(BEZ_BIURA);
    // Pada tylko odczyt listy (bez filtra na firmę), więc pytanie o miesiąc biura dla firmy z modułem się udaje.
    m.bledy = [{ tabela: 'biuro_klienci', firma: 'lista' }];
    await expect(uruchom()).rejects.toThrow('do ponowienia');
    expect([pushDo(KLIENT), pushDo(BEZ_BIURA).length]).toEqual([[], 1]);
    expect(m.sentry).toHaveBeenCalledWith(expect.anything(), zKrokiem('klienci-biur'));
    // Ostatnia próba też kończy się błędem, żeby operator go zobaczył, ale firma z modułem nie dostaje drugiego przypomnienia.
    await expect(uruchom(PONOWIENIA_TERMINOW)).rejects.toThrow('1 przypomnień do ponowienia');
    expect([pushDo(KLIENT), pushDo(BEZ_BIURA).length, m.maile.length]).toEqual([[], 1, 1]);
    m.bledy = [];
    expect(await uruchom(1)).toMatchObject({ wyslane: 2, duplikaty: 1 });
  });

  it('nie wiadomo, czy firma z zatrzymanym modułem ma biuro: ponowienie, a w ostatniej próbie cisza i wpis w Sentry', async () => {
    m.tabele.tenant_feature_flags = [modul(BEZ_BIURA)];
    m.bledy = [{ tabela: 'biuro_klienci', firma: BEZ_BIURA }];
    await expect(uruchom()).rejects.toThrow('1 przypomnień do ponowienia');
    expect(await uruchom(PONOWIENIA_TERMINOW)).toMatchObject({ pominiete: 1 });
    expect(pushDo(BEZ_BIURA)).toEqual([]);
    expect(m.sentry).toHaveBeenCalledWith(expect.anything(), zKrokiem('kwoty-biura-ostatnia-proba'));
  });
});

describe('Z-161: biuro poprawiło kwotę składki, którą klient już dostał', () => {
  const BEZ = 'Bez oznaczonej zapłaty: składka zdrowotna.';
  const PO_ZAPLACIE = 'Biuro zmieniło kwotę po zapłacie: składka zdrowotna. O dopłatę albo zwrot można zapytać biuro.';
  const ZMIANA = `${BEZ} Biuro zmieniło kwotę: składka zdrowotna. Jeśli z banku wyszedł już przelew za poprzednią kwotę, o dopłatę albo zwrot można zapytać biuro.`;

  interface Wersja { gr: number; zaplacona?: true; niewyslana?: true }
  /** Kolejne wersje kwot za listopad: pierwsza wysłana 10.12, druga 14.12, trzecia 15.12.2026. Składki społeczne bez zmian i zapłacone. */
  const wersje = (...zdrowotna: Wersja[]): Row[] =>
    zdrowotna.flatMap((z, i) =>
      kwoty(KLIENT, { zus_spoleczne: { zaplacono_o: '2026-12-11T10:00:00Z' }, zdrowotna: { kwota_gr: z.gr, zaplacono_o: z.zaplacona ? '2026-12-11T10:00:00Z' : null } }).map((w) => ({
        ...w, id: `${w.id as string}-${i + 1}`, wersja: i + 1, wyslano_o: z.niewyslana ? null : `2026-12-${['10', '14', '15'][i]}T10:00:00Z`,
      })),
    );
  const zModulem = () => { m.tabele.tenant_feature_flags = [modul(KLIENT)]; };
  const zUstawieniami = () => { zModulem(); m.zUstawieniami.add(KLIENT); };

  it('830,58 zł zapłacone 11.12, poprawka 900,00 zł z 14.12: push, mail i dzwonek mówią o zmianie po zapłacie, a nie o braku zapłaty', async () => {
    m.tabele.biuro_kwoty = wersje({ gr: 83_058, zaplacona: true }, { gr: 90_000 });
    expect(await uruchom()).toMatchObject({ wyslane: 1 });
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} ${PO_ZAPLACIE}`]);
    expect(m.maile).toHaveLength(1);
    expect(m.dzwonki).toHaveLength(1);
    // Klient nie dostaje ani wezwania do zapłaty całej kwoty, ani żadnej kwoty; zapłaconych składek społecznych nie ma w treści.
    for (const tresc of [m.pushe[0]!.payload.body, tekst(m.maile[0]!.html), JSON.stringify(m.dzwonki)]) {
      expect(tresc).toContain(PO_ZAPLACIE);
      expect(tresc).not.toMatch(/Bez oznaczonej zapłaty|składki społeczne|\d\s*zł|830|900|69,42/);
    }
  });

  const PRZYPADKI: [string, Wersja[], string | null][] = [
    ['poprawka, a żadna kwota nie jest oznaczona', [{ gr: 83_058 }, { gr: 90_000 }], ZMIANA],
    ['poprawka w dół po zapłacie', [{ gr: 90_000, zaplacona: true }, { gr: 83_058 }], PO_ZAPLACIE],
    ['poprawka w dół bez zapłaty', [{ gr: 90_000 }, { gr: 83_058 }], ZMIANA],
    ['poprawka na 0,00 zł po zapłacie', [{ gr: 83_058, zaplacona: true }, { gr: 0 }], null],
    ['poprawka na 0,00 zł bez zapłaty', [{ gr: 83_058 }, { gr: 0 }], null],
    ['najpierw 0,00 zł, potem kwota', [{ gr: 0 }, { gr: 90_000 }], ZMIANA],
    ['ta sama kwota wysłana drugi raz', [{ gr: 83_058 }, { gr: 83_058 }], BEZ],
    ['wersja 2 jako pierwsza wysłana', [{ gr: 83_058, niewyslana: true }, { gr: 90_000 }], BEZ],
    ['trzy różne wersje, zapłacona pierwsza', [{ gr: 83_058, zaplacona: true }, { gr: 90_000 }, { gr: 95_000 }], PO_ZAPLACIE],
    ['po poprawce ta sama kwota jeszcze raz', [{ gr: 83_058 }, { gr: 90_000 }, { gr: 90_000 }], ZMIANA],
    ['klient cofnął oznaczenie zapłaty przed poprawką', [{ gr: 83_058, zaplacona: true }, { gr: 83_058 }, { gr: 90_000 }], ZMIANA],
    ['poprawka zatwierdzona i niewysłana, kwota bez zapłaty', [{ gr: 83_058 }, { gr: 90_000, niewyslana: true }], BEZ],
    ['poprawka zatwierdzona i niewysłana, kwota zapłacona', [{ gr: 83_058, zaplacona: true }, { gr: 90_000, niewyslana: true }], null],
  ];
  describe.each<[string, () => void, string]>([
    ['moduł wyłączony', () => undefined, ''],
    ['moduł włączony bez ustawień', zModulem, ''],
    ['moduł włączony z ustawieniami', zUstawieniami, 'Kwotę podaje biuro: ryczałt.'],
  ])('%s', (_n, ustaw, reszta) => {
    it.each(PRZYPADKI)('%s', async (_opis, historia, zdanie) => {
      ustaw();
      m.tabele.biuro_kwoty = wersje(...historia);
      await uruchom();
      const zdania = [zdanie, reszta].filter(Boolean);
      expect(pushDo(KLIENT)).toEqual(zdania.length > 0 ? [[POCZATEK, ...zdania].join(' ')] : []);
    });
  });

  it('obie składki poprawione, zapłacone tylko społeczne: każda ma swoje zdanie', async () => {
    m.tabele.biuro_kwoty = wersje({ gr: 83_058 }, { gr: 90_000 }).map((w) => (w.rodzaj === 'zus_spoleczne' && w.wersja === 2 ? { ...w, kwota_gr: 130_000, zaplacono_o: null } : w));
    await uruchom();
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} ${BEZ} ${PO_ZAPLACIE.replace('składka zdrowotna', 'składki społeczne')} ${ZMIANA.slice(BEZ.length + 1)}`]);
  });

  it('historia innego miesiąca i innej firmy niczego nie zmienia', async () => {
    m.tabele.biuro_kwoty = [
      ...wersje({ gr: 83_058, niewyslana: true }, { gr: 90_000 }),
      ...wersje({ gr: 83_058, zaplacona: true }).map((w) => ({ ...w, id: `x-${w.id as string}`, miesiac: '2026-10-01' })),
      ...kwoty(DRUGI, { zdrowotna: { kwota_gr: 70_000, zaplacono_o: '2026-12-11T10:00:00Z' } }),
    ];
    await uruchom();
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} ${BEZ}`]);
  });

  describe('zapłata wpisana ręcznie w „Ten miesiąc”', () => {
    const wiersz = (kwota_gr: number): Row => ({
      id: 'r1', tenant_id: KLIENT, okres: '2026-11-01', rodzaj: 'zdrowotna', wersja: 1, kwota_gr, termin: '2026-12-21', status: 'zaplacone',
      wejscia_hash: 'a'.repeat(64), zatwierdzone_o: '2026-12-11T10:00:00Z', zaplacone_o: '2026-12-11', spoleczne_bez_fp: 0, reczna: true,
    });
    const rozliczenie = (kwotaGr: number): Row => ({ miesiac: '2026-11', rodzaj: 'zdrowotna', wersja: 1, kwotaGr, status: 'zaplacone', reczna: true });
    beforeEach(() => { m.tabele.biuro_kwoty = wersje({ gr: 83_058 }, { gr: 90_000 }); });

    it.each<[string, number, string | null]>([
      ['za poprzednią kwotę', 83_058, PO_ZAPLACIE],
      ['mniejsza niż poprzednia kwota', 50_000, ZMIANA],
      ['za nową kwotę', 90_000, null],
    ])('%s: tak samo z ustawieniami i bez nich', async (_n, kwotaGr, zdanie) => {
      zModulem();
      m.tabele.tax_settlements = [wiersz(kwotaGr)];
      await uruchom();
      expect(pushDo(KLIENT)).toEqual(zdanie ? [`${POCZATEK} ${zdanie}`] : []);

      m.tabele.tax_notifications = [];
      m.pushe = [];
      m.zUstawieniami.add(KLIENT);
      m.rozliczenia = [rozliczenie(kwotaGr)];
      await uruchom();
      expect(pushDo(KLIENT)).toEqual([[POCZATEK, zdanie, 'Kwotę podaje biuro: ryczałt.'].filter(Boolean).join(' ')]);
    });
  });

  it.each<[string, Wersja[], string]>([
    ['po zapłacie', [{ gr: 83_058, zaplacona: true }, { gr: 90_000 }], 'Biuro zmieniło kwotę po zapłacie: składka zdrowotna.'],
    ['bez oznaczonej zapłaty', [{ gr: 83_058 }, { gr: 90_000 }], `${BEZ} Biuro zmieniło kwotę: składka zdrowotna.`],
  ])('biuro odeszło, zmiana %s: samo zdanie o zmianie, bo nie ma kogo zapytać', async (_n, historia, zdanie) => {
    zUstawieniami();
    m.tabele.biuro_klienci = [];
    m.tabele.biuro_miesiace = [{ tenant_id: KLIENT, miesiac: '2026-11-01', zatwierdzono_o: '2026-12-10T09:00:00Z', kwoty_wyslano_o: '2026-12-10T10:00:00Z', dokumenty_komplet_o: null }];
    m.tabele.biuro_kwoty = wersje(...historia);
    await uruchom();
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} ${zdanie} Rozliczenia za ten miesiąc przygotowało biuro, które prowadziło wtedy firmę: ryczałt.`]);
  });

  it.each<[string, () => void, string, string]>([
    ['wersje kwot, moduł wyłączony', () => undefined, 'biuro_kwoty', 'składki społeczne, składka zdrowotna'],
    ['wersje kwot, moduł z ustawieniami', zUstawieniami, 'biuro_kwoty', 'ryczałt, składki społeczne, składka zdrowotna'],
    ['zapłaty wpisane ręcznie', zModulem, 'tax_settlements', 'składka zdrowotna'],
  ])('nieudany odczyt (%s): ponowienie, a w ostatniej próbie ani słowa o zapłacie i zmianie', async (_n, ustaw, tabela, pozycje) => {
    ustaw();
    m.tabele.biuro_kwoty = wersje({ gr: 83_058, zaplacona: true }, { gr: 90_000 });
    m.bledy = [{ tabela }];
    await expect(uruchom()).rejects.toThrow('1 przypomnień do ponowienia');
    expect(m.pushe).toEqual([]);
    await uruchom(PONOWIENIA_TERMINOW);
    expect(pushDo(KLIENT)).toEqual([`${POCZATEK} Kwotę podaje biuro: ${pozycje}.`]);
  });
});
