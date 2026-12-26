// @vitest-environment jsdom
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { act, useSyncExternalStore, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { wyslijKwotyKlientom, zatwierdzMiesiacKlienta } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import type { StanKlienta } from '@/lib/biuro/stan-miesiaca';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { kwotyDoZapisu } from '@/lib/biuro/zatwierdzenie';
import { uruchom, usunBiuroDemo } from '@/scripts/demo/biuro-demo';
import { FIRMY_DEMO, KONTO_EMAIL } from '@/lib/demo/biuro/dane';
import { stanDocelowy } from '@/lib/demo/biuro/dokumenty';

import { getRlsTestDatabaseUrl, getRlsTestEnvironment } from './helpers/rls-environment';
import { dokumentyEkranu, klientFirmyZSesji } from './helpers/stany-biura';

/**
 * Z-117 na prawdziwej bazie: dla każdego stanu „Dziś”, tablica, jej filtr i strona klienta mówią to samo.
 * Baza, RLS, strony i odczyty są prawdziwe; atrapą jest flaga panelu, nawigacja i ciasteczka.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;

const m = vi.hoisted(() => ({
  sesja: null as unknown, klient: null as unknown as (firma: string) => Promise<unknown>, pada: '', adres: '', sluchacze: new Set<() => void>(),
}));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(useSyncExternalStore((s) => (m.sluchacze.add(s), () => m.sluchacze.delete(s)), () => m.adres)),
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('@/lib/supabase/server', async (oryginal) => ({
  ...(await oryginal<object>()),
  createClient: async () => m.sesja,
  createClientForOrg: (firma: string) => (firma === m.pada ? Promise.reject(new Error('awaria')) : m.klient(firma)),
}));
vi.mock('@/lib/feature-flags/global-flags', async (oryginal) => {
  const modul = await oryginal<typeof import('@/lib/feature-flags/global-flags')>();
  return {
    ...modul,
    getGlobalFlag: async (flaga: string) => flaga === 'biuroEnabled',
    getGlobalFlagForExecution: async (flaga: Parameters<typeof modul.getGlobalFlagForExecution>[0]) => flaga === 'biuroEnabled' || modul.getGlobalFlagForExecution(flaga),
  };
});

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    process.env.RLS_TEST_DATABASE_URL?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const PASS = 'RlsBiuroStan2026Aa!';
const MIESIAC = '2026-11';
const GOTOWE = FIRMY_DEMO.filter((f, nr) => f.rodzaj === 'dzialalnosc' && stanDocelowy(nr) === 'gotowy');
const [NIEWYSLANA, WYSLANA, ZMIENIONA, AWARIA, GOTOWA] = GOTOWE as [(typeof GOTOWE)[number], (typeof GOTOWE)[number], (typeof GOTOWE)[number], (typeof GOTOWE)[number], (typeof GOTOWE)[number]];
/** Pierwsza firma demo, która ma w miesiącu ten stan. */
const demo = (stan: StanKlienta, rodzaj: 'dzialalnosc' | 'spolka' = 'dzialalnosc') => FIRMY_DEMO.find((f, nr) => f.rodzaj === rodzaj && stanDocelowy(nr) === stan)!;

let Dzis: typeof import('@/app/(dashboard)/biuro/page').default;
let Klienci: typeof import('@/app/(dashboard)/biuro/klienci/page').default;
let Klient: typeof import('@/app/(dashboard)/biuro/klient/[tenantId]/page').default;
let host: HTMLDivElement;
let root: Root;

/** Zapytania do bazy od ostatniego wyczyszczenia: wspólne (klient sesji) i firm (klient z firmą w nagłówku). */
const zapytania: { czyje: 'wspolne' | 'firmy'; adres: string; ms: number }[] = [];
const liczace = (czyje: 'wspolne' | 'firmy'): typeof fetch => async (adres, opcje) => {
  const od = performance.now();
  try {
    return await fetch(adres, opcje);
  } finally {
    zapytania.push({ czyje, adres: String(adres instanceof Request ? adres.url : adres), ms: performance.now() - od });
  }
};

async function pokaz(element: ReactElement) {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(element));
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(host.textContent).not.toContain('Liczymy stan');
  }, { timeout: 30_000, interval: 50 });
}
const adres = (miesiac: string) => ({ searchParams: Promise.resolve({ miesiac }) });
const zmienAdres = (a: string) => act(async () => { m.adres = a; m.sluchacze.forEach((s) => s()); });

