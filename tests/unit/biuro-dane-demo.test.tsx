// @vitest-environment jsdom
import { File as PlikNode } from 'node:buffer';
import { readFileSync } from 'node:fs';

import { act, isValidElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';
import { KONFIGURACJA_MAGAZYNU, bladMagazynu, klientMagazynu, nowyMagazyn, type Magazyn } from '../helpers/magazyn-atrapa';
import { kodujPng } from '../helpers/png-proby';

/**
 * Z-040: ekran „Dane demo”. Atrapą jest baza w pamięci (z funkcjami z 00243
 * i 00246), sesja i magazyn S3; dostęp, strona, ramki, akcja, trasa logo
 * i `czytajBiuroKlienta` są prawdziwe. Te same funkcje na prawdziwej bazie:
 * tests/rls-biuro.test.ts.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BIURO = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const FIRMA = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const STARE_LOGO = `biura/${BIURO}/logo/5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png`;
const ORIGIN = 'https://faktway.test';
const LOGO_PNG = readFileSync('docs/brand/logo/zestaw/png/faktway-logo-1200.png');

const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  magazyn: null as unknown as Magazyn,
  maMagazyn: true,
  flaga: true,
  osoba: 'u-0' as string | null,
  bladZapisu: null as { message: string } | null,
  bladBiur: null as { message: string } | null,
  refresh: vi.fn(),
}));

/** Funkcje bazy, tak jak w migracjach: zmienia tylko właściciel, czyta biuro firmy klienta. */
async function rpc(nazwa: string, p: Record<string, unknown>) {
  const biura = m.db.tables.biura!;
  const praca = m.db.tables.biuro_pracownicy!.filter((w) => w.user_id === m.osoba);
  if (nazwa === 'moje_biura') return m.bladBiur ? { data: null, error: m.bladBiur } : { data: praca.map((w) => w.biuro_id), error: null };
  if (nazwa === 'biuro_klienta') {
    const k = m.db.tables.biuro_klienci!.find((w) => w.tenant_id === p.p_tenant);
    const b = biura.find((w) => w.id === k?.biuro_id);
    return { data: b ? [{ biuro_id: b.id, nazwa: b.nazwa, logo_storage_key: b.logo_storage_key }] : [], error: null };
  }
  if (nazwa !== 'biuro_zmien_dane') throw new Error(`nieznana funkcja ${nazwa}`);
  if (m.bladZapisu) return { data: null, error: m.bladZapisu };
  if (!praca.some((w) => w.biuro_id === p.p_biuro && w.rola === 'wlasciciel')) return { data: null, error: { message: 'insufficient_role' } };
  Object.assign(biura.find((w) => w.id === p.p_biuro)!, { nazwa: p.p_nazwa, logo_storage_key: p.p_logo_storage_key });
  return { data: null, error: null };
}
const klient = () => ({
  ...fakeSupabase(m.db),
  rpc,
  auth: { getUser: async () => ({ data: { user: m.osoba ? { id: m.osoba } : null }, error: null }) },
});

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  usePathname: () => '/biuro/dane-demo',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ refresh: m.refresh, push: () => {}, prefetch: () => {}, replace: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlag: async () => m.flaga,
  getGlobalFlagForExecution: async () => m.flaga,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient(), createAdminClient: () => klient() }));
vi.mock('@/lib/supabase/auth-context', async (orig) => {
  const actual = await orig<typeof import('@/lib/supabase/auth-context')>();
  return {
    ...actual,
    requireVerifiedUser: async () => {
      if (!m.osoba) throw new actual.ActionAuthError('Niezalogowany');
      return { supabase: klient(), user: { id: m.osoba, email: null } };
    },
  };
});
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }), headers: async () => new Headers() }));
vi.mock('@/lib/dashboard-shell-data', () => ({
  assertDashboardShellAccess: async () => ({ maFirme: false }),
  getDashboardSessionUser: async () => null,
  getDashboardOrgSwitcherProps: async () => ({ memberships: [], activeName: null }),
}));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Client: () => klientMagazynu(m.magazyn),
  getR2Config: () => {
    if (!m.maMagazyn) throw new Error('R2 env config incomplete');
    return KONFIGURACJA_MAGAZYNU;
  },
}));

