// @vitest-environment jsdom
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { act, useSyncExternalStore, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { zapiszKontroleJpk } from '@/lib/biuro/kontrola-jpk-zapis';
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
// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  redirect: (adres: string) => { throw new Error(`REDIRECT ${adres}`); },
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
let Nastepny: typeof import('@/app/(dashboard)/biuro/klient/nastepny/page').default;
let host: HTMLDivElement;
let root: Root;

/** Zapytania do bazy od ostatniego wyczyszczenia: wspólne (klient sesji) i firm (klient z firmą w nagłówku). */
const zapytania: { czyje: 'wspolne' | 'firmy'; adres: string; metoda: string }[] = [];
/** Odczyty Z-174, po jednym na całą listę firm: zapisy biura, zdrowotne z programu biura i dni powiązania. */
const NA_LISTE = /\/(biuro_miesiace|biuro_kwoty_wpisane|biuro_klienci)\?/;
/** Pomiar: „Dziś” bez tych odczytów, czyli z tyloma zapytaniami co przed Z-174. */
let bezOdczytowListy = false;
const liczace = (czyje: 'wspolne' | 'firmy'): typeof fetch => (adres, opcje) => {
  if (czyje === 'wspolne' && bezOdczytowListy && NA_LISTE.test(String(adres))) return Promise.resolve(Response.json([]));
  zapytania.push({ czyje, adres: adres instanceof Request ? adres.url : String(adres), metoda: opcje?.method ?? 'GET' });
  return fetch(adres, opcje);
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
    ({ default: Nastepny } = await import('@/app/(dashboard)/biuro/klient/nastepny/page'));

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

  it('„Następny gotowy klient” idzie w kolejności listy do pierwszej gotowej działalności i niczego nie zapisuje (Z-173)', async () => {
    const kolejnosc = [...(await tablica(MIESIAC, [])).zdania.keys()];
    const gotowe = new Set(GOTOWE.map((f) => f.nazwa).filter((nazwa) => ![NIEWYSLANA, WYSLANA, ZMIENIONA].some((f) => f.nazwa === nazwa)));
    for (const po of [NIEWYSLANA, GOTOWA, demo('czeka')]) {
      const nr = kolejnosc.indexOf(po.nazwa);
      const nastepna = [...kolejnosc.slice(nr + 1), ...kolejnosc.slice(0, nr)].find((nazwa) => gotowe.has(nazwa));
      zapytania.length = 0;
      const od = performance.now();
      const przejscie = Nastepny({ searchParams: Promise.resolve({ miesiac: MIESIAC, po: po.id }) });
      await expect(przejscie, po.nazwa).rejects.toThrow(`REDIRECT /biuro/klient/${FIRMY_DEMO.find((f) => f.nazwa === nastepna)!.id}?miesiac=${MIESIAC}`);
      console.info(`[Z-173] szukanie następnego gotowego: ${Math.round(performance.now() - od)} ms, ${zapytania.length} zapytań.`);
      // Funkcje bazy woła się przez POST także do odczytu, a zapis do tabeli to zawsze inna metoda niż GET i HEAD.
      expect(zapytania.filter((z) => !['GET', 'HEAD'].includes(z.metoda) && !z.adres.includes('/rpc/'))).toEqual([]);
      expect(zapytania.filter((z) => /\/rpc\/biuro_(wpisz|wycofaj|zatwierdz|wyslij|sprawdz|cofnij|oznacz)/.test(z.adres))).toEqual([]);
    }
  });

  it('„Moi” (Z-180): liczby osób sumują się do „Wszyscy”, a stany czyta się tylko dla firm z widoku', async () => {
    const zapytan = async (widok: string) => {
      zapytania.length = 0;
      await pokaz((await Dzis({ searchParams: Promise.resolve({ miesiac: MIESIAC, widok }) })) as ReactElement);
      return { firm: zapytania.filter((z) => z.czyje === 'firmy').length, tekst: host.textContent! };
    };
    const wszyscy = await zapytan('wszyscy');
    const moi = await zapytan('moi');
    expect(wszyscy.tekst).toMatch(/45 działalności: .*15 spółek/);
    // Konto pokazu prowadzi 20 firm (15 działalności i 5 spółek), a 5 nie ma osoby (4 działalności i spółka).
    expect(moi.tekst).toMatch(/19 działalności: .*6 spółek/);
    expect(moi.tekst).toContain('Klienci bez osoby prowadzącej w widoku „Moi”: 5.');
    expect(moi.firm).toBeLessThan(wszyscy.firm / 2);
    console.info(`[Z-180] zapytania firm: „Wszyscy” ${wszyscy.firm}, „Moi” ${moi.firm}.`);
    await pokaz((await Klienci({ searchParams: Promise.resolve({ miesiac: MIESIAC, widok: 'moi' }) })) as ReactElement);
    expect(host.querySelectorAll('tbody tr')).toHaveLength(25);
  });

  it('błąd kontroli JPK: listy pokazują wynik tego biura, a wyniku poprzedniego nie widzą (Z-167)', async () => {
    const admin = createClient(environment!.url, environment!.serviceRoleKey, { auth: { persistSession: false } });
    const POPRZEDNIE_BIURO = '01670167-0000-4000-8000-000000000001';
    const spolka = demo('gotowy', 'spolka');
    const bezBledu = async (zapytanie: PromiseLike<{ error: unknown }>) => expect((await zapytanie).error).toBeNull();
    const sprzatnij = async () => {
      await bezBledu(admin.from('biuro_kontrole_jpk').delete().in('tenant_id', [spolka.id, GOTOWA.id]));
      await bezBledu(admin.from('biura').delete().eq('id', POPRZEDNIE_BIURO));
    };
    await sprzatnij();
    try {
      // Spółkę sprawdza zalogowane biuro, a GOTOWĄ sprawdziło biuro, które już jej nie prowadzi. Oba wyniki mają jeden błąd.
      const liczby = { razem: 1, zgodne: 0, brakWPliku: 1, zlyMiesiac: 0, zaWczesnie: 0, niezgodneKwoty: 0, informacje: 0, doSprawdzenia: 0, wierszeDoSprawdzenia: 0 };
      expect(await zapiszKontroleJpk(m.sesja as SupabaseClient, spolka.id, MIESIAC, { ocena: { tryb: 'ocena', liczby }, fakturMiesiaca: 1, plikSha256: 'a'.repeat(64) })).toBe('zapisano');
      await bezBledu(admin.from('biura').insert([{ id: POPRZEDNIE_BIURO, nazwa: 'Poprzednie biuro testowe' }]));
      await bezBledu(admin.from('biuro_kontrole_jpk').insert([{
        biuro_id: POPRZEDNIE_BIURO, tenant_id: GOTOWA.id, miesiac: `${MIESIAC}-01`, tryb: 'ocena', faktur: 1, zgodnych: 0, bledow: 1, niezgodnych_kwot: 0,
        do_sprawdzenia: 0, informacji: 0, wierszy_do_sprawdzenia: 0, faktur_miesiaca: 1, plik_sha256: 'b'.repeat(64),
      }]));
      const { grupy } = await grupyDzis(MIESIAC);
      expect([grupy.get(spolka.nazwa), grupy.get(GOTOWA.nazwa)]).toEqual(['Do decyzji', undefined]);
      const { zdania } = await tablica(MIESIAC, []);
      expect(zdania.get(spolka.nazwa)).toMatch(/^Kontrola JPK_V7M: błędy: 1\./);
      expect(zdania.get(GOTOWA.nazwa)).toMatch(/^Niczego nie brakuje/);
    } finally {
      await sprzatnij();
    }
  });

  describe('starsze miesiące 5 stycznia (Z-168, Z-174)', () => {
    const WIERSZ = (tekst: string) => [`Starsze miesiące: ${tekst} z listopada 2026`, `/biuro?miesiac=${MIESIAC}&widok=wszyscy`];
    /**
     * Wszystkie odczyty firmy, które Z-168 dodaje albo rozszerza: zgody zamkniętych kart, koszty do przelewów i koszt z KSeF zamiast kopii.
     * Reszta zapytań jest taka sama jak przed zmianą, więc pusta lista znaczy tyle samo zapytań co przedtem (zmierzone 26.12.2026: 2177
     * i 2128 ms bez starszych spraw, 2177 i 2134 ms z dziesięcioma; w Z-117 było 2162). Jak rosną przy
     * długiej historii odpowiedzi, liczy `biuro-stan-z-jednego-miejsca.test.tsx`.
     */
    const DODATKOWE = [/\/flo_approvals\?/, /\/expenses\?.*gross_amount=in\./, /\/expenses\?select=id,issue_date,gross_amount&/];
    let admin: SupabaseClient;
    let przed: { id: string; expires_at: string; dismissed_reason: string | null }[];
    const karty = async (zmiana: { expires_at?: string; dismissed_reason?: string | null }) => {
      const { error } = await admin.from('flo_proposals').update(zmiana).in('tenant_id', FIRMY_DEMO.map((f) => f.id)).eq('status', 'open');
      if (error) throw error;
    };
    const dzis = async (miesiac: string) => {
      zapytania.length = 0;
      const od = performance.now();
      await pokaz((await Dzis(adres(miesiac))) as ReactElement);
      const ms = performance.now() - od;
      const link = [...host.querySelectorAll('a')].find((a) => a.textContent!.startsWith('Starsze miesiące'));
      const firmowe = zapytania.filter((z) => z.czyje === 'firmy').map((z) => decodeURIComponent(z.adres));
      const naListe = zapytania.filter((z) => z.czyje === 'wspolne' && NA_LISTE.test(z.adres));
      return {
        ms,
        wiersz: link ? [link.textContent, link.getAttribute('href')] : null,
        firmowe: firmowe.length,
        dodatkowe: firmowe.filter((a) => DODATKOWE.some((wzor) => wzor.test(a))),
        odczytyListy: [...new Set(naListe.map((z) => NA_LISTE.exec(z.adres)![1]!))].sort(),
        zapytanListy: naListe.length,
        // Odczyty listy ruszają, zanim skończą się odczyty firm, więc nie ustawiają się za nimi w kolejce.
        listaPoFirmach: zapytania.findIndex((z) => naListe.includes(z)) > zapytania.findLastIndex((z) => z.czyje === 'firmy'),
      };
    };

    beforeAll(async () => {
      admin = createClient(environment!.url, environment!.serviceRoleKey, { auth: { persistSession: false } });
      const { data, error } = await admin.from('flo_proposals').select('id, expires_at, dismissed_reason').in('tenant_id', FIRMY_DEMO.map((f) => f.id)).eq('status', 'open');
      if (error) throw error;
      przed = data as typeof przed;
    });
    beforeEach(() => void vi.setSystemTime(new Date('2027-01-05T12:00:00Z')));
    afterEach(async () => {
      for (const { id, ...stan } of przed) expect((await admin.from('flo_proposals').update(stan).eq('id', id)).error).toBeNull();
    });

    const TRZY_ODCZYTY = { odczytyListy: ['biuro_klienci', 'biuro_kwoty_wpisane', 'biuro_miesiace'], listaPoFirmach: false, dodatkowe: [] };
    /** Koszty z KSeF, których nikt nie opisał: po jednym albo dwa u pięciu działalności „do decyzji”. */
    const nieopisaneZKsef = async (): Promise<string[]> => {
      const { data, error } = await admin.from('expenses').select('id').in('tenant_id', FIRMY_DEMO.map((f) => f.id)).eq('source', 'ksef_inbox').eq('is_reviewed', false);
      if (error) throw error;
      return data.map((k) => k.id as string);
    };
    const opisz = async (ids: string[], is_reviewed: boolean) => expect((await admin.from('expenses').update({ is_reviewed }).in('id', ids)).error).toBeNull();

    it('koszty do opisania z listopada: 7 spraw u 5 działalności więcej, tyle samo zapytań na firmę, trzy odczyty na listę (Z-174)', async () => {
      const koszty = await nieopisaneZKsef();
      expect(koszty).toHaveLength(7);
      const bez: Awaited<ReturnType<typeof dzis>>[] = [];
      const ze: Awaited<ReturnType<typeof dzis>>[] = [];
      const jakPrzedtem: Awaited<ReturnType<typeof dzis>>[] = [];
      try {
        for (let i = 0; i < 3; i += 1) {
          await opisz(koszty, true);
          bez.push(await dzis('2026-12'));
          await opisz(koszty, false);
          ze.push(await dzis('2026-12'));
          bezOdczytowListy = true;
          jakPrzedtem.push(await dzis('2026-12'));
          bezOdczytowListy = false;
        }
      } finally {
        bezOdczytowListy = false;
        await opisz(koszty, false);
      }
      for (const b of bez) expect(b).toMatchObject({ wiersz: WIERSZ('12 pytań u 9 klientów, najstarsze'), ...TRZY_ODCZYTY });
      for (const z of ze) expect(z).toMatchObject({ wiersz: WIERSZ('19 spraw u 14 klientów, najstarsza'), ...TRZY_ODCZYTY, firmowe: bez[0]!.firmowe });
      // Każdy odczyt to strona z wierszami i pusta strona, która kończy listę.
      expect(Math.max(...[...bez, ...ze].map((p) => p.zapytanListy))).toBeLessThanOrEqual(6);
      const najkrocej = (pomiary: typeof bez) => Math.round(Math.min(...pomiary.map((p) => p.ms)));
      console.info(`[Z-174] „Dziś” za grudzień: ${najkrocej(jakPrzedtem)} ms bez odczytów listy, ${najkrocej(bez)} ms z nimi, ${najkrocej(ze)} ms z nimi i siedmioma kosztami, ${bez[0]!.firmowe} zapytań firm, ${ze[0]!.zapytanListy} zapytań listy.`);
      for (const p of jakPrzedtem) expect(p).toMatchObject({ zapytanListy: 0, firmowe: bez[0]!.firmowe });
      expect(najkrocej(ze) - najkrocej(jakPrzedtem)).toBeLessThan(300);
    });

    it('dokument, który ubył z zatwierdzonego listopada ze zdrowotną z programu biura: jedna sprawa więcej, dopóki nie wróci (Z-174)', async () => {
      const przedtem = await dzis('2026-12');
      expect(przedtem.wiersz).toEqual(WIERSZ('19 spraw u 14 klientów, najstarsza'));
      const { data, error } = await admin.from('expenses').select('id, issue_date').eq('tenant_id', ZMIENIONA.id).eq('source', 'ocr_photo').gte('issue_date', `${MIESIAC}-01`).order('id').limit(1).single();
      if (error) throw error;
      const przestaw = async (issue_date: string) => expect((await admin.from('expenses').update({ issue_date }).eq('id', data.id)).error).toBeNull();
      try {
        await przestaw('2026-10-28');
        const po = await dzis('2026-12');
        expect(po).toMatchObject({ wiersz: WIERSZ('20 spraw u 15 klientów, najstarsza'), ...TRZY_ODCZYTY, firmowe: przedtem.firmowe });
      } finally {
        await przestaw(data.issue_date as string);
      }
      expect((await dzis('2026-12')).wiersz).toEqual(przedtem.wiersz);
    });

    it('pytania, na które klienci mogą jeszcze odpowiedzieć: bez żadnego dodatkowego zapytania firmy', async () => {
      expect(await dzis(MIESIAC)).toMatchObject({ wiersz: null, ...TRZY_ODCZYTY });
      // 10 pytań o przelew i auto i 2 o koszt ze zdjęcia. Karta „Zawsze tak?” nie ma miesiąca, więc liczy się do miesiąca utworzenia
      // (najwcześniej grudzień 2026), a nie do listopada. Do 12 pytań dochodzi 7 kosztów do opisania u 5 innych firm (Z-174).
      expect(await dzis('2026-12')).toMatchObject({ wiersz: WIERSZ('19 spraw u 14 klientów, najstarsza'), ...TRZY_ODCZYTY });
    });

    it('10 spraw bez odpowiedzi: tyle samo zapytań na firmę co bez nich, a całe „Dziś” dłuższe najwyżej o 0,3 s', async () => {
      await karty({ expires_at: '2027-01-04T10:00:00Z' });
      const bez: Awaited<ReturnType<typeof dzis>>[] = [];
      const ze: Awaited<ReturnType<typeof dzis>>[] = [];
      // Na przemian, żeby chwilowe obciążenie nie trafiło tylko w jeden z pomiarów. `stale`: te same karty, ale sprawy zniknęły.
      for (let i = 0; i < 3; i += 1) {
        await karty({ dismissed_reason: 'stale' });
        bez.push(await dzis('2026-12'));
        await karty({ dismissed_reason: null });
        ze.push(await dzis('2026-12'));
      }
      // Bez pytań zostają same koszty do opisania: 7 z KSeF i 2 zdjęcia, o które klient był pytany (Z-174). Te 2 firmy mają też przelew bez odpowiedzi.
      for (const b of bez) expect(b).toMatchObject({ wiersz: WIERSZ('9 spraw u 7 klientów, najstarsza'), ...TRZY_ODCZYTY });
      for (const z of ze) expect(z).toMatchObject({ wiersz: WIERSZ('19 spraw u 14 klientów, najstarsza'), ...TRZY_ODCZYTY, firmowe: bez[0]!.firmowe });
      const najkrocej = (pomiary: typeof bez) => Math.round(Math.min(...pomiary.map((p) => p.ms)));
      console.info(`[Z-168] „Dziś” za grudzień, 45 działalności i 15 spółek: ${najkrocej(bez)} ms bez starszych spraw, ${najkrocej(ze)} ms z 10 sprawami, ${bez[0]!.firmowe} zapytań firm.`);
      expect(najkrocej(ze) - najkrocej(bez)).toBeLessThan(300);
    });

    it('po kliknięciu listopad ma tę samą sprawę, a „Sprawdzone” zdejmuje ją z grudnia', async () => {
      await karty({ expires_at: '2027-01-04T10:00:00Z' });
      const firma = FIRMY_DEMO[1]!;
      expect((await grupyDzis(MIESIAC)).grupy.get(firma.nazwa)).toBe('Do decyzji');
      const listopad = await czytajMiesiacKlienta(firma.id, MIESIAC, new Date());
      if (!listopad.ok) throw new Error(listopad.powod);
      const pozycje = wyjatki(listopad.dane).otwarte;
      expect(pozycje).toHaveLength(1);
      const { klucz } = pozycje[0]!;
      const sesja = m.sesja as SupabaseClient;
      expect((await sesja.rpc('biuro_sprawdz_wyjatek', { p_tenant: firma.id, p_miesiac: `${MIESIAC}-01`, p_klucz: klucz })).error).toBeNull();
      expect((await dzis('2026-12')).wiersz).toEqual(WIERSZ('18 spraw u 13 klientów, najstarsza'));
      expect((await sesja.rpc('biuro_cofnij_wyjatek', { p_tenant: firma.id, p_miesiac: `${MIESIAC}-01`, p_klucze: [klucz] })).error).toBeNull();
      expect((await dzis('2026-12')).wiersz).toEqual(WIERSZ('19 spraw u 14 klientów, najstarsza'));
    });
  });
});