/** Grupa każdej firmy na „Dziś”; bez grupy firma jest tylko w liczbach. */
async function grupyDzis(miesiac: string): Promise<{ grupy: Map<string, string>; tekst: string }> {
  await pokaz((await Dzis(adres(miesiac))) as ReactElement);
  for (const b of host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')) await act(async () => b.click());
  const grupy = new Map([...host.querySelectorAll('section[aria-labelledby^="dzis-"] li')].flatMap((li) => {
    const naglowek = li.closest('section')!.querySelector('h2')!.textContent!.replace(/ \(\d+\)$/, '');
    return li.querySelector('a') ? [[li.querySelector('a')!.textContent!, naglowek] as const] : [];
  }));
  return { grupy, tekst: host.textContent! };
}

/** Zdanie każdej firmy na tablicy i firmy, które zostawia każdy filtr. */
async function tablica(miesiac: string, stany: readonly StanKlienta[]) {
  m.adres = `miesiac=${miesiac}`;
  await pokaz((await Klienci(adres(miesiac))) as ReactElement);
  const wiersze = () => [...host.querySelectorAll('tbody tr')];
  const zdania = new Map(wiersze().map((w) => [w.querySelector('a')!.textContent!, w.querySelector('[data-braki]')!.textContent!]));
  const filtry = new Map<StanKlienta, string[]>();
  for (const stan of stany) {
    await zmienAdres(`miesiac=${miesiac}&stan=${stan}`);
    filtry.set(stan, wiersze().map((w) => w.querySelector('a')!.textContent!));
  }
  return { zdania, filtry };
}

async function strona(firma: string, miesiac: string) {
  await pokaz((await Klient({ params: Promise.resolve({ tenantId: firma }), ...adres(miesiac) })) as ReactElement);
  const lista = (id: string) => [...host.querySelectorAll(`section[aria-labelledby="${id}"] li`)].map((li) => li.textContent!);
  return { powody: lista('zatwierdzenie'), doObejrzenia: lista('wyjatki'), tekst: host.textContent! };
}

describe.skipIf(!hasDatabase)('stan klienta na trzech ekranach, prawdziwa baza', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries({
      NEXT_PUBLIC_SUPABASE_URL: environment!.url, SUPABASE_SERVICE_ROLE_KEY: environment!.serviceRoleKey, DATABASE_URL: getRlsTestDatabaseUrl(),
      KSEF_ENV: 'test', BIURO_DEMO_HASLO: PASS, BIURO_DEMO_HASLO_KLIENTA: PASS,
    })) vi.stubEnv(k, v);
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    await uruchom(['--miesiac', MIESIAC]);
    const sesja = createClient(environment!.url, environment!.anonKey, { auth: { persistSession: false }, global: { fetch: liczace('wspolne') } });
    const { error } = await sesja.auth.signInWithPassword({ email: KONTO_EMAIL, password: PASS });
    if (error) throw error;
    m.sesja = sesja;
    m.klient = await klientFirmyZSesji(sesja, environment!, liczace('firmy'));
    ({ default: Dzis } = await import('@/app/(dashboard)/biuro/page'));
    ({ default: Klienci } = await import('@/app/(dashboard)/biuro/klienci/page'));
    ({ default: Klient } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page'));

    for (const f of [NIEWYSLANA, WYSLANA, ZMIENIONA]) {
      const wynik = await czytajMiesiacKlienta(f.id, MIESIAC, new Date('2026-12-10T12:00:00Z'));
      if (!wynik.ok) throw new Error(wynik.powod);
      expect(await zatwierdzMiesiacKlienta((await m.klient(f.id)) as SupabaseClient, f.id, MIESIAC, kwotyDoZapisu(wynik.dane), dokumentyEkranu(wynik.dane))).toEqual({ ok: true, wersja: 1 });
    }
    expect(await wyslijKwotyKlientom(sesja, [WYSLANA.id, ZMIENIONA.id], MIESIAC)).toMatchObject({ ok: true });
    const zmiana = await sesja.rpc('biuro_wpisz_kwote', { p_tenant: ZMIENIONA.id, p_miesiac: `${MIESIAC}-01`, p_rodzaj: 'zdrowotna', p_kwota_gr: 99_999 });
    expect(zmiana.error).toBeNull();
  }, 120_000);

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.pada = '';
  });

  afterAll(async () => {
    if (!hasDatabase) return;
    vi.useRealTimers();
    act(() => root?.unmount());
    await usunBiuroDemo(getRlsTestDatabaseUrl(), { takzeDopisane: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }, 60_000);

  it('zakończony miesiąc: każdy stan i nieudany odczyt jednej firmy', async () => {
    const PRZYPADKI: [StanKlienta, { id: string; nazwa: string }, grupa: string | null][] = [
      ['gotowy', GOTOWA, null], ['gotowy', demo('gotowy', 'spolka'), null], ['zatwierdzony', WYSLANA, null], ['do_wyslania', NIEWYSLANA, 'Do wysłania'],
      ['do_ponownego', ZMIENIONA, 'Do ponownego zatwierdzenia'], ['do_decyzji', demo('do_decyzji'), 'Do decyzji'], ['czeka', demo('czeka'), 'Czeka na klienta'],
      ['brak_dokumentow', demo('brak_dokumentow', 'spolka'), 'Brak dokumentów'], ['nieznany', AWARIA, 'Nie udało się sprawdzić'],
    ];
    m.pada = AWARIA.id;
    const dzis = await grupyDzis(MIESIAC);
    expect(dzis.tekst).toContain('45 działalności: 27 gotowych, 1 zatwierdzona, 1 do wysłania, 9 czeka na odpowiedź, 1 do ponownego zatwierdzenia, 5 do Twojej decyzji, 1 bez sprawdzonego stanu');
    const { zdania, filtry } = await tablica(MIESIAC, PRZYPADKI.map(([stan]) => stan));
    m.pada = '';
    for (const [stan, firma, grupa] of PRZYPADKI) {
      expect(dzis.grupy.get(firma.nazwa) ?? null, firma.nazwa).toBe(grupa);
      for (const [filtr, firmy] of filtry) expect(firmy.includes(firma.nazwa), `${firma.nazwa}, filtr ${filtr}`).toBe(filtr === stan);
      const zdanie = zdania.get(firma.nazwa)!;
      const naStronie = await strona(firma.id, MIESIAC);
      if (stan === 'gotowy') expect([naStronie.powody, naStronie.doObejrzenia, zdanie.startsWith('Niczego nie brakuje')], firma.nazwa).toEqual([[], [], true]);
      if (stan === 'do_decyzji') expect(zdanie.startsWith(naStronie.powody[0]!), zdanie).toBe(true);
      if (stan === 'czeka') expect([zdanie, naStronie.powody[0]]).toEqual([expect.stringMatching(/^Brakuje: odpowiedzi na \d/), expect.stringContaining('do klienta')]);
      if (stan === 'do_ponownego') expect(naStronie.tekst).toContain(zdanie);
      if (stan === 'do_wyslania' || stan === 'zatwierdzony') expect([naStronie.powody, naStronie.tekst.includes('Miesiąc zatwierdzony')]).toEqual([[], true]);
      if (stan === 'brak_dokumentow') expect(naStronie.tekst).toContain('komplet nieoznaczony');
      if (stan === 'nieznany') expect(zdanie).toContain('Nie udało się sprawdzić');
    }
  });

  it('miesiąc, który trwa: gotowe firmy mają „trwa”, a sprawy zostają', async () => {
    vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
    const dzis = await grupyDzis(MIESIAC);
    expect(dzis.tekst).not.toMatch(/gotow|na zatwierdzenie/);
    expect(dzis.grupy.get(demo('do_decyzji').nazwa)).toBe('Do decyzji');
    const { zdania, filtry } = await tablica(MIESIAC, ['trwa', 'gotowy']);
    expect(filtry.get('gotowy')).toEqual([]);
    for (const f of [GOTOWA, demo('gotowy', 'spolka')]) {
      expect(filtry.get('trwa')).toContain(f.nazwa);
      expect(zdania.get(f.nazwa)).toBe('Na razie niczego nie brakuje, miesiąc jeszcze trwa.');
    }
    expect((await strona(GOTOWA.id, MIESIAC)).powody).toEqual(['Miesiąc zatwierdza się po jego zakończeniu, gdy są już wszystkie przychody.']);
  });

  it('starsze miesiące 5 stycznia: pytania z listopada bez odpowiedzi, „Sprawdzone” i liczba zapytań (Z-168)', async () => {
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'));
    const dzis = async (miesiac: string) => {
      zapytania.length = 0;
      const { grupy } = await grupyDzis(miesiac);
      const link = [...host.querySelectorAll('a')].find((a) => a.textContent!.startsWith('Starsze miesiące'));
      return {
        grupy,
        wiersz: link ? [link.textContent, link.getAttribute('href')] : null,
        firmowe: zapytania.filter((z) => z.czyje === 'firmy').length,
        sprawdzone: zapytania.filter((z) => z.czyje === 'wspolne' && z.adres.includes('/biuro_miesiace?')),
      };
    };
    // Dane pokazowe mają pytania tylko z listopada, więc za listopad nie ma ani wiersza, ani dodatkowego zapytania.
    expect(await dzis(MIESIAC)).toMatchObject({ wiersz: null, sprawdzone: [] });
    // Za grudzień, póki klienci mogą odpowiedzieć: 10 pytań o przelew i auto, 2 o koszt ze zdjęcia i dalej żadnego dodatkowego zapytania.
    // Karta „Zawsze tak?” nie ma miesiąca, więc liczy się do miesiąca utworzenia (najwcześniej grudzień 2026), a nie do listopada.
    const otwarte = await dzis('2026-12');
    expect(otwarte).toMatchObject({ wiersz: ['Starsze miesiące: 12 pytań u 9 klientów, najstarsze z listopada 2026', `/biuro?miesiac=${MIESIAC}`], sprawdzone: [] });

    // Termin minął 4 stycznia: zostaje 10 pytań o przelew i auto, a opis kosztu robi biuro.
    const admin = createClient(environment!.url, environment!.serviceRoleKey, { auth: { persistSession: false } });
    const termin = await admin.from('flo_proposals').update({ expires_at: '2027-01-04T10:00:00Z' }).in('tenant_id', FIRMY_DEMO.map((f) => f.id)).eq('status', 'open');
    expect(termin.error).toBeNull();
    const poTerminie = await dzis('2026-12');
    expect(poTerminie.wiersz).toEqual(['Starsze miesiące: 10 spraw u 9 klientów, najstarsza z listopada 2026', `/biuro?miesiac=${MIESIAC}`]);
    // Firma nie dostaje dodatkowych zapytań, a „Sprawdzone” wszystkich firm to jeden odczyt (strona i pusta strona na końcu), krótszy niż 0,3 s.
    expect(poTerminie.firmowe).toBeLessThanOrEqual(otwarte.firmowe);
    expect(poTerminie.sprawdzone.length).toBeGreaterThan(0);
    expect(poTerminie.sprawdzone.length).toBeLessThanOrEqual(2);
    expect(poTerminie.sprawdzone.reduce((suma, z) => suma + z.ms, 0)).toBeLessThan(300);

    // Po kliknięciu: w listopadzie ta firma jest do decyzji. „Sprawdzone” zdejmuje jej sprawę z grudnia, a pozostałe zostają.
    const firma = FIRMY_DEMO[1]!;
    expect((await dzis(MIESIAC)).grupy.get(firma.nazwa)).toBe('Do decyzji');
    const listopad = await czytajMiesiacKlienta(firma.id, MIESIAC, new Date());
    if (!listopad.ok) throw new Error(listopad.powod);
    const pozycje = wyjatki(listopad.dane).otwarte;
    expect(pozycje).toHaveLength(1);
    const klik = await (m.sesja as SupabaseClient).rpc('biuro_sprawdz_wyjatek', { p_tenant: firma.id, p_miesiac: `${MIESIAC}-01`, p_klucz: pozycje[0]!.klucz });
    expect(klik.error).toBeNull();
    expect((await dzis('2026-12')).wiersz).toEqual(['Starsze miesiące: 9 spraw u 8 klientów, najstarsza z listopada 2026', `/biuro?miesiac=${MIESIAC}`]);
  });
});