const { zapiszNazweDemoAction } = await import('@/app/actions/biuro-demo');
const { POST } = await import('@/app/api/biuro/dane-demo/logo/route');
const { default: DaneDemoPage } = await import('@/app/(dashboard)/biuro/dane-demo/page');
const { default: BiuroLayout } = await import('@/app/(dashboard)/biuro/layout');
const { default: DashboardLayout } = await import('@/app/(dashboard)/layout');
const { AppSidebar } = await import('@/components/dashboard/app-sidebar');
const { AppHeader } = await import('@/components/dashboard/app-header');
const { biuroDemo } = await import('@/lib/biuro/dostep');
const { czytajBiuroKlienta } = await import('@/lib/biuro/biuro-klienta');

let nr = 0;
let root: Root | null = null;
const biuro = () => m.db.tables.biura![0]!;
const pracownik = () => m.db.tables.biuro_pracownicy![0]!;
const uKlienta = () => czytajBiuroKlienta(klient() as never, FIRMA);
/** `File` z jsdom: tylko taki przyjmuje `FormData` w formularzu. Trasa działa na `File` z Node (`beforeEach`). */
const PlikPrzegladarki = File;
const plik = (bajty: Uint8Array, nazwa = 'logo.png') => new PlikPrzegladarki([new Uint8Array(bajty)], nazwa, { type: 'image/png' });

/** Ciało multipart składane ręcznie: `Request` z Node nie zna `FormData` i `File` z jsdom. */
async function wyslij(bajty: Uint8Array, naglowki: Record<string, string> = {}) {
  const g = 'granica-testu';
  const cialo = Buffer.concat([
    Buffer.from(`--${g}\r\nContent-Disposition: form-data; name="logo"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`),
    bajty,
    Buffer.from(`\r\n--${g}--\r\n`),
  ]);
  const res = await POST(new Request(`${ORIGIN}/api/biuro/dane-demo/logo`, {
    method: 'POST',
    body: new Uint8Array(cialo),
    headers: { 'content-type': `multipart/form-data; boundary=${g}`, 'content-length': String(cialo.length), origin: ORIGIN, host: 'faktway.test', ...naglowki },
  }));
  return { status: res.status, body: (await res.json()) as { success: boolean; error?: string } };
}

async function pokaz(tresc: ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(tresc));
  return host;
}

beforeEach(() => {
  nr += 1;
  // Każdy test z innym kontem: limit wgrań liczy się w pamięci procesu.
  m.osoba = `u-${nr}`;
  m.db = memoryDb({
    biura: [{ id: BIURO, nazwa: 'Biuro testowe', logo_storage_key: null, demo: true }],
    biuro_pracownicy: [
      { id: 'p-1', biuro_id: BIURO, user_id: m.osoba, rola: 'wlasciciel' },
      { id: 'p-2', biuro_id: BIURO, user_id: 'ktos-inny', rola: 'wlasciciel' },
    ],
    biuro_klienci: [{ id: 'k-1', biuro_id: BIURO, tenant_id: FIRMA }],
  });
  m.magazyn = nowyMagazyn();
  m.maMagazyn = true;
  m.flaga = true;
  m.bladZapisu = null;
  m.bladBiur = null;
  m.refresh.mockReset();
  vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'development');
  vi.stubGlobal('File', PlikNode);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dostęp: jeden warunek dla menu, strony i zapisu', () => {
  const zakladki = async () => {
    const host = await pokaz((await BiuroLayout({ children: null })) as ReactElement);
    return [...host.querySelectorAll('nav a')].map((a) => a.textContent);
  };

  /** Co ramka aplikacji podaje menu po lewej i paskowi górnemu (⌘K); co z tym robią, sprawdza biuro-ramka.test.tsx. */
  const zRamki = async () => {
    const wynik: unknown[] = [];
    const szukaj = (w: unknown): void => {
      if (Array.isArray(w)) return w.forEach(szukaj);
      if (!isValidElement<{ biuro?: { daneDemo?: boolean }; children?: unknown }>(w)) return;
      if (w.type === AppSidebar || w.type === AppHeader) wynik.push(w.props.biuro?.daneDemo);
      szukaj(w.props.children);
    };
    szukaj(await DashboardLayout({ children: null }));
    return wynik;
  };

  it('właściciel biura demo poza produkcją: menu, ⌘K, zakładka i strona', async () => {
    expect(await zRamki()).toEqual([true, true]);
    expect(await biuroDemo()).toEqual(expect.objectContaining({ id: BIURO, nazwa: 'Biuro testowe' }));
    expect(await zakladki()).toEqual(['Dziś', 'Klienci', 'Statystyki', 'Dane demo']);
    await expect(DaneDemoPage()).resolves.toBeTruthy();
  });

  it.each<[string, () => void]>([
    ['demo = false', () => { biuro().demo = false; }],
    ['rola pracownik (właścicielem jest ktoś inny)', () => { pracownik().rola = 'pracownik'; }],
    ['środowisko produkcyjne', () => { vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'production'); }],
    ['serwer bez oznaczenia środowiska', () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('NEXT_PUBLIC_APP_ENV', '');
      vi.stubEnv('APP_ENV', '');
    }],
    ['błąd odczytu ról', () => { m.db.failures['biuro_pracownicy:select'] = { code: '08006', message: 'baza' }; }],
    ['błąd odczytu biura', () => { m.db.failures['biura:select'] = { code: '08006', message: 'baza' }; }],
    ['dwa biura demo tej osoby', () => {
      m.db.tables.biura!.push({ ...biuro(), id: FIRMA });
      m.db.tables.biuro_pracownicy!.push({ ...pracownik(), id: 'p-3', biuro_id: FIRMA });
    }],
  ])('%s: bez zakładki, notFound, akcja i trasa odmawiają bez zapisu', async (_opis, ustaw) => {
    ustaw();
    expect(await biuroDemo()).toBeNull();
    expect(await zRamki()).toEqual([false, false]);
    expect(await zakladki()).toEqual(['Dziś', 'Klienci', 'Statystyki']);
    await expect(DaneDemoPage()).rejects.toThrow('NOT_FOUND');
    expect(await zapiszNazweDemoAction({ nazwa: 'Nowa nazwa' })).toEqual({ success: false, error: expect.stringContaining('niedostępny') });
    expect(await wyslij(LOGO_PNG)).toEqual({ status: 403, body: { success: false, error: expect.stringContaining('niedostępny') } });
    expect(biuro()).toMatchObject({ nazwa: 'Biuro testowe', logo_storage_key: null });
    expect(m.magazyn.wywolania).toEqual([]);
  });

  it('błąd sprawdzenia biur: notFound i odmowa, a nie strona błędu', async () => {
    m.bladBiur = { message: 'baza' };
    await expect(DaneDemoPage()).rejects.toThrow('NOT_FOUND');
    expect(await zapiszNazweDemoAction({ nazwa: 'Nowa nazwa' })).toMatchObject({ success: false });
    expect((await wyslij(LOGO_PNG)).status).toBe(403);
  });

  it('wyłączona flaga i brak sesji: odmowa', async () => {
    m.flaga = false;
    await expect(DaneDemoPage()).rejects.toThrow('NOT_FOUND');
    expect(await zapiszNazweDemoAction({ nazwa: 'Nowa nazwa' })).toMatchObject({ success: false });
    m.flaga = true;
    m.osoba = null;
    expect(await zapiszNazweDemoAction({ nazwa: 'Nowa nazwa' })).toEqual({ success: false, error: 'Niezalogowany' });
    expect((await wyslij(LOGO_PNG)).status).toBe(403);
    expect(biuro().nazwa).toBe('Biuro testowe');
  });
});

describe('zapis nazwy', () => {
  it('nową nazwę bez spacji na końcach oddaje czytajBiuroKlienta, a logo zostaje', async () => {
    biuro().logo_storage_key = STARE_LOGO;
    expect(await zapiszNazweDemoAction({ nazwa: '  Nowa nazwa ' })).toEqual({ success: true });
    expect(await uKlienta()).toEqual({ biuroId: BIURO, nazwa: 'Nowa nazwa', logoKlucz: STARE_LOGO });
  });

  it.each([
    ['pusta', '   ', 'Wpisz nazwę biura.'],
    ['za krótka', 'A', 'od 2 do 60'],
    ['za długa', 'a'.repeat(61), 'od 2 do 60'],
    ['ze znakiem sterującym', 'Biuro\nTestowe', 'niedozwolone znaki'],
    ['z odwróceniem kierunku pisma', 'Biuro \u202Eabc', 'niedozwolone znaki'],
    ['bez litery i cyfry', '---', 'literę albo cyfrę'],
  ])('%s: komunikat i bez zapisu', async (_opis, nazwa, komunikat) => {
    expect(await zapiszNazweDemoAction({ nazwa })).toEqual({ success: false, error: expect.stringContaining(komunikat) });
    expect(biuro().nazwa).toBe('Biuro testowe');
  });

  it('60 znaków przechodzi, a znacznik HTML zapisuje się i wyświetla jako zwykły tekst', async () => {
    expect(await zapiszNazweDemoAction({ nazwa: 'a'.repeat(60) })).toEqual({ success: true });
    expect(await zapiszNazweDemoAction({ nazwa: '<b>Biuro</b>' })).toEqual({ success: true });
    expect((await uKlienta())!.nazwa).toBe('<b>Biuro</b>');
    const host = await pokaz((await DaneDemoPage()) as ReactElement);
    expect(host.querySelector<HTMLInputElement>('#demo-nazwa')!.value).toBe('<b>Biuro</b>');
    expect(host.querySelector('b')).toBeNull();
  });

  it('błąd bazy: komunikat bez szczegółów', async () => {
    m.bladZapisu = { message: 'tajne szczegóły' };
    expect(await zapiszNazweDemoAction({ nazwa: 'Nowa nazwa' })).toEqual({ success: false, error: expect.stringContaining('Nie udało się zapisać nazwy') });
  });
});

describe('zapis logo', () => {
  it('klucz w katalogu biura, plik w magazynie, nazwa bez zmian, podgląd na stronie', async () => {
    expect(await wyslij(LOGO_PNG)).toEqual({ status: 200, body: { success: true } });
    const odczyt = (await uKlienta())!;
    expect(odczyt.nazwa).toBe('Biuro testowe');
    expect(odczyt.logoKlucz).toMatch(new RegExp(`^biura/${BIURO}/logo/[0-9a-f-]{36}\\.png$`));
    expect(m.magazyn.obiekty.get(odczyt.logoKlucz!)).toMatchObject({ contentType: 'image/png', metadata: { 'biuro-id': BIURO } });
    const host = await pokaz((await DaneDemoPage()) as ReactElement);
    expect(host.querySelector('img')!.src).toMatch(/^data:image\/png;base64,.{100}/);
  });

  it('JPG zapisuje się z rozszerzeniem i typem JPEG', async () => {
    expect((await wyslij(readFileSync('public/marketing/hero.jpg'))).status).toBe(200);
    const klucz = biuro().logo_storage_key as string;
    expect(klucz).toMatch(/\.jpg$/);
    expect(m.magazyn.obiekty.get(klucz)).toMatchObject({ contentType: 'image/jpeg' });
  });

  it('utrata dostępu w trakcie wysyłania pliku: odmowa, logo bez zmian', async () => {
    m.magazyn.przed = () => { biuro().demo = false; };
    expect((await wyslij(LOGO_PNG)).status).toBe(403);
    expect(biuro().logo_storage_key).toBeNull();
  });

  it('awarie serwera nie zużywają limitu wgrań', async () => {
    const male = kodujPng({ width: 32, height: 32, colorType: 2, bitDepth: 8, probki: () => [1, 2, 3] });
    m.maMagazyn = false;
    for (let i = 0; i < 6; i++) expect((await wyslij(male)).status).toBe(503);
    m.maMagazyn = true;
    m.magazyn.awarie.set('PUT', bladMagazynu());
    for (let i = 0; i < 6; i++) expect((await wyslij(male)).status).toBe(500);
    m.magazyn.awarie.clear();
    expect((await wyslij(male)).status).toBe(200);
  });

  it('nazwa zmieniona w trakcie wysyłania pliku zostaje', async () => {
    m.magazyn.przed = () => { biuro().nazwa = 'Zmieniona w drugiej karcie'; };
    expect((await wyslij(LOGO_PNG)).status).toBe(200);
    expect(biuro().nazwa).toBe('Zmieniona w drugiej karcie');
    expect(biuro().logo_storage_key).not.toBeNull();
  });

  it('awaria magazynu, błąd bazy i obca strona: odmowa, poprzednie logo zostaje', async () => {
    biuro().logo_storage_key = STARE_LOGO;
    m.magazyn.awarie.set('PUT', bladMagazynu());
    expect((await wyslij(LOGO_PNG)).status).toBe(500);
    m.magazyn.awarie.clear();
    m.bladZapisu = { message: 'baza' };
    expect((await wyslij(LOGO_PNG)).status).toBe(500);
    m.bladZapisu = null;
    expect((await wyslij(LOGO_PNG, { origin: 'https://obca.test' })).status).toBe(403);
    expect(biuro().logo_storage_key).toBe(STARE_LOGO);
  });
});

describe('formularz: odmowa przy logo nie cofa nazwy', () => {
  const ustaw = (el: HTMLInputElement, wartosc: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, wartosc);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };

  async function zapisz(nazwa: string, logo: File | null) {
    const bajty = logo ? Buffer.from(await new Response(await czytajPlik(logo)).arrayBuffer()) : null;
    vi.stubGlobal('fetch', vi.fn(async (adres: string) => {
      expect(adres).toBe('/api/biuro/dane-demo/logo');
      const { status, body } = await wyslij(bajty!);
      return new Response(JSON.stringify(body), { status });
    }));
    const host = await pokaz((await DaneDemoPage()) as ReactElement);
    await act(async () => {
      ustaw(host.querySelector<HTMLInputElement>('#demo-nazwa')!, nazwa);
      if (logo) {
        const pole = host.querySelector<HTMLInputElement>('#demo-logo')!;
        Object.defineProperty(pole, 'files', { value: [logo], configurable: true });
        pole.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
      expect(host.querySelector('[role="status"]')!.textContent || host.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    }, { timeout: 5_000 });
    return { stan: host.querySelector('[role="status"]')!.textContent, blad: host.querySelector('[role="alert"]')?.textContent ?? null };
  }
  const czytajPlik = (f: File) => new Promise<ArrayBuffer>((gotowe) => {
    const r = new FileReader();
    r.onload = () => gotowe(r.result as ArrayBuffer);
    r.readAsArrayBuffer(f);
  });

  it('nazwa i dobre logo', async () => {
    expect(await zapisz('Nowa nazwa', plik(LOGO_PNG))).toEqual({ stan: 'Nazwa i logo zapisane.', blad: null });
    expect(await uKlienta()).toMatchObject({ nazwa: 'Nowa nazwa', logoKlucz: expect.stringContaining(`biura/${BIURO}/logo/`) });
    expect(m.refresh).toHaveBeenCalledOnce();
  });

  it('sama nazwa działa bez magazynu plików', async () => {
    m.maMagazyn = false;
    expect(await zapisz('Nowa nazwa', null)).toEqual({ stan: 'Nazwa zapisana.', blad: null });
    expect((await uKlienta())!.nazwa).toBe('Nowa nazwa');
  });

  it.each<[string, () => File, string]>([
    ['plik, który nie jest obrazem', () => plik(Buffer.from('to nie obraz')), 'To nie jest plik PNG ani JPEG.'],
    ['za duży plik', () => plik(Buffer.alloc(2_000_001)), 'najwyżej 2 MB'],
    ['brak magazynu', () => { m.maMagazyn = false; return plik(LOGO_PNG); }, 'nie ma magazynu plików'],
  ])('%s: własny komunikat, nazwa zapisana', async (_opis, logo, komunikat) => {
    expect(await zapisz('Nowa nazwa', logo())).toEqual({ stan: 'Nazwa zapisana.', blad: expect.stringContaining(komunikat) });
    expect(await uKlienta()).toEqual({ biuroId: BIURO, nazwa: 'Nowa nazwa', logoKlucz: null });
  });

  it('za duży plik odrzuca też sama trasa', async () => {
    const { status, body } = await wyslij(Buffer.alloc(2_000_001));
    expect(status).toBe(413);
    expect(body.error).toContain('najwyżej 2 MB');
    expect(m.magazyn.wywolania).toEqual([]);
  });

  it('zła nazwa: komunikat przy polu, logo nie jest wysyłane', async () => {
    expect(await zapisz('A', plik(LOGO_PNG))).toEqual({ stan: '', blad: expect.stringContaining('od 2 do 60') });
    expect(biuro() as Row).toMatchObject({ nazwa: 'Biuro testowe', logo_storage_key: null });
  });
});
