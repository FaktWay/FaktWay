// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BRAK_PRZY_ETACIE, UWAGA_ZDROWOTNEJ, UWAGA_ZUS } from '@/lib/biuro/kwoty-miesiaca';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { NIE_WIEM } from '@/lib/flo/functions/pytanie-klienta';
import { terminyNa } from '@/lib/ksiegowosc/parametry';
import { NAZWY_FORM } from '@/lib/ksiegowosc/profil';
import { ActionAuthError } from '@/lib/supabase/auth-context';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { dane, id, kontrola, ok, powiazanie, SKLADKI, WYNIK_RYCZALTU, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-031: „Miesiąc klienta” od wierszy bazy do ekranu. Atrapą jest baza, wynik modułu
 * księgowości, nawigacja i przełączenie firmy; strona, dostęp, odczyt, lista kontrolna,
 * wyjątki, kwoty, akcja „Sprawdzone” i klient z nagłówkiem firmy są prawdziwe.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
})) as typeof window.matchMedia;

const m = vi.hoisted(() => ({
  flaga: true,
  /** `null`: odczyt wyłącznika się nie udał. `prawdziwy`: `czyKsiegowoscWlaczona` bez atrapy, z obiema flagami z bazy. */
  modul: true as boolean | null | 'prawdziwy',
  /** Odpowiedź akcji zapisu aut nie wraca do przeglądarki. */
  brakOdpowiedzi: false,
  baza: null as unknown,
  naglowki: [] as (string | undefined)[],
  ustawCiasteczko: vi.fn(),
  przelacz: vi.fn(),
  zapisz: vi.fn(),
  policzone: vi.fn(),
  sesja: vi.fn(),
  push: vi.fn(),
  blad: vi.fn(),
  revalidate: vi.fn(),
  tenMiesiac: vi.fn(),
  dziennik: vi.fn(),
  sentry: vi.fn(),
  podsumuj: vi.fn(),
  wyslij: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ push: m.push, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ getAll: () => [], get: () => undefined, set: m.ustawCiasteczko, delete: m.ustawCiasteczko }),
}));
vi.mock('@supabase/ssr', () => ({
  createServerClient: (_url: string, _klucz: string, opcje: { global?: { headers?: Record<string, string> } }) => {
    m.naglowki.push(opcje.global?.headers?.['x-active-org']);
    return m.baza;
  },
}));
// Drogę wysłania od bazy do wyniku sprawdza `biuro-wysylka.test.ts`; tu chodzi o okno na tej stronie.
vi.mock('@/app/actions/biuro-wysylka', () => ({ podsumujWysylkeAction: m.podsumuj, wyslijKwotyAction: m.wyslij }));
vi.mock('@/app/actions/biuro-miesiac', async (orig) => {
  const prawdziwe = await orig<typeof import('@/app/actions/biuro-miesiac')>();
  return { ...prawdziwe, zapiszAutaAction: async (...a: Parameters<typeof prawdziwe.zapiszAutaAction>) => {
    if (m.brakOdpowiedzi) throw new TypeError('Failed to fetch');
    return prawdziwe.zapiszAutaAction(...a);
  } };
});
vi.mock('sonner', () => ({ toast: { error: m.blad, success: () => {} } }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: m.przelacz }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({ ...(await orig<object>()), getGlobalFlag: async () => m.flaga }));
// Policzone kwoty (00296) zapisuje tylko klient serwera: ten sam zapis klientem z sesji trafiłby do `m.baza` i test by go nie zobaczył.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const baza = m.baza as { from: (tabela: string) => unknown };
    return { ...baza, from: (tabela: string) => (tabela === 'biuro_kwoty_policzone' ? { insert: m.policzone } : baza.from(tabela)) };
  },
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/audit/log', () => ({ logAuditWithResult: m.dziennik }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => {
  const prawdziwy = await orig<typeof import('@/lib/ksiegowosc/wylacznik')>();
  return { ...prawdziwy, czyKsiegowoscWlaczona: async (...a: Parameters<typeof prawdziwy.czyKsiegowoscWlaczona>) => {
    if (m.modul === 'prawdziwy') return prawdziwy.czyKsiegowoscWlaczona(...a);
    if (m.modul === null) throw new Error('awaria wyłącznika');
    return { wlaczony: m.modul };
  } };
});
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: m.sesja,
  requireUserAndActiveOrg: async () => ({ supabase: m.baza, user: { id: id(2) }, tenantId: id(1), role: 'accountant' }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: vi.fn() }));

const { BEZ_KONTA } = await import('@/app/(dashboard)/biuro/_components/co-ma-klient');
const { default: MiesiacKlientaPage } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { cofnijWyjatekAction, sprawdzWyjatekAction, wpiszKwoteBiuraAction, wycofajKwoteBiuraAction, zapiszAutaAction, zatwierdzMiesiacAction } = await import('@/app/actions/biuro-miesiac');
const { czytajMiesiacKlienta } = await import('@/lib/biuro/miesiac-klienta-dane');
const { BRAK_PO_ZASILKU, kwotyDoZapisu, przeszkody, skrotMiesiaca } = await import('@/lib/biuro/zatwierdzenie');
const { reviewExpenseAction } = await import('@/app/actions/expenses');
const { odpowiedziKlientaAction } = await import('@/app/actions/biuro-odpowiedzi');

const T = id(1);
/** Jeszcze 9 listopada w UTC, w Warszawie już 10. */
const WYGASL_O = '2026-11-09T23:30:00+00:00';
const DZIEN_WYGASNIECIA = '10 listopada 2026';

type Rodzaj = BiuroStanMiesiacaRow['rodzaj'];
const stan = (o: Partial<BiuroStanMiesiacaRow>): BiuroStanMiesiacaRow => ({
  tenant_id: T, nazwa: 'Klient Testowy', nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null,
  starsze_pytania: 0, najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 0, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null,
  dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null, ...o,
});
const koszt = (n: number, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, issue_date: '2026-11-10', seller_name: `Dostawca ${n}`, seller_nip: '5252241585', gross_amount: '123.00', is_reviewed: false,
  source: 'manual', ksef_invoice_id: null, ocr_extracted_data: null, faktura: null, created_at: '2026-11-10T10:00:00Z', ...o,
});
const profil = (o: Row = {}): Row => ({ id: id(50), tenant_id: T, valid_from: '2026-01-01', forma: 'liniowy', ...o });

interface Ustawienia {
  rodzaj?: Rodzaj;
  tabele?: MemoryTables;
  wygaslO?: string | null;
  /** `ksef_podlaczony` z tablicy; domyślnie według certyfikatu. */
  ksef?: boolean;
  biura?: string[];
  /** Firmy, które oddaje `moi_klienci_biura` (z aktywnym membership). */
  klienci?: string[];
  pada?: string[];
  /** Ktoś spoza biura ma dostęp do firmy (`biuro_firmy_z_odbiorca`, 00273). */
  klientMaKonto?: boolean;
  /** Wiersze `biuro_osoby` (00300); domyślnie biuro bez podziału klientów. */
  osoby?: Row[];
}

function ustawBaze({ rodzaj = 'dzialalnosc', tabele = {}, wygaslO = null, ksef = wygaslO === null, biura = ['biuro-1'], klienci = [T], pada = [], klientMaKonto = true, osoby = [] }: Ustawienia = {}) {
  const pamiec = memoryClient({
    tax_profiles: [profil()],
    biuro_klienci: [powiazanie(id(3))],
    ...tabele,
  }, { maxRows: 1000 });
  const awaria = { data: null, error: { message: 'awaria' } };
  const padnij = () => {
    const q: Record<string, unknown> = new Proxy({}, { get: (_c, k) => (k === 'then' ? (tak: (w: unknown) => unknown) => Promise.resolve(awaria).then(tak) : () => q) });
    return q;
  };
  const lista = (wiersze: Row[]) => memoryClient({ wiersze }).from('wiersze').select();
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(2) } }, error: null }) },
    rpc: (nazwa: string, argumenty?: Row) => {
      if (pada.includes(nazwa)) return padnij();
      if (nazwa === 'moje_biura') return Promise.resolve({ data: biura, error: null });
      if (nazwa === 'moi_klienci_biura') return lista(klienci.map((tenant_id) => ({ tenant_id, biuro_id: id(3), rodzaj })));
      if (nazwa === 'biuro_stan_miesiaca') return Promise.resolve({ data: [stan({ tenant_id: id(77), nazwa: 'Inny klient' }), stan({ rodzaj, ksef_podlaczony: ksef, ksef_certyfikat_wygasl_o: wygaslO })], error: null });
      if (nazwa === 'biuro_osoby') return Promise.resolve({ data: osoby, error: null });
      if (nazwa === 'biuro_firmy_z_odbiorca') return Promise.resolve({ data: klientMaKonto ? argumenty!.p_tenants : [], error: null });
      if (nazwa === 'bank_operations') {
        return Promise.resolve({ data: { pending: [], decided: [], accounts: [], pending_total: 0, confirmed_total: 0, skipped_total: 0 }, error: null });
      }
      return m.zapisz(nazwa, argumenty);
    },
    from: (tabela: string) => {
      if (pada.includes(tabela)) return padnij();
      const q = pamiec.from(tabela) as unknown as Record<string, unknown>;
      q.returns = () => q;
      // Wzorca LIKE po miesiącu numeru KSeF atrapa nie zna; ten filtr sprawdza `biuro-kontrola-jpk-dane.test.ts`.
      q.like = () => q;
      const or = q.or as (warunek: string) => unknown;
      q.or = (warunek: string) => (warunek.includes('.like.') ? q : or(warunek));
      return q;
    },
  };
}

let host: HTMLDivElement;
let root: Root;

const strona = (tenantId = T, miesiac = '2026-11') =>
  MiesiacKlientaPage({ params: Promise.resolve({ tenantId }), searchParams: Promise.resolve({ miesiac }) });
async function otworz(u: Ustawienia = {}) {
  ustawBaze(u);
  const element = await strona();
  await act(async () => root.render(element));
}
const tekst = () => host.textContent ?? '';
const sekcja = (naglowek: string) =>
  [...host.querySelectorAll('section')].find((s) => s.querySelector('h2')?.textContent?.startsWith(naglowek)) ?? null;
const przycisk = (nazwa: string, w: ParentNode = host) =>
  [...w.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').startsWith(nazwa)) ?? null;
const wyjatkiNaEkranie = () => [...(sekcja('Do obejrzenia')?.querySelectorAll('li') ?? [])];
const kliknij = (b: HTMLElement | null) => act(async () => b!.click());

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const atrapa of [m.ustawCiasteczko, m.przelacz, m.zapisz, m.push, m.blad, m.revalidate, m.sentry]) atrapa.mockReset();
  m.flaga = true;
  m.modul = true;
  m.brakOdpowiedzi = false;
  m.naglowki = [];
  m.przelacz.mockResolvedValue({ success: true });
  m.dziennik.mockReset().mockResolvedValue(true);
  m.zapisz.mockResolvedValue({ data: null, error: null });
  m.policzone.mockReset().mockResolvedValue({ error: null });
  m.sesja.mockReset().mockImplementation(async () => ({ supabase: m.baza, user: { id: id(2), email: null } }));
  m.tenMiesiac.mockReset().mockResolvedValue(wyliczenie());
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('kto prowadzi klienta (Z-180)', () => {
  const osoba = (nr: number, nazwa: string, z: Row = {}): Row => ({ biuro_id: id(3), user_id: id(nr), nazwa, rola: 'pracownik', ja: false, widok: null, firmy: [], ...z });
  const ja = (z: Row = {}) => osoba(2, 'Anna Nowak', { ja: true, ...z });
  const czesc = () => host.querySelector<HTMLElement>('[aria-label="Kto prowadzi klienta"]');
  const przyciski = () => [...czesc()!.querySelectorAll('button')].map((b) => b.textContent);
  const zapisane = (wynik: string, kto: string | null) => m.zapisz.mockResolvedValue({ data: [{ tenant_id: T, wynik, osoba: kto }], error: null });

  it('biuro z jedną osobą nie ma tej części', async () => {
    await otworz({ osoby: [ja()] });
    expect(czesc()).toBeNull();
    expect(tekst()).not.toMatch(/osoby prowadzącej|Prowadzi:/);
  });

  it('pracownik bierze klienta bez osoby i oddaje swojego, a przy cudzym nie ma przycisku', async () => {
    zapisane('zapisano', id(2));
    await otworz({ osoby: [ja(), osoba(5, 'Piotr Lis')] });
    expect(czesc()!.textContent).toContain('Bez osoby prowadzącej');
    await kliknij(przycisk('Biorę', czesc()!));
    expect(m.zapisz).toHaveBeenCalledExactlyOnceWith('biuro_przypisz_osobe', { p_firmy: [T], p_zastane: [null], p_osoba: id(2) });

    await otworz({ osoby: [ja({ firmy: [T] }), osoba(5, 'Piotr Lis')] });
    expect([czesc()!.textContent, przyciski()]).toEqual([expect.stringContaining('Prowadzi: Ty'), ['Oddaję']]);

    await otworz({ osoby: [ja(), osoba(5, 'Piotr Lis', { firmy: [T] })] });
    expect(czesc()!.textContent).toContain('Prowadzi: Piotr Lis');
    // Ktoś inny już prowadzi, a pracownik nie przejmuje.
    expect(przyciski()).toEqual([]);
  });

  it('druga osoba, która kliknęła „Biorę”, czyta, kto prowadzi', async () => {
    zapisane('zajete', id(5));
    await otworz({ osoby: [ja(), osoba(5, 'Piotr Lis')] });
    await kliknij(przycisk('Biorę', czesc()!));
    expect(czesc()!.querySelector('[role="status"]')!.textContent).toMatch(/^Bez zmian, bo prowadzi już ktoś inny: .+ \(Piotr Lis\)\.$/);
  });

  it('właściciel biura wybiera osobę także przy kliencie, którego ktoś prowadzi', async () => {
    await otworz({ osoby: [ja({ rola: 'wlasciciel' }), osoba(5, 'Piotr Lis', { firmy: [T] })] });
    expect(przyciski()).toEqual(['Przypisz osobę']);
  });
});

describe('dostęp', () => {
  it.each<[string, Ustawienia, boolean]>([
    ['wyłączona flaga', {}, false],
    ['osoba, która nie pracuje w biurze', { biura: [] }, true],
    // Obu przypadków `moi_klienci_biura` nie oddaje (00244): na bazie sprawdza to rls-biuro-miesiac-klienta.test.ts.
    ['firma spoza biura', { klienci: [id(77)] }, true],
    ['firma biura bez membership tej osoby', { klienci: [] }, true],
  ])('%s: nie znaleziono strony i żadnych kwot', async (_opis, u, flaga) => {
    m.flaga = flaga;
    ustawBaze(u);
    await expect(strona()).rejects.toThrow('NOT_FOUND');
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });

  it('adres, który nie jest identyfikatorem firmy: nie znaleziono', async () => {
    ustawBaze();
    await expect(strona('nie-uuid')).rejects.toThrow('NOT_FOUND');
  });

  it('błąd listy klientów to komunikat z ponowieniem, a nie „nie znaleziono”', async () => {
    await otworz({ pada: ['moi_klienci_biura'] });
    expect(tekst()).toContain('Nie udało się wczytać miesiąca klienta');
    expect(przycisk('Spróbuj ponownie')).not.toBeNull();
  });

  it('otwarcie strony nie zmienia ciasteczka aktywnej firmy: firma idzie tylko w nagłówku', async () => {
    await otworz({ tabele: { expenses: [koszt(10)] } });
    expect(m.naglowki).toContain(T);
    expect(m.ustawCiasteczko).not.toHaveBeenCalled();
    expect(m.przelacz).not.toHaveBeenCalled();
  });
});

describe('nagłówek', () => {
  it('nazwa firmy, forma opodatkowania i miesiąc', async () => {
    await otworz();
    expect(host.querySelector('h1')?.textContent).toBe('Klient Testowy');
    expect(tekst()).toContain(`${NAZWY_FORM.liniowy}, listopad 2026`);
  });

  it.each<[string, Ustawienia, string]>([
    ['bez ustawień podatkowych', { tabele: { tax_profiles: [] } }, 'Forma opodatkowania nieustawiona, listopad 2026'],
    ['błąd odczytu ustawień', { pada: ['tax_profiles'] }, 'Nie udało się odczytać formy opodatkowania, listopad 2026'],
    ['spółka', { rodzaj: 'spolka' }, 'Spółka, listopad 2026'],
  ])('%s', async (_opis, u, zdanie) => {
    await otworz(u);
    expect(tekst()).toContain(zdanie);
  });

  it('nieudany odczyt wyłącznika modułu mówi o błędzie, a nie „Działalność” (Z-144)', async () => {
    m.modul = null;
    await otworz();
    expect(host.querySelector('h1 + p')!.textContent).toBe('Nie udało się odczytać formy opodatkowania, listopad 2026');
  });
});

it('wyłączony moduł księgowości: „Działalność” zamiast formy opodatkowania (Z-144), bez kwot', async () => {
  m.modul = false;
  await otworz();
  expect(host.querySelector('h1 + p')!.textContent).toBe('Działalność, listopad 2026');
  expect(tekst()).not.toContain('moduł księgowości');
  expect(tekst()).not.toContain('Podatek liniowy');
  expect(sekcja('Kwoty')!.textContent).not.toMatch(/\d,\d\d\s?zł/);
  expect(m.tenMiesiac).not.toHaveBeenCalled();
});

describe.each<Rodzaj>(['dzialalnosc', 'spolka'])('certyfikat KSeF, %s', (rodzaj) => {
  it('wygasły: od kiedy faktury nie spływają, skutek dla miesiąca i kto wgrywa nowy', async () => {
    await otworz({ rodzaj, wygaslO: WYGASL_O });
    const ostrzezenie = host.querySelector('[data-certyfikat]')?.textContent ?? '';
    expect(ostrzezenie).toContain(`Od ${DZIEN_WYGASNIECIA} faktury z KSeF nie spływają`);
    expect(ostrzezenie).toContain('może być przez to niepełny');
    expect(ostrzezenie).toContain('wgrywa właściciel firmy');
  });

  it('ważny albo bez daty: baza nie podaje daty wygaśnięcia (00254), więc ostrzeżenia nie ma', async () => {
    await otworz({ rodzaj });
    expect(host.querySelector('[data-certyfikat]')).toBeNull();
    expect(tekst()).not.toContain('certyfikat');
  });

  it('błąd odczytu mówi, że nie wiadomo, czy certyfikat jest ważny', async () => {
    await otworz({ rodzaj, wygaslO: WYGASL_O, pada: ['biuro_stan_miesiaca'] });
    expect(host.querySelector('[data-certyfikat]')?.textContent).toContain('Nie wiemy, czy certyfikat KSeF klienta jest ważny');
  });
});

describe('wyjątki', () => {
  const dwa: Ustawienia = { tabele: { expenses: [koszt(10), koszt(11, { gross_amount: '50.00' })] } };
  const klucz = `koszt:${id(10)}:12300`;

  it('dwa wyjątki z powodami; „Sprawdzone” usuwa wyjątek dopiero po odpowiedzi serwera', async () => {
    let odpowiedz: (w: unknown) => void = () => {};
    m.zapisz.mockReturnValue(new Promise((tak) => (odpowiedz = tak)));
    await otworz(dwa);
    expect(wyjatkiNaEkranie().map((w) => w.querySelector('p')?.textContent)).toEqual([
      'Koszt do opisania: Dostawca 10', 'Koszt do opisania: Dostawca 11',
    ]);
    expect(wyjatkiNaEkranie()[0]!.textContent).toContain('Koszt 123,00 zł brutto z 10.11.2026 nie jest opisany.');
    expect(wyjatkiNaEkranie()[1]!.textContent).toContain('Koszt 50,00 zł brutto z 10.11.2026 nie jest opisany.');

    await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
    expect(m.zapisz).toHaveBeenCalledExactlyOnceWith('biuro_sprawdz_wyjatek', { p_tenant: T, p_miesiac: '2026-11-01', p_klucz: klucz });
    expect(wyjatkiNaEkranie()).toHaveLength(2);

    await act(async () => odpowiedz({ data: null, error: null }));
    expect(wyjatkiNaEkranie().map((w) => w.querySelector('p')?.textContent)).toEqual(['Koszt do opisania: Dostawca 11']);
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);

    // Druga połowa dwukliku trafia w wyjątek, który wskoczył na to miejsce.
    await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
    expect(m.zapisz).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1_000);
    await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
    expect(wyjatkiNaEkranie()).toHaveLength(0);
    expect(sekcja('Do obejrzenia')?.textContent).toContain('Nie ma nic do obejrzenia');
  });

  it('Z-106: zakup powyżej 10 000 zł nie ma „Sprawdzone”, tylko „Otwórz dokument”, bo zamyka go decyzja przy koszcie', async () => {
    vi.setSystemTime(new Date('2027-02-10T12:00:00Z'));
    ustawBaze({
      tabele: {
        expenses: [koszt(10, {
          issue_date: '2027-01-12', is_reviewed: true, is_deductible: true, net_amount: '12000.00', vat_amount: '2760.00', gross_amount: '14760.00',
          vat_deductible_amount: '2760.00', document_type: 'invoice', kpir_column: 'col_13', category_label: null,
        })],
      },
    });
    const element = await strona(T, '2027-01');
    await act(async () => root.render(element));
    const [wiersz] = wyjatkiNaEkranie();
    expect(wiersz!.textContent).toContain('Czeka na decyzję: Dostawca 10');
    expect(przycisk('Sprawdzone', wiersz)).toBeNull();
    expect(przycisk('Otwórz dokument', wiersz)).not.toBeNull();
  });

  it.each<[string, () => void, string]>([
    ['odmowa bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } }), 'Nie masz już dostępu do tej firmy. Odśwież stronę.'],
    ['awaria bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { message: 'awaria' } }), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
    ['brak drugiego składnika', () => m.sesja.mockRejectedValue(new ActionAuthError('Wymagana weryfikacja dwuetapowa')), 'Wymagana weryfikacja dwuetapowa'],
  ])('%s zostawia wyjątek na liście z komunikatem', async (_opis, ustaw, komunikat) => {
    await otworz(dwa);
    ustaw();
    await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
    expect(wyjatkiNaEkranie()).toHaveLength(2);
    expect(m.blad).toHaveBeenCalledExactlyOnceWith(komunikat);
    expect(m.revalidate).not.toHaveBeenCalled();
  });

  it('sprawdzony wcześniej nie wraca, a błąd odczytu nie wygląda jak pusta lista', async () => {
    await otworz({ tabele: { ...dwa.tabele, biuro_miesiace: [{ ...zapis(), tenant_id: T, sprawdzone_wyjatki: [klucz] }] } });
    expect(wyjatkiNaEkranie()).toHaveLength(1);
    await otworz({ pada: ['expenses'] });
    expect(sekcja('Do obejrzenia')?.textContent).toContain('Nie udało się odczytać kosztów.');
    expect(tekst()).not.toContain('Nie ma nic do obejrzenia');
  });

  it('dokument otwiera się po przełączeniu firmy przyciskiem, nie linkiem', async () => {
    await otworz(dwa);
    expect(host.querySelector('a[href^="/expenses"]')).toBeNull();
    await kliknij(przycisk('Otwórz dokument', wyjatkiNaEkranie()[0]));
    expect(m.przelacz).toHaveBeenCalledExactlyOnceWith(T);
    expect(m.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${id(10)}?miesiac=2026-11`);
  });

  it.each([
    ['firma nie jest identyfikatorem', { tenantId: 'x' }],
    ['przyszły miesiąc', { miesiac: '2027-01' }],
    ['pusty klucz', { klucz: ' ' }],
    ['klucz dłuższy, niż przyjmuje baza', { klucz: 'k'.repeat(201) }],
  ])('akcja nie woła bazy: %s', async (_opis, zmiana) => {
    ustawBaze();
    expect(await sprawdzWyjatekAction({ tenantId: T, miesiac: '2026-11', klucz, ...zmiana })).toEqual({ success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' });
    m.flaga = false;
    expect((await sprawdzWyjatekAction({ tenantId: T, miesiac: '2026-11', klucz })).success).toBe(false);
    expect(m.zapisz).not.toHaveBeenCalled();
  });
});

/** Klient odpowiedział „Nie wiem, zapytaj biuro” o koszt 10. */
function odpowiedzNieWiem(): MemoryTables {
  const zamkniete = '2026-12-02T10:00:00Z';
  const pytanie = { id: id(40), tenant_id: T, kind: 'expense.vehicle', status: 'done', payload: { expenseId: id(10) }, title: 'Co kupiono?', created_at: '2026-12-01T10:00:00Z', expires_at: '2027-01-05T10:00:00Z', executed_at: zamkniete };
  const zgoda = { id: id(41), tenant_id: T, proposal_id: id(40), user_id: id(5), consumed_at: zamkniete, snapshot: { input: { value: NIE_WIEM.id }, payload: { odpowiedzi: [{ id: 'prywatne', label: 'Prywatne' }, { id: 'firmowe', label: 'Firmowe' }, NIE_WIEM] } } };
  return { flo_proposals: [pytanie], flo_approvals: [zgoda] };
}

describe('„Sprawdzone” i „Cofnij” (Z-147)', () => {
  const KLUCZ = `koszt:${id(10)}:12300`;
  const czesc = () => host.querySelector<HTMLDetailsElement>('details[data-czesc="sprawdzone"]');
  const sprawdzone = () => [...(czesc()?.querySelectorAll('li') ?? [])];
  const tytuly = (pozycje: Element[]) => pozycje.map((w) => w.querySelector('p')?.textContent);
  const przeszkoda = () => sekcja('Zatwierdzenie miesiąca')!.textContent!.includes('z listy „Do obejrzenia”');
  const wiersz = (o: Row = {}): Row => ({ ...zapis(), tenant_id: T, ...o });
  /** Oba zapisy z 00244 i 00292 na wierszu miesiąca; prawdziwe funkcje sprawdza `rls-biuro-miesiac.test.ts`. */
  function zapisujWBazie(miesiac: Row) {
    m.zapisz.mockImplementation(async (nazwa: string, a: Row) => {
      const klucze = miesiac.sprawdzone_wyjatki as string[];
      if (nazwa === 'biuro_sprawdz_wyjatek') miesiac.sprawdzone_wyjatki = [...new Set([...klucze, a.p_klucz as string])];
      if (nazwa === 'biuro_cofnij_wyjatek') {
        if (miesiac.zatwierdzono_o !== null) return { data: null, error: { code: 'P0001', message: 'month_approved' } };
        miesiac.sprawdzone_wyjatki = klucze.filter((k) => !(a.p_klucze as string[]).includes(k));
      }
      return { data: null, error: null };
    });
  }

  it('„Cofnij” przywraca pozycję na listę i znowu wstrzymuje zatwierdzenie; drugie kliknięcie nic nie zmienia', async () => {
    const miesiac = wiersz({ sprawdzone_wyjatki: [KLUCZ] });
    const u: Ustawienia = { tabele: { expenses: [koszt(10)], biuro_miesiace: [miesiac] } };
    zapisujWBazie(miesiac);
    await otworz(u);
    expect(wyjatkiNaEkranie()).toHaveLength(0);
    expect(przeszkoda()).toBe(false);
    expect(czesc()!.open).toBe(false);
    expect(czesc()!.querySelector('summary')!.textContent).toBe('Sprawdzone (1)');
    expect(sprawdzone()[0]!.textContent).toContain('Koszt 123,00 zł brutto z 10.11.2026 nie jest opisany.');

    await kliknij(przycisk('Cofnij', czesc()!));
    expect(m.zapisz).toHaveBeenCalledExactlyOnceWith('biuro_cofnij_wyjatek', { p_tenant: T, p_miesiac: '2026-11-01', p_klucze: [KLUCZ] });
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
    expect(tytuly(wyjatkiNaEkranie())).toEqual(['Koszt do opisania: Dostawca 10']);
    expect(czesc()).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('#wyjatki'));

    await otworz(u);
    expect(tytuly(wyjatkiNaEkranie())).toEqual(['Koszt do opisania: Dostawca 10']);
    expect(przeszkoda()).toBe(true);
    expect(await cofnijWyjatekAction({ tenantId: T, miesiac: '2026-11', klucze: [KLUCZ] })).toEqual({ success: true });
    expect(miesiac.sprawdzone_wyjatki).toEqual([]);
  });

  it('kliknięte „Sprawdzone” od razu stoi niżej i da się cofnąć przed odświeżeniem strony', async () => {
    await otworz({ tabele: { expenses: [koszt(10), koszt(11)] } });
    await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
    expect(tytuly(sprawdzone())).toEqual(['Koszt do opisania: Dostawca 10']);
    vi.setSystemTime(Date.now() + 1_000);
    await kliknij(przycisk('Cofnij', czesc()!));
    expect(m.zapisz).toHaveBeenLastCalledWith('biuro_cofnij_wyjatek', { p_tenant: T, p_miesiac: '2026-11-01', p_klucze: [KLUCZ] });
    expect(wyjatkiNaEkranie()).toHaveLength(2);
  });

  it('nowe dane z serwera zastępują kliknięcie: pozycja cofnięta przez inną osobę wraca na listę', async () => {
    const u: Ustawienia = { tabele: { expenses: [koszt(10)] } };
    await otworz(u);
    await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
    expect(wyjatkiNaEkranie()).toHaveLength(0);
    await otworz(u);
    expect(wyjatkiNaEkranie()).toHaveLength(1);
  });

  it('koszt sprawdzony dwa razy (drugi raz po „nie wiem”) cofa się jednym kliknięciem, z oboma kluczami', async () => {
    const oba = [`${KLUCZ}:00000070`, `${KLUCZ}:00000071`];
    await otworz({ tabele: { expenses: [koszt(10)], biuro_miesiace: [wiersz({ sprawdzone_wyjatki: [...oba, `koszt:${id(10)}:999`, 'pytanie:inne'] })] } });
    await kliknij(przycisk('Cofnij', czesc()!));
    expect((m.zapisz.mock.calls[0]![1] as Row).p_klucze).toEqual([...oba, KLUCZ]);
  });

  it('po zatwierdzeniu miesiąca przycisku nie ma, a akcja odmawia i odświeża stronę', async () => {
    const miesiac = wiersz({ sprawdzone_wyjatki: [KLUCZ], zatwierdzono_o: '2026-12-05T10:00:00Z' });
    zapisujWBazie(miesiac);
    await otworz({ tabele: { expenses: [koszt(10)], biuro_miesiace: [miesiac] } });
    expect(sprawdzone()).toHaveLength(1);
    expect(przycisk('Cofnij')).toBeNull();
    expect(await cofnijWyjatekAction({ tenantId: T, miesiac: '2026-11', klucze: [KLUCZ] })).toEqual({
      success: false, error: 'Kwoty, które od tego zależą, są już zatwierdzone, więc sprawdzenia nie można cofnąć. Odśwież stronę.',
    });
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
    expect(miesiac.sprawdzone_wyjatki).toEqual([KLUCZ]);
  });

  it('odmowa i awaria zostawiają pozycję w „Sprawdzone” z komunikatem, a złe dane nie idą do bazy', async () => {
    await otworz({ tabele: { expenses: [koszt(10)], biuro_miesiace: [wiersz({ sprawdzone_wyjatki: [KLUCZ] })] } });
    m.zapisz.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } });
    await kliknij(przycisk('Cofnij', czesc()!));
    m.zapisz.mockResolvedValue({ data: null, error: { message: 'awaria' } });
    await kliknij(przycisk('Cofnij', czesc()!));
    expect(m.blad.mock.calls.flat()).toEqual(['Nie masz już dostępu do tej firmy. Odśwież stronę.', 'Nie udało się zapisać. Spróbuj ponownie za chwilę.']);
    expect(sprawdzone()).toHaveLength(1);
    m.zapisz.mockClear();
    expect((await cofnijWyjatekAction({ tenantId: T, miesiac: '2026-11', klucze: [] })).success).toBe(false);
    m.flaga = false;
    expect((await cofnijWyjatekAction({ tenantId: T, miesiac: '2026-11', klucze: [KLUCZ] })).success).toBe(false);
    expect(m.zapisz).not.toHaveBeenCalled();
  });

  it('sprawdzona pozycja spółki też da się cofnąć', async () => {
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10)], biuro_miesiace: [wiersz({ sprawdzone_wyjatki: [KLUCZ] })] } });
    expect(przycisk('Cofnij', czesc()!)).not.toBeNull();
  });

  it('potwierdzony przychód od stycznia cofa się w miesiącu, w którym go kliknięto', async () => {
    const klucz = `przychod-od-stycznia:2026:2026-11:${id(3)}`;
    const u = (miesiac: string): Ustawienia => ({ tabele: {
      tax_profiles: [profil({ forma: 'ryczalt' })], biuro_klienci: [powiazanie(id(3), T, '2026-12-04T10:00:00Z')], tenants: [{ id: T, business_started_on: '2019-05-01' }],
      biuro_miesiace: [wiersz({ miesiac, sprawdzone_wyjatki: [klucz] })],
    } });
    await otworz(u('2026-11-01'));
    expect(tytuly(sprawdzone())).toEqual(['Przychód od stycznia']);
    expect(wyjatkiNaEkranie()).toHaveLength(0);
    await kliknij(przycisk('Cofnij', czesc()!));
    expect((m.zapisz.mock.calls[0]![1] as Row).p_klucze).toEqual([klucz]);
    // Zatwierdzony inny miesiąc tego roku opiera się na potwierdzeniu: pozycja zostaje, przycisku nie ma. Zatwierdzony rok wcześniej nie przeszkadza.
    for (const [zatwierdzony, jest] of [['2026-10-01', false], ['2025-12-01', true]] as const) {
      const { tabele } = u('2026-11-01');
      tabele!.biuro_miesiace!.push(wiersz({ id: id(902), miesiac: zatwierdzony, zatwierdzono_o: '2026-12-05T10:00:00Z' }));
      await otworz({ tabele });
      expect(tytuly(sprawdzone())).toEqual(['Przychód od stycznia']);
      expect(przycisk('Cofnij') !== null, zatwierdzony).toBe(jest);
    }
    await otworz(u('2026-12-01'));
    expect(czesc()).toBeNull();
  });

  describe('opis zapisany przez biuro', () => {
    // Pięć zwykłych kosztów od znanego dostawcy: dopiero przy nich jest „nowy dostawca” i „nietypowa kwota”.
    const historia = [20, 21, 22, 23, 24].map((n) => koszt(n, { issue_date: '2026-10-05', is_reviewed: true }));
    const zwykly = { net_amount: '4000.00', vat_amount: '920.00', gross_amount: '4920.00', vat_deductible_amount: '920.00', is_deductible: true, document_type: 'invoice', kpir_column: 'col_13', category_label: 'Biuro' };
    const PRZYPADKI: [string, Row, string][] = [
      ['nietypowa kwota', { ...zwykly }, 'Nietypowa kwota: Dostawca 10'],
      ['nowy dostawca', { ...zwykly, net_amount: '100.00', vat_amount: '23.00', gross_amount: '123.00', vat_deductible_amount: '23.00', seller_nip: '1234567890' }, 'Nowy dostawca: Dostawca 10'],
    ];
    function przygotuj(pola: Row) {
      const miesiac = wiersz();
      const wydatek = koszt(10, pola);
      zapisujWBazie(miesiac);
      const u = (o: Partial<Ustawienia> = {}): Ustawienia => ({ tabele: { expenses: [...historia, wydatek], biuro_miesiace: [miesiac] }, ...o });
      return { miesiac, wydatek, u };
    }

    it.each(PRZYPADKI)('koszt do opisania, %s: po opisie znika od razu, stoi w „Sprawdzone”, a „Cofnij” go przywraca', async (powod, pola, tytul) => {
      const { wydatek, u } = przygotuj(pola);
      await otworz(u());
      expect(tytuly(wyjatkiNaEkranie())).toEqual([`Koszt do opisania, ${powod}: Dostawca 10`]);
      expect(await reviewExpenseAction(id(10), { notes: 'Materiały' })).toEqual({ success: true });
      expect(wydatek.is_reviewed).toBe(true);
      await otworz(u());
      expect(wyjatkiNaEkranie()).toHaveLength(0);
      expect(tytuly(sprawdzone())).toEqual([tytul]);
      await kliknij(przycisk('Cofnij', czesc()!));
      await otworz(u());
      expect(tytuly(wyjatkiNaEkranie())).toEqual([tytul]);
      expect(m.sentry).not.toHaveBeenCalled();
    });

    it.each(PRZYPADKI)('ten sam opis od klienta niczego nie oznacza: %s', async (_powod, pola, tytul) => {
      const { miesiac, u } = przygotuj(pola);
      ustawBaze(u({ biura: [] }));
      expect(await reviewExpenseAction(id(10), { notes: 'Materiały' })).toEqual({ success: true });
      expect(m.zapisz).not.toHaveBeenCalled();
      expect(miesiac.sprawdzone_wyjatki).toEqual([]);
      await otworz(u());
      expect(tytuly(wyjatkiNaEkranie())).toEqual([tytul]);
    });

    it.each([...PRZYPADKI, ['nietypowa kwota podniesiona w tym samym zapisie', { ...zwykly }, 'Nietypowa kwota: Dostawca 10'] as [string, Row, string]])(
      'poprawka kosztu, który był już opisany, nie zastępuje „Sprawdzone”: %s', async (powod, pola, tytul) => {
        const { miesiac, u } = przygotuj({ ...pola, is_reviewed: true });
        ustawBaze(u());
        const kwoty = powod.includes('podniesiona') ? { net_amount: 9756.1, vat_amount: 2243.9, gross_amount: 12_000 } : {};
        expect(await reviewExpenseAction(id(10), { notes: 'Poprawka', ...kwoty })).toEqual({ success: true });
        expect(miesiac.sprawdzone_wyjatki).toEqual([]);
        await otworz(u());
        expect(tytuly(wyjatkiNaEkranie())).toEqual([tytul]);
      });

    it('kwota zmieniona później przywraca go na listę', async () => {
      const { wydatek, u } = przygotuj(PRZYPADKI[0]![1]);
      ustawBaze(u());
      await reviewExpenseAction(id(10), { notes: 'Materiały' });
      wydatek.gross_amount = '4921.00';
      await otworz(u());
      expect(tytuly(wyjatkiNaEkranie())).toEqual(['Nietypowa kwota: Dostawca 10']);
    });

    it('koszt, który znowu wymaga opisu, wraca na listę przy tej samej kwocie, a „Sprawdzone” z przycisku zamyka go jak dotąd', async () => {
      const { wydatek, u } = przygotuj(PRZYPADKI[0]![1]);
      ustawBaze(u());
      await reviewExpenseAction(id(10), { notes: 'Materiały' });
      // Np. koszt walutowy z KSeF zapisany potem bez potwierdzenia kursu (`review.ts`, `is_reviewed: false`).
      wydatek.is_reviewed = false;
      await otworz(u());
      expect(tytuly(wyjatkiNaEkranie())).toEqual(['Koszt do opisania, nietypowa kwota: Dostawca 10']);
      expect(czesc()).toBeNull();
      await kliknij(przycisk('Sprawdzone', wyjatkiNaEkranie()[0]));
      await otworz(u());
      expect(wyjatkiNaEkranie()).toHaveLength(0);
      expect(sprawdzone()).toHaveLength(1);
    });

    it('odpowiedź „Nie wiem” o tym koszcie zostaje na liście, bo opis kosztu jej nie wyjaśnia', async () => {
      const { u } = przygotuj(PRZYPADKI[0]![1]);
      const zNieWiem = { tabele: { ...u().tabele, ...odpowiedzNieWiem() } };
      ustawBaze(zNieWiem);
      await reviewExpenseAction(id(10), { notes: 'Materiały' });
      expect(m.zapisz).toHaveBeenCalledWith('biuro_sprawdz_wyjatek', expect.objectContaining({ p_klucz: `koszt:${id(10)}:492000:opis` }));
      await otworz(zNieWiem);
      expect(tytuly(wyjatkiNaEkranie())).toEqual(['Nietypowa kwota, klient nie zna odpowiedzi: Dostawca 10']);
      expect(czesc()).toBeNull();
    });

    it('opis z kwotą poprawioną w tym samym zapisie oznacza nową kwotę i miesiąc z nowej daty', async () => {
      const { u } = przygotuj(PRZYPADKI[0]![1]);
      ustawBaze(u());
      await reviewExpenseAction(id(10), { net_amount: 5000, vat_amount: 1150, gross_amount: 6150, issue_date: '2026-10-31' });
      expect(m.zapisz).toHaveBeenCalledExactlyOnceWith('biuro_sprawdz_wyjatek', { p_tenant: T, p_miesiac: '2026-10-01', p_klucz: `koszt:${id(10)}:615000:opis` });
    });

    it.each<[string, () => void, number]>([
      ['awaria oznaczenia', () => m.zapisz.mockResolvedValue({ data: null, error: { message: 'awaria' } }), 1],
      ['własna firma pracownika biura', () => m.zapisz.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } }), 0],
      ['wyłączony panel biura', () => { m.flaga = false; }, 0],
    ])('%s: opis zostaje zapisany, a pozycja zostaje na liście', async (_opis, ustaw, wSentry) => {
      const { miesiac, wydatek, u } = przygotuj(PRZYPADKI[0]![1]);
      ustawBaze(u());
      ustaw();
      expect(await reviewExpenseAction(id(10), { notes: 'Materiały' })).toEqual({ success: true });
      expect(wydatek.is_reviewed).toBe(true);
      expect(miesiac.sprawdzone_wyjatki).toEqual([]);
      expect(m.sentry).toHaveBeenCalledTimes(wSentry);
      m.flaga = true;
      await otworz(u());
      expect(tytuly(wyjatkiNaEkranie())).toEqual(['Nietypowa kwota: Dostawca 10']);
    });
  });
});

describe('„Otwórz dokumenty klienta”', () => {
  describe.each<Rodzaj>(['dzialalnosc', 'spolka'])('%s bez wyjątków', (rodzaj) => {
    it('przełącza firmę dopiero po kliknięciu i otwiera jej wydatki za ten miesiąc (Z-148)', async () => {
      await otworz({ rodzaj });
      expect(przycisk('Otwórz dokument', sekcja('Do obejrzenia') ?? document.createElement('div'))).toBeNull();
      const otworzDokumenty = przycisk('Otwórz dokumenty klienta');
      expect(otworzDokumenty?.textContent).toBe('Otwórz dokumenty klienta');
      expect(m.przelacz).not.toHaveBeenCalled();
      await kliknij(otworzDokumenty);
      expect(m.przelacz).toHaveBeenCalledExactlyOnceWith(T);
      expect(m.push).toHaveBeenCalledExactlyOnceWith('/expenses?miesiac=2026-11&powrot=2026-11');
    });

    it.each<[string, () => void, string]>([
      ['odmowa serwera', () => m.przelacz.mockResolvedValue({ success: false, error: 'Brak dostępu do tej organizacji' }), 'Brak dostępu do tej organizacji'],
      ['utrata połączenia', () => m.przelacz.mockRejectedValue(new Error('Failed to fetch')), 'Nie udało się otworzyć firmy. Sprawdź połączenie i spróbuj ponownie.'],
    ])('%s zostawia stronę z komunikatem', async (_opis, ustaw, komunikat) => {
      await otworz({ rodzaj });
      ustaw();
      await kliknij(przycisk('Otwórz dokumenty klienta'));
      expect(m.push).not.toHaveBeenCalled();
      expect(m.blad).toHaveBeenCalledExactlyOnceWith(komunikat);
      expect(host.querySelector('h1')?.textContent).toBe('Klient Testowy');
    });
  });
});

describe('konto klienta przy kwotach (Z-145)', () => {
  const NIE_SPRAWDZONO = 'Nie udało się sprawdzić, czy klient ma konto w FaktWay.';
  const kwoty = () => sekcja('Kwoty')!.textContent!;

  it('bez konta po stronie klienta to samo zdanie co w oknie wysyłki, a po założeniu konta znika', async () => {
    await otworz({ klientMaKonto: false });
    expect(kwoty()).toContain(BEZ_KONTA);
    await otworz({ klientMaKonto: true });
    expect(host.querySelector('[data-konto-klienta]')).toBeNull();
    expect(kwoty()).not.toContain(NIE_SPRAWDZONO);
  });

  it('nieudane sprawdzenie nie udaje ani konta, ani jego braku', async () => {
    await otworz({ pada: ['biuro_firmy_z_odbiorca'] });
    expect(kwoty()).toContain(NIE_SPRAWDZONO);
    expect(kwoty()).not.toContain(BEZ_KONTA);
  });
});

describe('kwoty', () => {
  const TERMIN = { rodzaj: 'pit', nominalny: '2026-12-20', faktyczny: '2026-12-21', przesuniety: true };

  it('składki z terminem i uwagą, a podatek dochodowy i VAT bez kwoty, choć moduł je zwrócił', async () => {
    m.tenMiesiac.mockResolvedValue(wyliczenie([
      ...SKLADKI,
      { ok: true, rodzaj: 'liniowy', kwotaGr: 777_700, termin: TERMIN, wejscia: {}, wejsciaHash: 'c' },
      { ok: true, rodzaj: 'vat', kwotaGr: 888_800, termin: TERMIN, wejscia: {}, wejsciaHash: 'd' },
    ]));
    await otworz();
    const wiersze = [...sekcja('Kwoty')!.querySelectorAll('li')].map((w) => w.textContent!.replace(/\u00a0/g, ' '));
    expect(wiersze).toHaveLength(4);
    expect(wiersze[0]).toContain('Składki społeczne ZUS');
    expect(wiersze[0]).toContain('420,86 zł');
    expect(wiersze[0]).toContain('termin 21.12.2026');
    expect(wiersze[1]).toContain('498,35 zł');
    expect(wiersze[1]).toContain('Nie wiemy, czy była też inna taka sprzedaż');
    expect(wiersze.slice(2)).toEqual(['Podatek dochodowyliczy Twój program', 'VATliczy Twój program']);
    expect(host.innerHTML.replace(/[\s\u00a0.]|&nbsp;/g, '')).not.toMatch(/7777|8888/);
  });

  it('brak kwoty ma powód, a nie zero; zero to kwota', async () => {
    m.tenMiesiac.mockResolvedValue(wyliczenie([{ ...SKLADKI[0], kwotaGr: 0, spoleczneBezFpGr: 0 }, { ok: false, rodzaj: 'zdrowotna', brak: 'Brakuje dochodu za październik.' }]));
    await otworz();
    const wiersze = [...sekcja('Kwoty')!.querySelectorAll('li')].map((w) => w.textContent!.replace(/\u00a0/g, ' '));
    expect(wiersze[0]).toContain('0,00 zł');
    expect(wiersze[1]).toContain('Brakuje dochodu za październik.');
    expect(wiersze[1]).not.toMatch(/\d,\d\d zł/);
  });

  it('powód braku stoi raz, przy swojej składce, a nie na liście kontrolnej ani nad przyciskiem (Z-169)', async () => {
    const ile = (zdanie: string) => tekst().split(zdanie).length - 1;
    m.tenMiesiac.mockResolvedValue(wyliczenie([{ ok: false, rodzaj: 'zus_spoleczne', brak: 'Firma zgłasza do ZUS inne osoby.' }, { ok: false, rodzaj: 'zdrowotna', brak: 'Brakuje dochodu za październik.' }]));
    await otworz();
    const wiersze = [...sekcja('Kwoty')!.querySelectorAll('li')].map((w) => w.textContent!);
    expect(wiersze[0]).toContain('Brak kwoty. Firma zgłasza do ZUS inne osoby.');
    expect(wiersze[1]).toContain('Brak kwoty. Brakuje dochodu za październik.');
    expect([ile('Firma zgłasza do ZUS inne osoby.'), ile('Brakuje dochodu za październik.')]).toEqual([1, 1]);
    expect(sekcja('Lista kontrolna')!.querySelector('[data-wiersz="wyliczenie"]')!.textContent).toBe('WyliczeniePoliczone składki: 0 z 2.brak danych');
    expect(sekcja('Zatwierdzenie miesiąca')!.textContent).toContain('Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.');
  });

  it('awaria wyliczenia: powód przy obu składkach, podatki dalej „liczy Twój program”', async () => {
    m.tenMiesiac.mockRejectedValue(new Error('awaria'));
    await otworz();
    const wiersze = [...sekcja('Kwoty')!.querySelectorAll('li')].map((w) => w.textContent!);
    expect(wiersze.filter((w) => w.includes('Nie udało się odczytać wyliczenia składek.'))).toHaveLength(2);
    expect(wiersze.filter((w) => w.includes('liczy Twój program'))).toHaveLength(2);
  });
});

describe('co ma teraz klient (Z-126)', () => {
  /** Wiersz `biuro_kwoty`; `id(3)` to obecne biuro z `moi_klienci_biura`. Chwile wieczorem w UTC, w Polsce jest już następny dzień. */
  const wyslana = (rodzaj: string, kwota_gr: number, o: Row = {}): Row => ({
    id: id(rodzaj === 'zdrowotna' ? 71 : 70), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21', zrodlo: 'program',
    zatwierdzil: id(4), zatwierdzono_o: '2026-12-04T10:00:00Z', wyslano_o: '2026-12-04T23:30:00Z', zaplacono_o: null, zaplacil: null, ...o,
  });
  const ZAPLACONO = { zaplacono_o: '2026-12-06T23:30:00Z', zaplacil: id(5) };
  const uKlienta = () => [...sekcja('Kwoty')!.querySelectorAll('[data-u-klienta]')].map((p) => p.textContent!.replace(/\u00a0/g, ' '));
  const otworzZ = (...biuro_kwoty: Row[]) => otworz({ tabele: { biuro_kwoty } });
  const skladki = (zusGr: number, zdrowotnaGr: number) =>
    m.tenMiesiac.mockResolvedValue(wyliczenie([{ ...SKLADKI[0], kwotaGr: zusGr, spoleczneBezFpGr: zusGr }, { ...SKLADKI[1], kwotaGr: zdrowotnaGr }]));

  it('kwota wysłana i zapłacona, a po nowej sprzedaży program liczy inną: widać obie', async () => {
    skladki(42_086, 83_058);
    await otworzZ(wyslana('zus_spoleczne', 42_086), wyslana('zdrowotna', 49_835, ZAPLACONO));
    const zdrowotna = [...sekcja('Kwoty')!.querySelectorAll('li')][1]!.textContent!.replace(/\u00a0/g, ' ');
    expect(zdrowotna).toContain('830,58 zł, termin 21.12.2026');
    expect(uKlienta()).toEqual([
      'U klienta jest ta sama kwota: 420,86 zł, wysłana 5 grudnia 2026, bez oznaczonej zapłaty.',
      'U klienta jest inna kwota: 498,35 zł, wysłana 5 grudnia 2026, zapłata oznaczona 7 grudnia 2026.',
    ]);
  });

  it.each<[string, Row[]]>([
    ['nic nie zatwierdzono', []],
    ['zatwierdzone i niewysłane', [wyslana('zus_spoleczne', 42_086, { wyslano_o: null }), wyslana('zdrowotna', 49_835, { wyslano_o: null })]],
  ])('przed wysłaniem (%s) klient nie ma jeszcze kwot', async (_opis, wiersze) => {
    await otworzZ(...wiersze);
    expect(uKlienta()).toEqual(['Klient nie ma jeszcze tej kwoty.', 'Klient nie ma jeszcze tej kwoty.']);
  });

  it('nowsza wersja czeka na wysłanie: klient ma dalej poprzednią', async () => {
    skladki(42_086, 83_058);
    await otworzZ(
      wyslana('zus_spoleczne', 42_086), wyslana('zdrowotna', 49_835),
      wyslana('zus_spoleczne', 42_086, { id: id(72), wersja: 2, wyslano_o: null }), wyslana('zdrowotna', 83_058, { id: id(73), wersja: 2, wyslano_o: null }),
    );
    expect(uKlienta()[1]).toBe('U klienta jest inna kwota: 498,35 zł, wysłana 5 grudnia 2026, bez oznaczonej zapłaty.');
  });

  it.each([
    ['w dniu terminu w Polsce', '2026-12-21T22:59:00Z', 'bez oznaczonej zapłaty.'],
    ['dzień po terminie w Polsce', '2026-12-21T23:01:00Z', 'bez oznaczonej zapłaty, termin minął 21.12.2026.'],
  ])('%s', async (_opis, teraz, koniec) => {
    vi.setSystemTime(new Date(teraz));
    await otworzZ(wyslana('zus_spoleczne', 42_086, ZAPLACONO), wyslana('zdrowotna', 49_835));
    expect(uKlienta()[0]).toMatch(/zapłata oznaczona 7 grudnia 2026\.$/);
    expect(uKlienta()[1]!.endsWith(koniec)).toBe(true);
  });

  it('0 zł: nie ma czego płacić, także po terminie', async () => {
    vi.setSystemTime(new Date('2027-01-10T12:00:00Z'));
    skladki(0, 49_835);
    await otworzZ(wyslana('zus_spoleczne', 0), wyslana('zdrowotna', 49_835));
    expect(uKlienta()[0]).toBe('U klienta jest ta sama kwota: 0,00 zł, wysłana 5 grudnia 2026, nic do zapłaty.');
  });

  it('gdy program nie ma teraz kwoty, zdanie dalej mówi, co ma klient i do kiedy', async () => {
    m.tenMiesiac.mockResolvedValue(wyliczenie([SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', brak: 'Brakuje przychodu.' }]));
    await otworzZ(wyslana('zus_spoleczne', 42_086), wyslana('zdrowotna', 49_835));
    expect(uKlienta()[1]).toBe('U klienta jest kwota: 498,35 zł, termin 21.12.2026, wysłana 5 grudnia 2026, bez oznaczonej zapłaty.');
  });

  it.each([['inne biuro', id(9)], ['biuro, którego już nie ma', null]])('kwoty wysłane przez poprzednie biuro (%s) mają podpis', async (_opis, biuro_id) => {
    await otworzZ(wyslana('zus_spoleczne', 42_086, { biuro_id }), wyslana('zdrowotna', 49_835, { biuro_id }));
    expect(uKlienta()[0]).toContain('wysłana 5 grudnia 2026 przez poprzednie biuro, bez oznaczonej zapłaty.');
  });

  describe('zapłata sprzed poprawki (Z-144)', () => {
    const poprawka = [
      wyslana('zus_spoleczne', 42_086), wyslana('zdrowotna', 177_396, { zaplacono_o: '2026-12-12T10:00:00Z', zaplacil: id(5) }),
      wyslana('zus_spoleczne', 42_086, { id: id(72), wersja: 2, wyslano_o: '2026-12-22T10:00:00Z' }), wyslana('zdrowotna', 192_676, { id: id(73), wersja: 2, wyslano_o: '2026-12-22T10:00:00Z' }),
    ];
    const PO_POPRAWCE = 'U klienta jest ta sama kwota: 1 926,76 zł, wysłana 22 grudnia 2026, bez oznaczonej zapłaty, termin minął 21.12.2026.';
    /** Regułę „ostatnia wcześniejsza, inna i niecofnięta” ma baza (`moje_poprzednio_zaplacone`, 00250), ta sama dla aplikacji klienta. */
    const zaplaty = (odpowiedz: unknown) => m.zapisz.mockImplementation(async (nazwa: string) => (nazwa === 'moje_poprzednio_zaplacone' ? odpowiedz : { data: null, error: null }));
    beforeEach(() => {
      vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
      skladki(42_086, 192_676);
    });

    it('biuro czyta obie kwoty i oba dni, a różnicy nie ma nigdzie', async () => {
      zaplaty({ data: [{ rodzaj: 'zdrowotna', kwota_gr: 177_396, zaplacono_o: '2026-12-12T10:00:00Z' }], error: null });
      await otworzZ(...poprawka);
      expect(m.zapisz).toHaveBeenCalledWith('moje_poprzednio_zaplacone', { p_miesiac: '2026-11-01', p_wersja: 2 });
      expect(uKlienta()[1]).toBe(`${PO_POPRAWCE} Wcześniej klient zapłacił 1 773,96 zł, zapłata oznaczona 12 grudnia 2026.`);
      expect(uKlienta()[0]).not.toContain('Wcześniej');
      expect(tekst().replace(/\u00a0/g, ' ')).not.toContain('152,80');
    });

    it('bez wcześniejszej zapłaty zdanie jest jak przedtem (cofniętą odsiewa baza: `rls-biuro-miesiac-klienta`)', async () => {
      zaplaty({ data: [], error: null });
      await otworzZ(...poprawka);
      expect(uKlienta()[1]).toBe(PO_POPRAWCE);
    });

    it('nieudany odczyt mówi, że nie wiadomo, a nie że zapłaty nie było', async () => {
      zaplaty({ data: null, error: { message: 'awaria' } });
      await otworzZ(...poprawka);
      expect(uKlienta()[1]).toBe(`${PO_POPRAWCE} Nie udało się sprawdzić, czy klient zapłacił wcześniej inną kwotę.`);
    });

    it('przy pierwszej wysłanej wersji nie ma o co pytać bazy', async () => {
      await otworzZ(...poprawka.slice(0, 2));
      expect(m.zapisz).not.toHaveBeenCalledWith('moje_poprzednio_zaplacone', expect.anything());
    });
  });

  it('nieudany odczyt: nie wiadomo, co ma klient, a nie że nic', async () => {
    await otworz({ pada: ['biuro_kwoty'] });
    expect(uKlienta()).toEqual(Array(2).fill('Nie wiadomo, jaką kwotę ma klient, bo nie udało się jej odczytać.'));
    expect(tekst()).not.toContain('Klient nie ma jeszcze');
  });
});

describe('zastrzeżenia przy kwocie (Z-126)', () => {
  it.each([
    ['składki społeczne', 0, 42_086, 'preferencyjny', UWAGA_ZUS, 'Składki społeczne ZUS'],
    ['zdrowotna', 1, 42_086, 'preferencyjny', UWAGA_ZDROWOTNEJ, 'Składka zdrowotna'],
  ])('%s: jedno zdanie, a po rozwinięciu cała treść słowo w słowo', async (_opis, nr, zusGr, zusEtap, uwaga, nazwa) => {
    const wynik = { ...WYNIK_RYCZALTU, przychodGr: 100_000_000, profil: { validFrom: '2026-01-01', forma: 'ryczalt', zusEtap } };
    m.tenMiesiac.mockResolvedValue(wyliczenie([{ ...SKLADKI[0], kwotaGr: zusGr, spoleczneBezFpGr: zusGr }, SKLADKI[1]], wynik));
    await otworz();
    const wiersz = sekcja('Kwoty')!.querySelectorAll('li')[nr]!;
    const szczegoly = wiersz.querySelector('details')!;
    expect(szczegoly.open).toBe(false);
    expect(szczegoly.querySelector('p')!.textContent).toBe(uwaga);
    // Poza rozwinięciem zostaje jedno zdanie, bez żadnej części zastrzeżeń.
    const kopia = wiersz.cloneNode(true) as HTMLElement;
    kopia.querySelector('details')!.remove();
    expect(kopia.textContent).toContain('FaktWay nie zna wszystkiego, od czego zależy ta kwota.');
    expect(kopia.textContent).not.toContain(uwaga.slice(0, 30));

    // <summary> jako pierwsze dziecko <details> przeglądarka sama obsługuje z klawiatury i ogłasza jako przycisk ze stanem.
    const naglowek = szczegoly.firstElementChild as HTMLElement;
    expect(naglowek.tagName).toBe('SUMMARY');
    expect(naglowek.hasAttribute('tabindex')).toBe(false);
    expect(naglowek.textContent).toBe(`Czego nie wiemy: ${nazwa}`);
    await kliknij(naglowek);
    expect(szczegoly.open).toBe(true);
  });
});

// Z-150: R-0096-v2 etatu obok nie obejmuje, więc zero z modułu nie idzie do zatwierdzenia.
it('etat obok: „brak” składek ZUS z powodem i pole na kwotę biura, bez pytania o wakacje składkowe', async () => {
  const PYTANIE = 'korzystał z wakacji składkowych albo miał prawo do zasiłku z ZUS lub świadczenia rehabilitacyjnego, choćby za część tego czasu i bez względu na dzień wypłaty?';
  await otworz();
  // Przy kwocie programu to pytanie stoi tymi samymi słowami.
  expect(tekst()).toContain(PYTANIE);
  m.tenMiesiac.mockResolvedValue(wyliczenie([{ ...SKLADKI[0], kwotaGr: 0, spoleczneBezFpGr: 0 }, SKLADKI[1]], { ...WYNIK_RYCZALTU, przychodGr: 100_000_000, profil: { validFrom: '2026-01-01', forma: 'ryczalt', zusEtap: 'etat_obok', najnizszaPensja: 'nie' } }));
  await otworz();
  const [zus, zdrowotna] = [...sekcja('Kwoty')!.querySelectorAll('li')];
  expect(zus!.textContent).toContain(`Brak kwoty. ${BRAK_PRZY_ETACIE}`);
  expect(zus!.querySelectorAll('input')).toHaveLength(1);
  expect(zdrowotna!.textContent).toContain('498,35 zł, termin 21.12.2026');
  expect(tekst()).not.toContain(PYTANIE);
});

describe('spółka', () => {
  // Koszt jest opisany; stronę spółki z nieopisanym sprawdza następny test.
  it('ma pytania i listę z kontrolą JPK, bez sekcji kwot i bez żadnej kwoty na stronie', async () => {
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10, { is_reviewed: true })] } });
    expect([...host.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Odpowiedzi klienta', 'Auta klienta', 'Lista kontrolna']);
    expect([...sekcja('Lista kontrolna')!.querySelectorAll('li')].map((w) => w.getAttribute('data-wiersz'))).toEqual(['dokumenty', 'pytania', 'kontrola_jpk']);
    expect(sekcja('Kwoty')).toBeNull();
    expect(tekst()).not.toMatch(/\d\s?zł|ZUS|zatwierdz/);
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });

  // Z-117: na listach ma wtedy „Do decyzji”, więc na stronie musi być widać dlaczego i da się to zamknąć.
  it('nieopisany koszt stoi w „Do obejrzenia” z przyciskiem „Sprawdzone”', async () => {
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10)] } });
    expect(wyjatkiNaEkranie()).toHaveLength(1);
    expect([...host.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Do obejrzenia (1)', 'Odpowiedzi klienta', 'Auta klienta', 'Lista kontrolna']);
    // Jedyna kwota na stronie to brutto tego kosztu: składek i podatku spółki dalej nie ma.
    expect(tekst().match(/[\d\s]+,\d\d\s?zł/g)?.map((k) => k.trim())).toEqual(['123,00 zł']);
    expect(tekst()).not.toMatch(/ZUS|składk|podat|zatwierdz/i);
    expect(sekcja('Kwoty')).toBeNull();
    expect(m.tenMiesiac).not.toHaveBeenCalled();
    await kliknij(przycisk('Sprawdzone'));
    expect(m.zapisz).toHaveBeenCalledWith('biuro_sprawdz_wyjatek', { p_tenant: T, p_miesiac: '2026-11-01', p_klucz: `koszt:${id(10)}:12300` });
    expect(wyjatkiNaEkranie()).toHaveLength(0);
  });

  // Z-037: nieopisane koszty z listy klientów stoją na stronie, ale kosztów spółki program nie ocenia.
  it('trzy nieopisane koszty z tablicy stoją na stronie z linkiem, bez nowego dostawcy i nietypowej kwoty', async () => {
    const historia = Array.from({ length: 6 }, (_, i) => koszt(30 + i, { issue_date: '2026-10-05', is_reviewed: true }));
    // Nowy NIP i kwota ponad trzy razy większa od typowej: u działalności to dwa kolejne powody.
    const nowe = [koszt(10, { seller_nip: '1234567890', gross_amount: '9000.00' }), koszt(11), koszt(12)];
    const tabele = { expenses: [...historia, ...nowe] };
    await otworz({ rodzaj: 'spolka', tabele });
    const wynik = await czytajMiesiacKlienta(T, '2026-11');
    expect(wynik.ok && stanFirmy(wynik.dane, new Date())).toMatchObject({ stan: 'do_decyzji', etapy: { przeglad: 'otwarte' } });
    expect(wyjatkiNaEkranie().map((w) => w.querySelector('p')?.textContent)).toEqual([10, 11, 12].map((n) => `Koszt do opisania: Dostawca ${n}`));
    await kliknij(przycisk('Otwórz dokument', wyjatkiNaEkranie()[0]));
    expect(m.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${id(10)}?miesiac=2026-11`);
    await otworz({ rodzaj: 'dzialalnosc', tabele });
    expect(wyjatkiNaEkranie()[0]!.querySelector('p')?.textContent).toBe('Koszt do opisania, nowy dostawca, nietypowa kwota: Dostawca 10');
  });

  it('odpowiedź „nie wiem” klienta stoi na stronie spółki z linkiem do kosztu', async () => {
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10, { is_reviewed: true })], ...odpowiedzNieWiem() } });
    expect(wyjatkiNaEkranie().map((w) => w.querySelector('p')?.textContent)).toEqual(['Klient nie zna odpowiedzi: Dostawca 10']);
    expect(przycisk('Sprawdzone', wyjatkiNaEkranie()[0])).not.toBeNull();
    await kliknij(przycisk('Otwórz dokument', wyjatkiNaEkranie()[0]));
    expect(m.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${id(10)}?miesiac=2026-11`);
  });

  describe.each<Rodzaj>(['spolka', 'dzialalnosc'])('kontrola JPK na liście, %s', (rodzaj) => {
    const wiersz = () => sekcja('Lista kontrolna')!.querySelector('[data-wiersz="kontrola_jpk"]')!;

    it('bez kontroli: „brak danych” i link do wgrania pliku za ten miesiąc', async () => {
      await otworz({ rodzaj });
      expect(wiersz().textContent).toContain('nikt jeszcze nie sprawdzał');
      expect(wiersz().textContent).toContain('brak danych');
      expect(wiersz().querySelector('a')?.getAttribute('href')).toBe(`/biuro/klient/${T}/kontrola-jpk?miesiac=2026-11`);
    });

    it('dwie kontrole tego samego miesiąca: ostatnia', async () => {
      const tryb = rodzaj === 'spolka' ? 'ocena' : 'dopasowanie';
      const biuro_kontrole_jpk = [
        kontrola({ id: id(921), kiedy: '2026-12-01T10:00:00Z', faktur: 87, zgodnych: 86, bledow: 1, faktur_miesiaca: 0 }),
        kontrola({ tryb, kiedy: '2026-12-02T10:00:00Z', faktur: 87, zgodnych: 87, faktur_miesiaca: 0 }),
        kontrola({ id: id(922), kiedy: '2026-12-05T10:00:00Z', miesiac: '2026-10-01', faktur: 1, zgodnych: 1 }),
      ] as unknown as Row[];
      await otworz({ rodzaj, tabele: { biuro_kontrole_jpk, tenants: [{ id: T, nip: '1234567890' }], biuro_klienci: [{ tenant_id: T, rodzaj }] } });
      expect(wiersz().textContent).toContain(`${rodzaj === 'spolka' ? '87 z 87 zgodne' : 'Bez różnic: 87 z 87'}, sprawdzono 2 grudnia 2026.`);
      expect(wiersz().textContent).toContain('w porządku');
    });

    it('błąd odczytu to nie „nie było kontroli”', async () => {
      await otworz({ rodzaj, pada: ['biuro_kontrole_jpk'] });
      expect(wiersz().textContent).toContain('Nie udało się odczytać wyniku kontroli JPK.');
    });
  });

  it('działalność ma całą listę kontrolną', async () => {
    await otworz();
    expect([...sekcja('Lista kontrolna')!.querySelectorAll('li')].map((w) => w.getAttribute('data-wiersz'))).toEqual([
      'dokumenty', 'pytania', 'sprzedaz', 'koszty', 'bank', 'zmiana', 'kontrola_jpk', 'wyliczenie', 'zatwierdzenie',
    ]);
  });
});

describe('zatwierdzenie miesiąca (Z-035)', () => {
  const NIE = { sprzedaz_albo_zawieszenie: 'nie', wyzsze_skladki: 'nie', wakacje_albo_zasilek: 'nie' } as const;
  const ZMIANA = 'Dane się zmieniły, sprawdź jeszcze raz.';
  const ryczalt: MemoryTables = { tax_profiles: [profil({ forma: 'ryczalt' })] };
  /** Miesiąc gotowy do zatwierdzenia: jeden opisany koszt. */
  const gotowy = (tabele: MemoryTables = {}): MemoryTables => ({ ...ryczalt, expenses: [koszt(10, { is_reviewed: true })], ...tabele });
  const zapisMiesiaca = (o: Row = {}): Row => ({ ...zapis(), tenant_id: T, ...o });
  const karta = (kind: string, payload: Row = {}): Row => ({
    id: id(60), tenant_id: T, kind, status: 'open', title: 'Co to było?', body: '', payload, created_at: '2026-11-15T10:00:00Z', expires_at: '2027-01-05T10:00:00Z',
  });
  const korekta = (o: Row = {}): Row => ({
    id: id(61), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', issue_date: '2026-11-12', net_total: '-50.05', currency: 'PLN',
    invoice_kind: 'correction', invoice_type: 'KOR', advance_invoice_ids: [], fa3_data: {}, internal_number: 'KOR/1', origin: 'ksef_import', correction_cause: null, ...o,
  });
  const odrzucona = korekta({ invoice_kind: 'regular', invoice_type: 'VAT', net_total: '100.00', ksef_status: 'rejected', ksef_environment: null, issue_date: '2026-03-10' });
  const brak = (rodzaj: string, powod: string) => ({ ok: false, rodzaj, termin: null, brak: powod });

  /** Skrót tego, co jest teraz na ekranie. */
  const skrotEkranu = async (miesiac = '2026-11') => {
    const wynik = await czytajMiesiacKlienta(T, miesiac);
    if (!wynik.ok) throw new Error(wynik.powod);
    return skrotMiesiaca(wynik.dane) ?? '0'.repeat(64);
  };
  /** Akcja wywołana wprost, z pominięciem ekranu. */
  const zatwierdz = async (o: Record<string, unknown> & { miesiac?: string } = {}) =>
    zatwierdzMiesiacAction({ tenantId: T, miesiac: '2026-11', skrot: await skrotEkranu(o.miesiac), odpowiedzi: NIE, ...o } as Parameters<typeof zatwierdzMiesiacAction>[0]);
  const zapisaneKwoty = () => m.zapisz.mock.calls.filter(([nazwa]) => nazwa === 'biuro_zatwierdz_miesiac_sprawdzony').map(([, argumenty]) => {
    // Listę dokumentów sprawdza osobny test niżej.
    const { p_dokumenty: _dokumenty, p_sprawdzone: _sprawdzone, ...kwoty } = argumenty as Row;
    // Kwota programu ma numer zapisu serwera z tą samą osobą, firmą, miesiącem i kwotą, a kwota biura numeru nie ma (00296).
    const policzone = m.policzone.mock.calls.flatMap(([wiersze]) => wiersze as Row[]);
    const p_kwoty = (kwoty.p_kwoty as Row[]).map(({ potwierdzenie, ...k }) => {
      if (k.zrodlo === 'biuro') expect(potwierdzenie).toBeUndefined();
      else expect(policzone).toContainEqual({ id: potwierdzenie, user_id: id(2), tenant_id: kwoty.p_tenant, miesiac: kwoty.p_miesiac, rodzaj: k.rodzaj, kwota_gr: k.kwota_gr });
      return k;
    });
    return { ...kwoty, p_kwoty };
  });
  const sekcjaZatwierdzenia = () => sekcja('Zatwierdzenie miesiąca')!;
  const zaznacz = async (odpowiedz: 'Tak' | 'Nie', ktore = 0) => {
    const grupa = sekcjaZatwierdzenia().querySelectorAll('[role="radiogroup"]')[ktore]!;
    await kliknij([...grupa.querySelectorAll('label')].find((l) => l.textContent === odpowiedz)!.querySelector<HTMLElement>('[role="radio"]'));
  };
  const zatwierdzPrzycisk = () => przycisk('Zatwierdź', sekcjaZatwierdzenia()) as HTMLButtonElement | null;
  /** To, co czytnik ekranu czyta przy przycisku. */
  const opisPrzycisku = () =>
    (zatwierdzPrzycisk()!.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean).map((i) => document.getElementById(i)!.textContent).join(' ');

  beforeEach(() => m.zapisz.mockResolvedValue({ data: 1, error: null }));

  const DWIE_KWOTY = {
    p_tenant: T, p_miesiac: '2026-11-01',
    p_kwoty: [
      { rodzaj: 'zus_spoleczne', kwota_gr: 42_086, termin: '2026-12-21', zrodlo: 'program' },
      { rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: '2026-12-21', zrodlo: 'program' },
    ],
  };

  it('z ekranu: po odpowiedzi „Nie” na każde pytanie zapisuje dwie kwoty policzone na serwerze', async () => {
    await otworz({ tabele: gotowy() });
    expect(zatwierdzPrzycisk()!.disabled).toBe(true);
    for (const nr of [0, 1, 2]) {
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      await zaznacz('Nie', nr);
    }
    await kliknij(zatwierdzPrzycisk());
    expect(m.blad).not.toHaveBeenCalled();
    expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
  });

  describe('dokumenty z ekranu (Z-149)', () => {
    const faktura = (n: number, o: Row = {}) => korekta({ id: id(n), invoice_kind: 'regular', invoice_type: 'VAT', net_total: '1000.00', ...o });

    it('razem z kwotami zapisuje się lista kosztów i przyjętych faktur miesiąca, a z innego miesiąca nic', async () => {
      const euro = koszt(11, { is_reviewed: true, source: 'ocr', gross_amount: '50.00', ocr_extracted_data: { currency: 'EUR' } });
      ustawBaze({ tabele: gotowy({
        expenses: [koszt(10, { is_reviewed: true }), euro, koszt(12, { is_reviewed: true, issue_date: '2026-10-31' })],
        invoices: [faktura(63), faktura(64, { currency: 'EUR' }), faktura(65, { issue_date: '2026-10-31' })],
      }) });
      expect(await zatwierdz()).toEqual({ success: true });
      const [, argumenty] = m.zapisz.mock.calls.find(([nazwa]) => nazwa === 'biuro_zatwierdz_miesiac_sprawdzony')!;
      expect((argumenty as Row).p_dokumenty).toEqual({
        koszty: [{ id: id(10), kwota_gr: 12_300, waluta: 'PLN' }, { id: id(11), kwota_gr: 5_000, waluta: 'EUR' }],
        sprzedaz: [{ id: id(63), kwota_gr: 100_000 }, { id: id(64), kwota_gr: null }],
      });
    });

    it('inna faktura na tę samą kwotę po otwarciu strony zatrzymuje zatwierdzenie, bo lista byłaby inna niż na ekranie', async () => {
      ustawBaze({ tabele: gotowy({ invoices: [faktura(63)] }) });
      const skrot = await skrotEkranu();
      ustawBaze({ tabele: gotowy({ invoices: [faktura(64)] }) });
      expect(await zatwierdz({ skrot })).toEqual({ success: false, error: ZMIANA });
      expect(zapisaneKwoty()).toEqual([]);
    });
  });

  it('kwota podmieniona w żądaniu nie ma wpływu na zapis', async () => {
    ustawBaze({ tabele: gotowy() });
    const podmiana = { rodzaj: 'zus_spoleczne', kwota_gr: 1, termin: '2027-01-01' };
    expect(await zatwierdz({ kwoty: [podmiana], p_kwoty: [podmiana], kwotaGr: 1 })).toEqual({ success: true });
    expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
  });

  it('dziennik mówi, kto i na co odpowiedział, zanim kwoty się zapiszą; bez wpisu nie ma zatwierdzenia', async () => {
    ustawBaze({ tabele: gotowy() });
    m.dziennik.mockResolvedValue(false);
    expect(await zatwierdz()).toEqual({ success: false, error: 'Nie udało się zapisać. Spróbuj ponownie za chwilę.' });
    expect(zapisaneKwoty()).toEqual([]);
    m.dziennik.mockResolvedValue(true);
    expect((await zatwierdz()).success).toBe(true);
    // Klient czyta dziennik swojej firmy, a kwot przed wysłaniem ma nie znać.
    expect(m.dziennik).toHaveBeenLastCalledWith({
      action: 'biuro.approval_questions_answered', tenantId: T, userId: id(2), entityType: 'tenant', entityId: T, metadata: { miesiac: '2026-11-01', odpowiedzi: NIE },
    });
  });

  it('błąd kontroli JPK nie wstrzymuje zatwierdzenia (Z-167)', async () => {
    const biuro_kontrole_jpk = [kontrola({ tryb: 'dopasowanie', zgodnych: 2, bledow: 1, faktur_miesiaca: 0 })] as unknown as Row[];
    ustawBaze({ tabele: gotowy({ biuro_kontrole_jpk }) });
    expect(await zatwierdz()).toEqual({ success: true });
    expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
  });

  describe('„Dokumenty kompletne” na stronie klienta bez KSeF (Z-167)', () => {
    const POWOD = 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.';
    const KOMPLETNE = 'Dokumenty tego miesiąca są oznaczone jako kompletne.';
    const oznacz = () => przycisk('Dokumenty kompletne', sekcjaZatwierdzenia());
    const cofnij = () => przycisk('Cofnij komplet', sekcjaZatwierdzenia());
    /** Baza z prawdziwym skutkiem `biuro_oznacz_dokumenty`: wiersz miesiąca pamięta komplet. Zwraca odświeżenie strony, które po akcji robi Next. */
    const otworzBezKsef = async (miesiac: Row = zapisMiesiaca(), o: MemoryTables = {}) => {
      const tabele = gotowy({ biuro_miesiace: [miesiac], ...o });
      m.zapisz.mockImplementation(async (nazwa: string, a: Row) => {
        if (nazwa === 'biuro_oznacz_dokumenty') miesiac.dokumenty_komplet_o = a.p_komplet ? '2026-12-10T12:00:00Z' : null;
        return { data: 1, error: null };
      });
      await otworz({ tabele, ksef: false });
      return async () => {
        const element = await strona();
        await act(async () => root.render(element));
      };
    };

    it('po kliknięciu powód znika i miesiąc da się zatwierdzić, a cofnięcie przywraca powód', async () => {
      const odswiez = await otworzBezKsef();
      expect(sekcjaZatwierdzenia().textContent).toContain(POWOD);
      expect(sekcjaZatwierdzenia().textContent).not.toContain('na liście klientów');
      for (const nr of [0, 1, 2]) await zaznacz('Nie', nr);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);

      await kliknij(oznacz());
      expect(m.zapisz).toHaveBeenCalledWith('biuro_oznacz_dokumenty', { p_tenant: T, p_miesiac: '2026-11-01', p_komplet: true });
      expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
      expect(m.revalidate).toHaveBeenCalledWith('/biuro/klienci');
      await odswiez();
      expect(sekcjaZatwierdzenia().textContent).not.toContain(POWOD);
      expect(sekcjaZatwierdzenia().textContent).toContain(KOMPLETNE);
      expect(oznacz()).toBeNull();
      // Odpowiedzi biura zostały, więc nie ma drugiego klikania.
      expect(zatwierdzPrzycisk()!.disabled).toBe(false);

      vi.setSystemTime(new Date('2026-12-10T12:01:00Z'));
      await kliknij(cofnij());
      await odswiez();
      expect(sekcjaZatwierdzenia().textContent).toContain(POWOD);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);

      vi.setSystemTime(new Date('2026-12-10T12:02:00Z'));
      await kliknij(oznacz());
      await odswiez();
      await kliknij(zatwierdzPrzycisk());
      expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
    });

    it('po zatwierdzeniu komplet dalej da się cofnąć i oznaczyć, jak na liście', async () => {
      const kwota = (rodzaj: string, kwota_gr: number, n: number): Row => ({
        id: id(n), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21',
        zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: null, zaplacono_o: null, zaplacil: null,
      });
      const miesiac = zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4), dokumenty_komplet_o: '2026-12-04T10:00:00Z' });
      const odswiez = await otworzBezKsef(miesiac, { biuro_kwoty: [kwota('zus_spoleczne', 42_086, 70), kwota('zdrowotna', 49_835, 71)] });
      expect(sekcjaZatwierdzenia().textContent).not.toContain('Po zatwierdzeniu doszło:');
      await kliknij(cofnij());
      await odswiez();
      expect(sekcjaZatwierdzenia().textContent).toContain(`Po zatwierdzeniu doszło:${POWOD}`);
      expect(oznacz()).not.toBeNull();
      expect(zatwierdzPrzycisk()).toBeNull();
    });

    it('kliknięcie tuż po odświeżeniu strony nie cofa kompletu, choć odpowiedź akcji przyszła dawno', async () => {
      const odswiez = await otworzBezKsef();
      await kliknij(oznacz());
      vi.setSystemTime(new Date('2026-12-10T12:00:05Z'));
      await odswiez();
      await kliknij(cofnij());
      expect(m.zapisz.mock.calls.filter(([nazwa]) => nazwa === 'biuro_oznacz_dokumenty')).toHaveLength(1);
      vi.setSystemTime(new Date('2026-12-10T12:00:06Z'));
      await kliknij(cofnij());
      expect(m.zapisz).toHaveBeenLastCalledWith('biuro_oznacz_dokumenty', { p_tenant: T, p_miesiac: '2026-11-01', p_komplet: false });
    });

    it('przy wygasłym certyfikacie powód i przycisk stoją razem', async () => {
      await otworz({ tabele: gotowy(), wygaslO: WYGASL_O });
      expect(sekcjaZatwierdzenia().textContent).toMatch(/wygasł certyfikat klienta\..*oznacz je jako kompletne\./);
      expect(oznacz()).not.toBeNull();
    });

    it('bez KSeF i bez kompletu zatwierdzenie odmawia, więc w miesiącu z wysłanymi kwotami biuro dokumenty już potwierdziło (Z-177)', async () => {
      ustawBaze({ tabele: gotowy(), ksef: false });
      expect(await zatwierdz()).toEqual({ success: false, error: POWOD });
      expect(zapisaneKwoty()).toEqual([]);
      ustawBaze({ tabele: gotowy({ biuro_miesiace: [zapisMiesiaca({ dokumenty_komplet_o: '2026-12-02T10:00:00Z' })] }), ksef: false });
      expect(await zatwierdz()).toEqual({ success: true });
      expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
    });

    it('po wysłaniu kwot cofnięty komplet przywraca powód, a ponownie oznaczony go zdejmuje (Z-177)', async () => {
      const kwota = (rodzaj: string, kwota_gr: number, n: number): Row => ({
        id: id(n), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21',
        zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: '2026-12-06T10:00:00Z', zaplacono_o: null, zaplacil: null,
      });
      const miesiac = zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4), kwoty_wyslano_o: '2026-12-06T10:00:00Z', dokumenty_komplet_o: '2026-12-04T10:00:00Z' });
      const audit_logs: Row[] = [];
      const odswiez = await otworzBezKsef(miesiac, { biuro_kwoty: [kwota('zus_spoleczne', 42_086, 70), kwota('zdrowotna', 49_835, 71)], audit_logs });
      /** Wpis, który przy tym zapisie dopisuje baza (00244). */
      const wDzienniku = (komplet: boolean) =>
        audit_logs.push({ id: id(90 + audit_logs.length), tenant_id: T, action: 'biuro.documents_marked', metadata: { miesiac: '2026-11-01', komplet }, created_at: new Date().toISOString() });
      await kliknij(cofnij());
      wDzienniku(false);
      await odswiez();
      expect(sekcjaZatwierdzenia().textContent).toContain(`Po zatwierdzeniu doszło:${POWOD}`);
      vi.setSystemTime(new Date('2026-12-10T12:01:00Z'));
      await kliknij(oznacz());
      wDzienniku(true);
      await odswiez();
      expect(sekcjaZatwierdzenia().textContent).not.toContain('Po zatwierdzeniu doszło:');
      expect(sekcjaZatwierdzenia().textContent).toContain(KOMPLETNE);
    });

    it('przycisk jest też przy „Zatwierdź ponownie”', async () => {
      const kwoty = ['zus_spoleczne', 'zdrowotna'].map((rodzaj, i) => ({
        id: id(70 + i), biuro_id: id(9), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr: 40_000, termin: '2026-12-21',
        zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: null, zaplacono_o: null, zaplacil: null,
      }));
      await otworzBezKsef(zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) }), { biuro_kwoty: kwoty });
      expect(zatwierdzPrzycisk()!.textContent).toBe('Zatwierdź ponownie');
      expect(oznacz()).not.toBeNull();
    });

    it('odmowa bazy zostawia powód i przycisk z komunikatem', async () => {
      await otworz({ tabele: gotowy(), ksef: false });
      m.zapisz.mockResolvedValue({ data: null, error: { message: 'insufficient_role', code: '42501' } });
      await kliknij(oznacz());
      expect(m.blad).toHaveBeenCalledWith('Nie masz już dostępu do tej firmy. Odśwież stronę.');
      expect(sekcjaZatwierdzenia().textContent).toContain(POWOD);
      expect((oznacz() as HTMLButtonElement).disabled).toBe(false);
    });

    it('przycisku nie ma przy firmie z KSeF ani wtedy, gdy nie wiadomo, czy jest komplet', async () => {
      await otworz({ tabele: gotowy() });
      expect([oznacz(), cofnij()]).toEqual([null, null]);
      await otworz({ tabele: gotowy(), ksef: false, pada: ['biuro_miesiace'] });
      expect([oznacz(), cofnij()]).toEqual([null, null]);
    });
  });

  describe('przeszkody, także przy wywołaniu akcji wprost', () => {
    const przeszkoda = async (u: Ustawienia, powod: string, miesiac = '2026-11') => {
      ustawBaze(u);
      const wynik = await zatwierdz({ miesiac });
      expect(wynik.success ? null : wynik.error).toContain(powod);
      expect(zapisaneKwoty()).toEqual([]);
      expect(m.dziennik).not.toHaveBeenCalled();
      const element = await strona(T, miesiac);
      await act(async () => root.render(element));
      return zatwierdzPrzycisk();
    };

    it.each<[string, Ustawienia, string]>([
      ['otwarte pytanie do klienta', { tabele: gotowy({ flo_proposals: [karta('payment.unknown', { month: '2026-11' })] }) }, '1 pytanie do klienta czeka na odpowiedź.'],
      ['nieopisany koszt z KSeF', { tabele: gotowy({ expenses: [koszt(10, { source: 'ksef_inbox', ksef_invoice_id: id(510), faktura: { currency: 'PLN' } })] }) }, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
      ['odrzucona faktura sprzedaży z marca', { tabele: gotowy({ invoices: [odrzucona] }) }, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
      ['wygasły certyfikat', { tabele: gotowy(), wygaslO: WYGASL_O }, 'Od 10.11.2026 faktury z KSeF nie spływają, bo tego dnia wygasł certyfikat klienta. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.'],
      ['firma niepołączona z KSeF', { tabele: gotowy(), ksef: false }, 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.'],
      ['nieodczytane koszty', { tabele: gotowy(), pada: ['expenses'] }, 'Nie udało się odczytać kosztów.'],
      ['nieodczytana sprzedaż', { tabele: gotowy(), pada: ['invoices'] }, 'Nie udało się odczytać faktur sprzedaży.'],
      ['nieodczytane pytania', { tabele: gotowy(), pada: ['flo_proposals'] }, 'Nie udało się odczytać pytań do klienta.'],
      ['nieodczytane połączenie z KSeF', { tabele: gotowy(), pada: ['biuro_stan_miesiaca'] }, 'Nie udało się odczytać nazwy firmy ani połączenia z KSeF.'],
      ['nieodczytany zapis miesiąca', { tabele: gotowy(), pada: ['biuro_miesiace'] }, 'Nie udało się odczytać, co biuro już sprawdziło w tym miesiącu.'],
    ])('%s', async (_opis, u, powod) => {
      const przyciskEkranu = await przeszkoda(u, powod);
      expect(przyciskEkranu!.disabled).toBe(true);
      expect(sekcjaZatwierdzenia().textContent).toContain(powod);
    });

    it.each([
      ['składek społecznych', [brak('zus_spoleczne', 'Brakuje profilu.'), SKLADKI[1]], 'Wpisz kwotę: składki społeczne ZUS.'],
      ['składki zdrowotnej', [SKLADKI[0], brak('zdrowotna', 'Brakuje przychodu.')], 'Wpisz kwotę: składka zdrowotna.'],
    ])('brak kwoty %s', async (_opis, pozycje, powod) => {
      m.tenMiesiac.mockResolvedValue(wyliczenie(pozycje));
      expect((await przeszkoda({ tabele: gotowy() }, powod))!.disabled).toBe(true);
    });

    it.each<[string, () => void, string]>([
      ['tylko jedna składka w wyliczeniu', () => m.tenMiesiac.mockResolvedValue(wyliczenie([SKLADKI[0]])), 'Wpisz kwotę: składka zdrowotna.'],
      ['wyliczenie bez żadnych danych', () => m.tenMiesiac.mockResolvedValue(null), 'Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.'],
    ])('%s: nie zapisuje się ani jedna kwota', async (_opis, ustaw, powod) => {
      ustaw();
      expect((await przeszkoda({ tabele: gotowy() }, powod))!.disabled).toBe(true);
    });

    it('działalność bez wyliczenia w danych: obie składki blokują, a skrótu nie ma', () => {
      const bezWyliczenia = dane({ wyliczenie: ok(null) });
      expect(przeszkody(bezWyliczenia, new Date())).toEqual(['Składki społeczne ZUS: brak kwoty. Nie udało się jej policzyć.', 'Składka zdrowotna: brak kwoty. Nie udało się jej policzyć.']);
      expect([kwotyDoZapisu(bezWyliczenia), skrotMiesiaca(bezWyliczenia)]).toEqual([[], null]);
    });

    it('awaria wyliczenia', async () => {
      m.tenMiesiac.mockRejectedValue(new Error('awaria'));
      expect((await przeszkoda({ tabele: gotowy() }, 'Nie udało się odczytać wyliczenia składek.'))!.disabled).toBe(true);
    });

    it('miesiąc, który trwa (zegar testu stoi na 10 grudnia 2026)', async () => {
      expect((await przeszkoda({ tabele: gotowy({ expenses: [] }) }, 'Miesiąc zatwierdza się po jego zakończeniu', '2026-12'))!.disabled).toBe(true);
    });

    it('spółka: akcja odmawia sama, a na stronie nie ma przycisku', async () => {
      ustawBaze({ rodzaj: 'spolka', tabele: gotowy() });
      const wynik = await zatwierdz();
      expect(wynik).toEqual({ success: false, error: 'Miesiąca spółki nie zatwierdza się w FaktWay, bo składek właściciela dla spółki nie liczymy.' });
      expect(zapisaneKwoty()).toEqual([]);
      await otworz({ rodzaj: 'spolka', tabele: gotowy() });
      expect(sekcja('Zatwierdzenie miesiąca')).toBeNull();
    });
  });

  describe('przychód od stycznia u nowego klienta biura (Z-121)', () => {
    /** Biuro prowadzi firmę od 4 grudnia 2026, więc pierwszy miesiąc to listopad, a program zna tylko część roku. */
    const nowy = (tabele: MemoryTables = {}) => gotowy({ biuro_klienci: [powiazanie(id(3), T, '2026-12-04T10:00:00Z')], tenants: [{ id: T, business_started_on: '2019-05-01' }], ...tabele });
    const zdrowotna = () => sekcja('Kwoty')!.querySelectorAll('li')[1]!.textContent!;
    const POWOD =
      'Kwoty składki zdrowotnej nie pokazujemy, bo jej próg zależy od przychodu od 1 stycznia 2026, a biuro prowadzi firmę w FaktWay od rozliczenia za listopad 2026 i nie wiemy, czy jest tu cały wcześniejszy przychód.';

    it('„brak” z powodem przy kwocie, a na liście kontrolnej i w przeszkodach krótko, a „Sprawdzone” zapisuje potwierdzenie', async () => {
      await otworz({ tabele: nowy() });
      expect(zdrowotna()).toContain(`Brak kwoty. ${POWOD}`);
      expect(zdrowotna()).not.toContain('498,35');
      expect(sekcja('Lista kontrolna')!.textContent).toContain('Policzone składki: 1 z 2.uwaga');
      expect(sekcjaZatwierdzenia().textContent).toContain('Wpisz kwotę: składka zdrowotna.');
      expect(tekst().split(POWOD)).toHaveLength(2);
      expect(sekcjaZatwierdzenia().textContent).toContain('1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
      expect((await zatwierdz()).success).toBe(false);

      expect(wyjatkiNaEkranie()).toHaveLength(1);
      const tresc = wyjatkiNaEkranie()[0]!.textContent!;
      for (const co of ['sprzed współpracy', 'z kasy', 'z innego programu', 'z drugiej działalności na ryczałcie', 'wpisz przy składce zdrowotnej kwotę']) expect(tresc).toContain(co);
      expect(przycisk('Otwórz ewidencję: Przychód od stycznia')).not.toBeNull();
      m.zapisz.mockResolvedValue({ data: null, error: null });
      await kliknij(przycisk('Sprawdzone: Przychód od stycznia'));
      const klucz = `przychod-od-stycznia:2026:2026-11:${id(3)}`;
      expect(m.zapisz).toHaveBeenCalledWith('biuro_sprawdz_wyjatek', { p_tenant: T, p_miesiac: '2026-11-01', p_klucz: klucz });

      m.zapisz.mockResolvedValue({ data: 1, error: null });
      await otworz({ tabele: nowy({ biuro_miesiace: [zapisMiesiaca({ miesiac: '2026-10-01', sprawdzone_wyjatki: [klucz] })] }) });
      expect(zdrowotna()).toMatch(/498,35\szł/);
      expect(wyjatkiNaEkranie()).toHaveLength(0);
      expect(await zatwierdz()).toEqual({ success: true });
    });

    it('zatwierdzenie podaje bazie, na czym się opiera: pozycje sprawdzone w tym miesiącu i przychód potwierdzony w innym (00292)', async () => {
      const klucz = `przychod-od-stycznia:2026:2026-11:${id(3)}`;
      ustawBaze({ tabele: nowy({ biuro_miesiace: [zapisMiesiaca({ id: id(902), miesiac: '2026-10-01', sprawdzone_wyjatki: [klucz, 'koszt:z-pazdziernika:1'] }), zapisMiesiaca({ sprawdzone_wyjatki: ['koszt:z-listopada:1'] })] }) });
      expect(await zatwierdz()).toEqual({ success: true });
      const [, argumenty] = m.zapisz.mock.calls.find(([nazwa]) => nazwa === 'biuro_zatwierdz_miesiac_sprawdzony')!;
      expect((argumenty as Row).p_sprawdzone).toEqual(['koszt:z-listopada:1', klucz]);
      m.zapisz.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'amounts_changed' } });
      expect(await zatwierdz()).toEqual({ success: false, error: ZMIANA });
    });

    it('kwota z programu biura zastępuje potwierdzenie: wyjątku nie ma i miesiąc da się zatwierdzić', async () => {
      const wpisana = { id: id(81), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', rodzaj: 'zdrowotna', kwota_gr: 83_058, wpisal: null, wpisano_o: '2026-12-05T10:00:00Z', wycofal: null, wycofano_o: null };
      await otworz({ tabele: nowy({ biuro_kwoty_wpisane: [wpisana] }) });
      expect(wyjatkiNaEkranie()).toHaveLength(0);
      expect(await zatwierdz()).toEqual({ success: true });
      expect(zapisaneKwoty()[0]!.p_kwoty).toContainEqual({ rodzaj: 'zdrowotna', kwota_gr: 83_058, termin: '2026-12-21', zrodlo: 'biuro' });
    });
  });

  it.each<[string, Ustawienia]>([
    ['wygasły certyfikat i oznaczony komplet', { tabele: gotowy({ biuro_miesiace: [zapisMiesiaca({ dokumenty_komplet_o: '2026-12-02T10:00:00Z' })] }), wygaslO: WYGASL_O }],
    ['ważny certyfikat bez kompletu', { tabele: gotowy() }],
    ['karta nieudanego zdjęcia (`buildOcrFailedProposal`)', { tabele: gotowy({ flo_proposals: [karta('expense.review', { ocrJobId: id(63), failed: 1 })] }) }],
    ['zbiorcza karta skrzynki KSeF (`expense-inbox.ts`)', { tabele: gotowy({ flo_proposals: [karta('expense.review', { periodKey: '2026-11-15', documentIds: [id(10)], needsDecisionIds: [id(10)] })] }) }],
    ['nieopisany koszt sprawdzony przez biuro', {
      tabele: gotowy({ expenses: [koszt(10, { source: 'ksef_inbox', ksef_invoice_id: id(510), faktura: { currency: 'PLN' } })], biuro_miesiace: [zapisMiesiaca({ sprawdzone_wyjatki: [`koszt:${id(10)}:12300`] })] }),
    }],
    // Z-076: kwoty są tu podstawione. Przy prawdziwym odczycie brak składki zdrowotnej wstrzymuje miesiąc i wysłanie (`biuro-wysylka`, `korekta-przyczyna-miesiac`).
    ['korekta bez przyczyny nie jest pozycją listy', { tabele: gotowy({ invoices: [korekta()] }) }],
    ['dawny sprawdzony wyjątek korekty', { tabele: gotowy({ invoices: [korekta()], biuro_miesiace: [zapisMiesiaca({ sprawdzone_wyjatki: [`korekta:${id(61)}:-5005`] })] }) }],
    ['odrzucona faktura sprawdzona przez biuro', { tabele: gotowy({ invoices: [odrzucona], biuro_miesiace: [zapisMiesiaca({ sprawdzone_wyjatki: [`nieprzyjeta:${id(61)}:10000`] })] }) }],
    ['korekta z przyczyną', { tabele: gotowy({ invoices: [korekta({ correction_cause: 'nowa_okolicznosc' })] }) }],
  ])('nie blokuje: %s', async (_opis, u) => {
    ustawBaze(u);
    expect(await zatwierdz()).toEqual({ success: true });
    expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
  });

  describe('pytania, których program sam nie rozstrzygnie', () => {
    const BEZ_ODPOWIEDZI = 'Przed zatwierdzeniem odpowiedz na pytania nad przyciskiem.';
    it.each<[string, Record<string, string>, string]>([
      ['bez odpowiedzi o sprzedaż i zawieszenie', { ...NIE, sprzedaz_albo_zawieszenie: '' }, BEZ_ODPOWIEDZI],
      ['bez odpowiedzi o wyższe składki', { ...NIE, wyzsze_skladki: '' }, BEZ_ODPOWIEDZI],
      ['bez odpowiedzi o wakacje składkowe i zasiłek', { ...NIE, wakacje_albo_zasilek: '' }, 'możesz wpisać przy składkach społecznych ZUS kwotę z programu biura, także 0,00 zł.'],
      ['„tak” o sprzedaż i zawieszenie', { ...NIE, sprzedaz_albo_zawieszenie: 'tak' }, 'Sprzedaż takiej rzeczy oznacz przy jej fakturze'],
      ['„tak” o wyższe składki', { ...NIE, wyzsze_skladki: 'tak' }, 'Kwotę tej składki ma program biura.'],
      ['„tak” o wakacje składkowe i zasiłek', { ...NIE, wakacje_albo_zasilek: 'tak' }, 'wpisz kwotę z programu biura, także 0,00 zł'],
    ])('%s: odmowa z powodem, bez zapisu i bez śladu „nie”', async (_opis, odpowiedzi, powod) => {
      ustawBaze({ tabele: gotowy() });
      // Pusty tekst w tabeli to pytanie bez odpowiedzi.
      const wynik = await zatwierdz({ odpowiedzi: Object.fromEntries(Object.entries(odpowiedzi).filter(([, o]) => o !== '')) });
      expect(wynik.success ? null : wynik.error).toContain(powod);
      expect(zapisaneKwoty()).toEqual([]);
      expect(m.dziennik).not.toHaveBeenCalled();
    });

    it('próg z przychodu poprzedniego roku jest w pytaniu o wyższe składki, a pytań jest dalej trzy (Z-121)', async () => {
      await otworz({ tabele: gotowy() });
      expect(sekcjaZatwierdzenia().textContent).toMatch(/Czy od 01\.01\.2026 do 30\.11\.2026 klient zapłacił więcej niż pełne składki społeczne za siebie .* albo wybrał na 2026 rok próg składki zdrowotnej z przychodu poprzedniego roku\?/);
      expect(sekcjaZatwierdzenia().querySelectorAll('[role="radiogroup"]')).toHaveLength(3);
      await zaznacz('Tak', 1);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      expect(sekcjaZatwierdzenia().textContent).toContain('a FaktWay liczy go tylko z przychodu tego roku');
    });

    it('„Tak” na ekranie blokuje przycisk i pokazuje, co zrobić; pytania mówią o miesiącach do końca listopada', async () => {
      await otworz({ tabele: gotowy() });
      await zaznacz('Nie', 1);
      await zaznacz('Tak', 0);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      expect(sekcjaZatwierdzenia().textContent).toContain('Rok z zawieszeniem albo zakończeniem działalności rozlicz w swoim programie.');
      expect(sekcjaZatwierdzenia().textContent).toContain('Czy od 01.01.2026 do 30.11.2026 klient sprzedał rzecz używaną w firmie');
      // Zawieszenie od listopada poprzedniego roku też zmienia składkę, więc „zawiesił w tym okresie” by nie wystarczyło.
      // R-0096-v2, warunek W1: przy zakończeniu w trakcie miesiąca podstawa jest proporcjonalna do dni, więc kwota za cały miesiąc byłaby za wysoka.
      expect(sekcjaZatwierdzenia().textContent).toContain('miał zawieszoną działalność, choćby przez część tego czasu, także gdy zawiesił ją wcześniej, albo ją zakończył?');
    });

    it('„Tak” o wakacjach składkowych i zasiłku od razu zamienia kwotę programu na „brak” z polem, a „Nie” ją przywraca (Z-150)', async () => {
      await otworz({ tabele: gotowy() });
      const wiersze = () => [...sekcja('Kwoty')!.querySelectorAll('li')].slice(0, 2);
      const przed = wiersze().map((w) => w.textContent);
      expect(przed[0]).toContain('420,86 zł, termin 21.12.2026');
      await zaznacz('Tak', 2);
      expect(wiersze()[0]!.textContent).toContain(`Brak kwoty. ${BRAK_PO_ZASILKU}`);
      expect(wiersze()[0]!.textContent).not.toContain('420,86');
      expect(wiersze()[0]!.querySelectorAll('input')).toHaveLength(1);
      expect(wiersze()[1]!.textContent).toBe(przed[1]);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      await zaznacz('Nie', 2);
      expect(wiersze().map((w) => w.textContent)).toEqual(przed);
      // „Tak” na inne pytanie nie rusza kwoty.
      await zaznacz('Tak', 0);
      expect(wiersze().map((w) => w.textContent)).toEqual(przed);
    });

    it('bez odpowiedzi powód stoi przy przycisku i czyta go czytnik ekranu, a po ostatniej odpowiedzi znika (Z-144)', async () => {
      await otworz({ tabele: gotowy() });
      for (const nr of [0, 1, 2]) {
        expect(opisPrzycisku()).toBe(BEZ_ODPOWIEDZI);
        await zaznacz('Nie', nr);
      }
      expect(sekcjaZatwierdzenia().textContent).not.toContain(BEZ_ODPOWIEDZI);
      expect(zatwierdzPrzycisk()!.hasAttribute('aria-describedby')).toBe(false);
      // „Tak” to też odpowiedź: powodem jest wtedy to, co stoi pod pytaniem.
      await zaznacz('Tak', 0);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      expect(sekcjaZatwierdzenia().textContent).not.toContain(BEZ_ODPOWIEDZI);
      expect(opisPrzycisku()).toMatch(/^Tego miesiąca nie można teraz zatwierdzić\. Sprzedaż takiej rzeczy oznacz/);
    });

    it('przy innej przeszkodzie są oba powody, a po odpowiedziach zostaje ona (Z-144)', async () => {
      await otworz({ tabele: gotowy(), ksef: false });
      expect(opisPrzycisku()).toContain('Firma nie jest połączona z KSeF');
      expect(opisPrzycisku()).toContain(BEZ_ODPOWIEDZI);
      for (const nr of [0, 1, 2]) await zaznacz('Nie', nr);
      expect(opisPrzycisku()).toContain('Firma nie jest połączona z KSeF');
      expect(opisPrzycisku()).not.toContain(BEZ_ODPOWIEDZI);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
    });

    it.each<[string, unknown[], string]>([
      ['skala', SKLADKI, 'skala'],
      ['podatek liniowy', SKLADKI, 'liniowy'],
      ['ryczałt z „brakiem” zdrowotnej', [SKLADKI[0], brak('zdrowotna', 'Brakuje przychodu.')], 'ryczalt'],
    ])('%s: nie ma pytania o wyższe składki', async (_opis, pozycje, forma) => {
      m.tenMiesiac.mockResolvedValue(wyliczenie(pozycje, { miesiac: '2026-11', profil: { forma }, zdrowotna: { przychodNarastajacoGr: 0 } }));
      await otworz({ tabele: gotowy() });
      // O sprzedaż i zawieszenie oraz o wakacje składkowe i zasiłek.
      expect(sekcjaZatwierdzenia().querySelectorAll('[role="radiogroup"]')).toHaveLength(2);
      expect(sekcjaZatwierdzenia().textContent).not.toContain('więcej niż pełne składki');
    });
  });

  it.each<[string, () => void]>([
    ['kwota kosztu', () => ustawBaze({ tabele: gotowy({ expenses: [koszt(10, { is_reviewed: true, gross_amount: '124.00' })] }) })],
    ['nowy koszt', () => ustawBaze({ tabele: gotowy({ expenses: [koszt(10, { is_reviewed: true }), koszt(11, { is_reviewed: true })] }) })],
    ['nowa sprzedaż', () => ustawBaze({ tabele: gotowy({ invoices: [korekta({ invoice_kind: 'regular', invoice_type: 'VAT', net_total: '100.00' })] }) })],
    ['nowa korekta bez przyczyny', () => ustawBaze({ tabele: gotowy({ invoices: [korekta()] }) })],
    ['kwota składki', () => m.tenMiesiac.mockResolvedValue(wyliczenie([{ ...SKLADKI[0], kwotaGr: 42_087, spoleczneBezFpGr: 42_087 }, SKLADKI[1]]))],
  ])('zmiana między otwarciem a kliknięciem to odmowa i świeża strona: %s', async (_opis, zmien) => {
    ustawBaze({ tabele: gotowy() });
    const skrot = await skrotEkranu();
    zmien();
    expect(await zatwierdz({ skrot })).toEqual({ success: false, error: ZMIANA });
    expect(zapisaneKwoty()).toEqual([]);
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
  });

  it.each<[string, () => void, string]>([
    ['firma spoza biura', () => ustawBaze({ tabele: gotowy(), klienci: [] }), 'Nie masz już dostępu do tej firmy. Odśwież stronę.'],
    ['klient, który nie pracuje w biurze', () => ustawBaze({ tabele: gotowy(), biura: [] }), 'Panel biura jest niedostępny. Odśwież stronę.'],
    ['odmowa bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } }), 'Nie masz już dostępu do tej firmy. Odśwież stronę.'],
    ['awaria bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { message: 'awaria' } }), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
    ['awaria zapisu policzonych kwot', () => m.policzone.mockResolvedValue({ error: { code: 'XX000', message: 'awaria' } }), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
    ['brak drugiego składnika', () => m.sesja.mockRejectedValue(new ActionAuthError('Wymagana weryfikacja dwuetapowa')), 'Wymagana weryfikacja dwuetapowa'],
  ])('%s: odmowa z komunikatem', async (_opis, ustaw, error) => {
    ustawBaze({ tabele: gotowy() });
    const skrot = await skrotEkranu();
    ustaw();
    expect(await zatwierdzMiesiacAction({ tenantId: T, miesiac: '2026-11', skrot, odpowiedzi: NIE })).toEqual({ success: false, error });
    expect(m.revalidate).not.toHaveBeenCalled();
  });

  it('kwota zmieniona w ułamku sekundy przed zapisem: baza odmawia, a ekran prosi o sprawdzenie', async () => {
    ustawBaze({ tabele: gotowy() });
    m.zapisz.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'amounts_changed' } });
    expect(await zatwierdz()).toEqual({ success: false, error: ZMIANA });
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
  });

  describe('zatwierdzony miesiąc', () => {
    const kwota = (rodzaj: string, kwota_gr: number, o: Row = {}): Row => ({
      id: id(rodzaj === 'zdrowotna' ? 71 : 70), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr, termin: '2026-12-21',
      zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: null, zaplacono_o: null, zaplacil: null, ...o,
    });
    const zatwierdzony = (o: { zus?: number; biuro?: string | null } = {}): MemoryTables => gotowy({
      biuro_miesiace: [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) })],
      biuro_kwoty: [kwota('zus_spoleczne', o.zus ?? 42_086, { biuro_id: o.biuro === undefined ? id(3) : o.biuro }), kwota('zdrowotna', 49_835, { biuro_id: o.biuro === undefined ? id(3) : o.biuro })],
      users: [{ id: id(4), name: 'Osoba Testowa' }],
    });

    it('mówi, kto i kiedy, i bez zmian nie prosi o nic więcej', async () => {
      await otworz({ tabele: zatwierdzony() });
      expect(sekcjaZatwierdzenia().textContent).toContain('Miesiąc zatwierdzony 5 grudnia 2026. Zatwierdza: Osoba Testowa.');
      expect(zatwierdzPrzycisk()).toBeNull();
    });

    it('sprawa, która doszła po zatwierdzeniu, stoi na stronie z powodem, bez przycisku i bez „nie można zatwierdzić” (Z-117)', async () => {
      await otworz({ tabele: zatwierdzony(), ksef: false });
      expect([...sekcjaZatwierdzenia().querySelectorAll('li')].map((li) => li.textContent)).toEqual([
        'Firma nie jest połączona z KSeF, więc jej faktury nie spływają. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.',
      ]);
      expect(sekcjaZatwierdzenia().textContent).toContain('Po zatwierdzeniu doszło:');
      expect(sekcjaZatwierdzenia().textContent).not.toContain('Nie można jeszcze zatwierdzić');
      expect(zatwierdzPrzycisk()).toBeNull();
    });

    it.each<[string, Parameters<typeof zatwierdzony>[0], string]>([
      ['kwoty się zmieniły', { zus: 40_000 }, 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone.'],
      ['zatwierdziło poprzednie biuro', { biuro: id(9) }, 'Te kwoty zatwierdziło poprzednie biuro.'],
      ['zatwierdziło biuro, którego już nie ma', { biuro: null }, 'Te kwoty zatwierdziło poprzednie biuro.'],
    ])('„Zatwierdź ponownie”, gdy %s', async (_opis, o, powod) => {
      await otworz({ tabele: zatwierdzony(o) });
      expect(sekcjaZatwierdzenia().textContent).toContain(powod);
      expect(sekcja('Lista kontrolna')!.querySelector('[data-wiersz="zatwierdzenie"]')!.textContent).toContain(powod);
      expect(zatwierdzPrzycisk()!.textContent).toBe('Zatwierdź ponownie');
      expect(await zatwierdz()).toEqual({ success: true });
      expect(zapisaneKwoty()).toEqual([DWIE_KWOTY]);
    });

    it.each<[string, () => void]>([
      ['awaria wyliczenia', () => m.tenMiesiac.mockRejectedValue(new Error('awaria'))],
      ['wyłączony moduł', () => { m.modul = false; }],
      ['„brak” zdrowotnej', () => m.tenMiesiac.mockResolvedValue(wyliczenie([SKLADKI[0], brak('zdrowotna', 'Brakuje przychodu.')]))],
    ])('%s to nie zmiana kwot', async (_opis, ustaw) => {
      ustaw();
      await otworz({ tabele: zatwierdzony() });
      expect(sekcjaZatwierdzenia().textContent).toContain('nie wiemy, czy zatwierdzone są nadal aktualne');
      expect(sekcjaZatwierdzenia().textContent).not.toContain('Dane się zmieniły');
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
    });

    it('nieodczytane zatwierdzone kwoty to przeszkoda, a nie „bez zmian”', async () => {
      await otworz({ tabele: zatwierdzony(), pada: ['biuro_kwoty'] });
      expect(sekcjaZatwierdzenia().textContent).toContain('Nie udało się odczytać zatwierdzonych kwot.');
      expect((await zatwierdz()).success).toBe(false);
    });
  });

  describe('kwota z programu biura (Z-103)', () => {
    const wpisana = (rodzaj: string, kwota_gr: number, o: Row = {}): Row => ({
      id: id(rodzaj === 'zdrowotna' ? 81 : 80), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', rodzaj, kwota_gr,
      wpisal: id(4), wpisano_o: '2026-12-05T10:00:00Z', wycofal: null, wycofano_o: null, ...o,
    });
    const zWpisana = (...wiersze: Row[]) => gotowy({ biuro_kwoty_wpisane: wiersze, users: [{ id: id(4), name: 'Osoba Testowa' }] });
    const skala = () => wyliczenie(SKLADKI, { miesiac: '2026-11', profil: { forma: 'skala' }, zdrowotna: null });
    const bezUstawien = () => ({ ok: false, braki: ['Firma nie ma ustawień podatkowych na ten miesiąc.'], rozliczenia: [], zaplatyReczne: [] });
    const doZapisu = (zus: [number, string], zdrowotna: [number, string]) => ({
      ...DWIE_KWOTY,
      p_kwoty: [
        { rodzaj: 'zus_spoleczne', kwota_gr: zus[0], termin: '2026-12-21', zrodlo: zus[1] },
        { rodzaj: 'zdrowotna', kwota_gr: zdrowotna[0], termin: '2026-12-21', zrodlo: zdrowotna[1] },
      ],
    });
    const wierszeKwot = () => [...sekcja('Kwoty')!.querySelectorAll('li')].map((w) => w.textContent!.replace(/\u00a0/g, ' '));
    const pole = (nr: number) => sekcja('Kwoty')!.querySelectorAll<HTMLInputElement>('input')[nr]!;
    const wpisz = (nr: number, wartosc: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(nr), wartosc);
      pole(nr).dispatchEvent(new Event('input', { bubbles: true }));
    });
    const wywolania = (nazwa: string) => m.zapisz.mock.calls.filter(([n]) => n === nazwa).map(([, argumenty]) => argumenty as Row);
    const wynikAkcji = async (o: Record<string, unknown> = {}) => {
      const w = await zatwierdz(o);
      return w.success ? 'zatwierdzone' : w.error;
    };

    it('obie kwoty z programu biura: zatwierdzenie niczego nie zapisuje kluczem serwera (Z-178)', async () => {
      ustawBaze({ tabele: gotowy({ biuro_kwoty_wpisane: [wpisana('zus_spoleczne', 42_086), wpisana('zdrowotna', 49_835)] }) });
      expect(await wynikAkcji()).toBe('zatwierdzone');
      expect(zapisaneKwoty()[0]!.p_kwoty).toEqual(DWIE_KWOTY.p_kwoty.map((k) => ({ ...k, zrodlo: 'biuro' })));
      expect(m.policzone).not.toHaveBeenCalled();
    });

    it('skala: „brak” zdrowotnej blokuje, a po wpisaniu 858,94 zł idzie ona do zatwierdzenia z terminem z kalendarza', async () => {
      m.tenMiesiac.mockResolvedValue(skala());
      ustawBaze({ tabele: gotowy() });
      expect(await wynikAkcji()).toBe('Wpisz kwotę: składka zdrowotna.');
      ustawBaze({ tabele: zWpisana(wpisana('zdrowotna', 85_894)) });
      expect(await wynikAkcji()).toBe('zatwierdzone');
      expect(zapisaneKwoty()).toEqual([doZapisu([42_086, 'program'], [85_894, 'biuro'])]);
    });

    it('termin 20. dnia dotyczy też przedsiębiorcy z pracownikami: 15. dzień mają osoby prawne (R-0007-v3)', () => {
      const { zus } = terminyNa('2026-12-01')!.liczby;
      expect(zus).toMatchObject({ wartosc: 20, zrodlo: expect.stringContaining('art. 47 ust. 1 pkt 4') });
      expect(zus.uwagi).toContain('Dotyczy każdej osoby fizycznej prowadzącej firmę; 15. dzień jest dla płatników z osobowością prawną (pkt 3).');
    });

    // 20.12.2026 to niedziela, więc termin to poniedziałek 21.12.
    it.each(['Firma zgłasza do ZUS inne osoby.', 'Mały ZUS plus ma podstawę z dochodu.'])('ZUS z „brakiem” (%s): kwota biura go zastępuje', async (powod) => {
      m.tenMiesiac.mockResolvedValue(wyliczenie([brak('zus_spoleczne', powod), SKLADKI[1]]));
      await otworz({ tabele: gotowy() });
      expect(wierszeKwot()[0]).toContain(`Brak kwoty. ${powod}`);
      expect(await wynikAkcji()).toBe('Wpisz kwotę: składki społeczne ZUS.');
      ustawBaze({ tabele: zWpisana(wpisana('zus_spoleczne', 0)) });
      expect(await wynikAkcji()).toBe('zatwierdzone');
      expect(zapisaneKwoty()).toEqual([doZapisu([0, 'biuro'], [49_835, 'program'])]);
    });

    it('firma bez ustawień podatkowych: potrzebne są obie kwoty, jedna nie odblokowuje drugiej ani innych przeszkód', async () => {
      m.tenMiesiac.mockResolvedValue(bezUstawien());
      ustawBaze({ tabele: zWpisana(wpisana('zdrowotna', 85_894)) });
      expect(await wynikAkcji()).toBe('Wpisz kwotę: składki społeczne ZUS.');
      const obie = [wpisana('zus_spoleczne', 120_000), wpisana('zdrowotna', 85_894)];
      ustawBaze({ tabele: { ...zWpisana(...obie), flo_proposals: [karta('payment.unknown', { month: '2026-11' })] } });
      expect(await wynikAkcji()).toBe('1 pytanie do klienta czeka na odpowiedź.');
      expect(zapisaneKwoty()).toEqual([]);
      ustawBaze({ tabele: zWpisana(...obie) });
      expect(await wynikAkcji()).toBe('zatwierdzone');
      expect(zapisaneKwoty()).toEqual([doZapisu([120_000, 'biuro'], [85_894, 'biuro'])]);
    });

    it('nieudany odczyt wyliczenia blokuje także z obiema kwotami i mówi dlaczego', async () => {
      m.tenMiesiac.mockRejectedValue(new Error('awaria'));
      await otworz({ tabele: zWpisana(wpisana('zus_spoleczne', 1), wpisana('zdrowotna', 1)) });
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      expect(sekcjaZatwierdzenia().textContent).toContain('Nie udało się odczytać wyliczenia składek.');
    });

    it('nieodczytane kwoty biura blokują, a kwota programu nie udaje tej do zatwierdzenia', async () => {
      await otworz({ tabele: gotowy(), pada: ['biuro_kwoty_wpisane'] });
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      expect(wierszeKwot().slice(0, 2).join()).not.toMatch(/\d,\d\d zł/);
      expect(sekcja('Kwoty')!.querySelectorAll('input')).toHaveLength(0);
      expect(await wynikAkcji()).toContain('Nie udało się odczytać kwot wpisanych przez biuro.');
      expect(zapisaneKwoty()).toEqual([]);
    });

    it('kwota poprzedniego biura i wycofana nie obowiązują', async () => {
      ustawBaze({ tabele: zWpisana(wpisana('zdrowotna', 1, { biuro_id: id(9) }), wpisana('zus_spoleczne', 2, { wycofano_o: '2026-12-06T10:00:00Z' })) });
      expect(await wynikAkcji()).toBe('zatwierdzone');
      expect(zapisaneKwoty()).toEqual([doZapisu([42_086, 'program'], [49_835, 'program'])]);
    });

    describe('pytania dotyczą kwot programu', () => {
      const SPRZEDAZ = { sprzedaz_albo_zawieszenie: 'nie' };
      it.each<[string, Row, string, string]>([
        ['zdrowotna: bez pytania o wyższe składki', wpisana('zdrowotna', 85_894), 'więcej niż pełne składki', 'wakacje_albo_zasilek'],
        ['ZUS: bez pytania o wakacje i zasiłek', wpisana('zus_spoleczne', 0), 'wakacji składkowych', 'wyzsze_skladki'],
      ])('wpisana kwota, %s', async (_opis, wiersz, nieMa, zostaje) => {
        await otworz({ tabele: zWpisana(wiersz) });
        expect(sekcjaZatwierdzenia().querySelectorAll('[role="radiogroup"]')).toHaveLength(2);
        expect(sekcjaZatwierdzenia().textContent).not.toContain(nieMa);
        const odpowiedzi = { ...SPRZEDAZ, [zostaje]: 'nie' };
        expect(await wynikAkcji({ odpowiedzi })).toBe('zatwierdzone');
        expect(m.dziennik).toHaveBeenLastCalledWith(expect.objectContaining({ userId: id(2), metadata: { miesiac: '2026-11-01', odpowiedzi } }));
      });

      it('po „Tak” o zasiłku: serwer odmawia kwoty programu, a po wpisaniu kwoty biura pytania nie ma i miesiąc zatwierdza się bez odpowiedzi „nie” (Z-150)', async () => {
        await otworz({ tabele: gotowy() });
        await zaznacz('Tak', 2);
        expect(await wynikAkcji({ odpowiedzi: { ...NIE, wakacje_albo_zasilek: 'tak' } })).toContain('Kwoty z FaktWay nie można wtedy zatwierdzić');
        expect(zapisaneKwoty()).toEqual([]);

        // Ta sama strona po zapisie z pola.
        await otworz({ tabele: zWpisana(wpisana('zus_spoleczne', 21_043)) });
        expect(wierszeKwot()[0]).toContain('210,43 zł, termin 21.12.2026. Z programu biura');
        expect(wierszeKwot()[0]).not.toContain(BRAK_PO_ZASILKU);
        expect(sekcjaZatwierdzenia().textContent).not.toContain('wakacji składkowych');
        await zaznacz('Nie', 0);
        await zaznacz('Nie', 1);
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);
        await kliknij(zatwierdzPrzycisk());
        expect(zapisaneKwoty()).toEqual([doZapisu([21_043, 'biuro'], [49_835, 'program'])]);
        const { odpowiedzi } = (m.dziennik.mock.lastCall![0] as { metadata: { odpowiedzi: Row } }).metadata;
        expect(odpowiedzi).toEqual({ sprzedaz_albo_zawieszenie: 'nie', wyzsze_skladki: 'nie' });
      });
    });

    describe('firma z wyłączonym modułem: FaktWay nie liczy jej składek (Z-133)', () => {
      // 20.12.2026 to niedziela, więc termin z kalendarza to poniedziałek 21.12.
      const obie = [wpisana('zus_spoleczne', 120_000), wpisana('zdrowotna', 49_835)];
      const zapisaneObie = doZapisu([120_000, 'biuro'], [49_835, 'biuro']);
      const pytanBiura = () => sekcjaZatwierdzenia().querySelectorAll('[role="radiogroup"]').length;
      beforeEach(() => { m.modul = false; });

      const powody = () => [...sekcjaZatwierdzenia().querySelectorAll('li')].map((li) => li.textContent);
      const wyliczenieNaLiscie = () => sekcja('Lista kontrolna')!.querySelector('[data-wiersz="wyliczenie"]')!.textContent;

      it('z ekranu: puste pole przy obu składkach bez zdania o braku, jedna pozycja nad przyciskiem, a z obiema kwotami zatwierdza się bez żadnego pytania', async () => {
        await otworz({ tabele: gotowy() });
        // Do Z-169 to zdanie stało na stronie pięć razy.
        expect(tekst()).not.toContain('FaktWay nie liczy składek');
        expect(tekst()).not.toContain('Brak kwoty');
        expect(wierszeKwot().slice(0, 2).map((w) => w.split('Kwota z programu biura')[0])).toEqual(['Składki społeczne ZUS', 'Składka zdrowotna']);
        expect([...sekcja('Kwoty')!.querySelectorAll('input')].map((p) => p.value)).toEqual(['', '']);
        expect(wyliczenieNaLiscie()).toBe('WyliczeniePoliczone składki: 0 z 2.brak danych');
        expect(powody()).toEqual(['Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.']);
        expect(opisPrzycisku()).toContain('Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.');
        expect([pytanBiura(), zatwierdzPrzycisk()!.disabled]).toEqual([0, true]);

        await otworz({ tabele: zWpisana(obie[0]!) });
        expect(powody()).toEqual(['Wpisz kwotę: składka zdrowotna.']);
        await otworz({ tabele: zWpisana(obie[1]!) });
        expect(powody()).toEqual(['Wpisz kwotę: składki społeczne ZUS.']);

        await otworz({ tabele: zWpisana(...obie) });
        expect(powody()).toEqual([]);
        expect(wierszeKwot()[0]).toContain('1 200,00 zł, termin 21.12.2026. Z programu biura, ta kwota idzie do zatwierdzenia.');
        expect(pytanBiura()).toBe(0);
        await kliknij(zatwierdzPrzycisk());
        expect(m.blad).not.toHaveBeenCalled();
        expect(zapisaneKwoty()).toEqual([zapisaneObie]);
        // O nic nie pytaliśmy, więc w dzienniku nie ma wpisu o odpowiedziach. Zatwierdzenie zapisuje sama baza.
        expect(m.dziennik).not.toHaveBeenCalled();
        expect(m.tenMiesiac).not.toHaveBeenCalled();
      });

      it('po wycofaniu kwoty, którą klient już dostał, zdanie o tym zostaje przy pustym polu', async () => {
        const wyslana = { id: id(70), tenant_id: T, miesiac: '2026-11-01', biuro_id: id(3), wersja: 1, rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: '2026-12-21', zrodlo: 'biuro', zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: '2026-12-06T10:00:00Z', zaplacono_o: null, zaplacil: null };
        await otworz({ tabele: gotowy({ biuro_kwoty: [wyslana] }) });
        expect(wierszeKwot()[1]).toContain('U klienta jest kwota: 498,35 zł');
        expect(wierszeKwot()[1]).not.toContain('Brak kwoty');
        expect(wierszeKwot()[0]).not.toContain('klient');
      });

      it.each<[string, () => MemoryTables, string, string?]>([
        ['tylko zdrowotna', () => zWpisana(obie[1]!), 'Wpisz kwotę: składki społeczne ZUS.'],
        ['tylko ZUS', () => zWpisana(obie[0]!), 'Wpisz kwotę: składka zdrowotna.'],
        ['otwarte pytanie do klienta', () => ({ ...zWpisana(...obie), flo_proposals: [karta('payment.unknown', { month: '2026-11' })] }), '1 pytanie do klienta czeka na odpowiedź.'],
        // Do Z-136 stała tu korekta bez przyczyny; przy zdrowotnej z programu biura miesiąca już nie wstrzymuje (test niżej).
        ['pozycja „Do obejrzenia”', () => ({ ...zWpisana(...obie), expenses: [koszt(10)] }), '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
        ['miesiąc, który trwa', () => zWpisana(...obie.map((k) => ({ ...k, miesiac: '2026-12-01' }))), 'Miesiąc zatwierdza się po jego zakończeniu, gdy są już wszystkie przychody.', '2026-12'],
      ])('%s: ta sama odmowa co przy włączonym module', async (_opis, tabele, powod, miesiac = '2026-11') => {
        const tylkoTen = tabele();
        if (miesiac === '2026-12') tylkoTen.expenses = [];
        ustawBaze({ tabele: tylkoTen });
        expect(await wynikAkcji({ miesiac, odpowiedzi: {} })).toBe(powod);
        expect(zapisaneKwoty()).toEqual([]);
      });

      it('korekta bez przyczyny i odrzucona faktura nie są do obejrzenia i nie wstrzymują zatwierdzenia (Z-136)', async () => {
        await otworz({ tabele: { ...zWpisana(...obie), invoices: [korekta(), { ...odrzucona, id: id(62) }] } });
        expect(wyjatkiNaEkranie()).toEqual([]);
        await kliknij(zatwierdzPrzycisk());
        expect(zapisaneKwoty()).toEqual([zapisaneObie]);
      });

      it.each([
        ['ryczałt', [profil({ forma: 'ryczalt' })], 1],
        ['skala', [profil({ forma: 'skala' })], 0],
        ['bez ustawień podatkowych', [], 0],
      ])('włączony moduł bez żadnej pozycji, %s: o liście „Do obejrzenia” decyduje forma z ustawień (Z-136)', async (_opis, tax_profiles, ile) => {
        m.modul = true;
        m.tenMiesiac.mockResolvedValue({ ok: false, braki: ['Brak stawek.'], rozliczenia: [], zaplatyReczne: [] });
        await otworz({ tabele: gotowy({ tax_profiles, invoices: [odrzucona] }) });
        expect(wyjatkiNaEkranie()).toHaveLength(ile);
        // Awaria odczytu ustawień: formy nie znamy, więc faktura zostaje do obejrzenia.
        await otworz({ tabele: gotowy({ tax_profiles, invoices: [odrzucona] }), pada: ['tax_profiles'] });
        expect(wyjatkiNaEkranie()).toHaveLength(1);
      });

      it.each<[string, () => void, string]>([
        ['odczyt wyłącznika modułu', () => { m.modul = null; }, 'Nie udało się odczytać wyliczenia składek.'],
        ['odczyt wyliczenia', () => { m.modul = true; m.tenMiesiac.mockRejectedValue(new Error('awaria')); }, 'Nie udało się odczytać wyliczenia składek.'],
      ])('nieudany %s blokuje także z obiema kwotami i nie wygląda jak wyłączony moduł', async (_opis, ustaw, powod) => {
        ustaw();
        await otworz({ tabele: zWpisana(...obie) });
        expect(zatwierdzPrzycisk()!.disabled).toBe(true);
        expect(sekcjaZatwierdzenia().textContent).toContain(powod);
        expect(tekst()).not.toContain('FaktWay nie liczy składek');
        expect(await wynikAkcji()).toContain(powod);
        expect(zapisaneKwoty()).toEqual([]);
        await otworz({ tabele: gotowy() });
        expect(wierszeKwot().slice(0, 2).every((w) => w.includes(powod))).toBe(true);
      });

      /**
       * Art. 47 ust. 1 ustawy o systemie ubezpieczeń społecznych (t.j. Dz.U. 2026 poz. 1474): 15. dzień (pkt 3) mają płatnicy z osobowością
       * prawną, a „do 20 dnia następnego miesiąca” (pkt 4) pozostali, czyli każda osoba fizyczna prowadząca firmę, także z pracownikami.
       */
      it.each([
        ['2026-09', '2026-10-20'],
        ['2026-10', '2026-11-20'],
        // Niedziela 20.12, więc poniedziałek.
        ['2026-11', '2026-12-21'],
      ])('termin kwot biura za %s to %s: tyle samo bez modułu, z modułem i u przedsiębiorcy z pracownikami', async (miesiac, termin) => {
        ustawBaze({ tabele: zWpisana(...obie.map((k) => ({ ...k, miesiac: `${miesiac}-01` }))) });
        const terminy = async () => {
          const wynik = await czytajMiesiacKlienta(T, miesiac);
          return wynik.ok && kwotyDoZapisu(wynik.dane).map((k) => [k.rodzaj, k.termin]);
        };
        const oba = [['zus_spoleczne', termin], ['zdrowotna', termin]];
        expect(await terminy()).toEqual(oba);
        m.modul = true;
        expect(await terminy()).toEqual(oba);
        m.tenMiesiac.mockResolvedValue(wyliczenie([brak('zus_spoleczne', 'Firma zgłasza do ZUS inne osoby.'), SKLADKI[1]]));
        expect(await terminy()).toEqual(oba);
      });

      describe('prawdziwy wyłącznik modułu, obie flagi z bazy', () => {
        const flagi = (firma: boolean, stop: boolean): MemoryTables => ({
          ...zWpisana(...obie),
          tenant_feature_flags: [{ tenant_id: T, ksiegowosc_enabled: firma }],
          global_feature_flags: [{ flag: 'killKsiegowosc', enabled: stop }],
        });
        beforeEach(() => { m.modul = 'prawdziwy'; });

        it.each([['flagi firmy', 'tenant_feature_flags'], ['globalnego stopu', 'global_feature_flags']])('nieudany odczyt %s to odmowa, a nie wyłączony moduł', async (_opis, tabela) => {
          await otworz({ tabele: flagi(false, false), pada: [tabela] });
          expect(zatwierdzPrzycisk()!.disabled).toBe(true);
          expect(tekst()).not.toContain('FaktWay nie liczy składek');
          expect(await wynikAkcji({ odpowiedzi: {} })).toBe('Nie udało się odczytać wyliczenia składek.');
          expect(zapisaneKwoty()).toEqual([]);
        });

        it.each([['wyłączony w firmie', false, false], ['zatrzymany globalnie', true, true]])('moduł %s: obie kwoty biura się zatwierdzają', async (_opis, firma, stop) => {
          ustawBaze({ tabele: flagi(firma, stop) });
          expect(await wynikAkcji({ odpowiedzi: {} })).toBe('zatwierdzone');
          expect(zapisaneKwoty()).toEqual([zapisaneObie]);
          expect(m.tenMiesiac).not.toHaveBeenCalled();
        });
      });

      // Tak jak stan na liście klientów: biuro-stan-klienta.test.ts, „awaria modułu przy obu kwotach wpisanych przez biuro niczego nie blokuje”.
      it.each<[string, () => unknown]>([
        ['ksiąg miesiąca', () => ({ ...bezUstawien(), braki: ['Nie udało się odczytać KPiR.'], bladOdczytu: true })],
        ['KPiR poprzedniego roku', () => ({ ...wyliczenie([SKLADKI[0], brak('zdrowotna', 'Nie udało się odczytać KPiR.')], { miesiac: '2026-11', profil: { forma: 'skala' }, zdrowotna: null }), bladOdczytuPoprzedniego: true })],
      ])('awaria %s, którą moduł zgłasza sam: „brak” z jej powodem, a obie kwoty biura od niej nie zależą', async (_opis, wynik) => {
        m.modul = true;
        m.tenMiesiac.mockImplementation(async () => wynik());
        await otworz({ tabele: gotowy() });
        expect(wierszeKwot()[1]).toContain('Brak kwoty. Nie udało się odczytać KPiR.');
        expect(tekst()).not.toContain('FaktWay nie liczy składek');
        expect(zatwierdzPrzycisk()!.disabled).toBe(true);
        ustawBaze({ tabele: zWpisana(...obie) });
        expect(await wynikAkcji({ odpowiedzi: {} })).toBe('zatwierdzone');
        expect(zapisaneKwoty()).toEqual([zapisaneObie]);
      });

      it('włączony moduł: przy obu kwotach biura nie ma pytań, a przy jednej kwocie programu akcja bez odpowiedzi odmawia', async () => {
        m.modul = true;
        ustawBaze({ tabele: zWpisana(...obie) });
        expect(await wynikAkcji({ odpowiedzi: {} })).toBe('zatwierdzone');
        expect(zapisaneKwoty()).toEqual([zapisaneObie]);
        for (const jedna of obie) {
          await otworz({ tabele: zWpisana(jedna) });
          expect(pytanBiura()).toBe(2);
          expect(await wynikAkcji({ odpowiedzi: {} })).toContain('Przed zatwierdzeniem odpowiedz na pytania nad przyciskiem.');
        }
        expect(zapisaneKwoty()).toHaveLength(1);
      });

      it('włączenie modułu po wpisaniu kwot zostawia kwoty biura, a między ekranem a kliknięciem jest zmianą danych', async () => {
        ustawBaze({ tabele: zWpisana(...obie) });
        const skrot = await skrotEkranu();
        m.modul = true;
        expect(await wynikAkcji({ skrot })).toBe(ZMIANA);
        await otworz({ tabele: zWpisana(...obie) });
        expect(wierszeKwot()[0]).toContain('1 200,00 zł, termin 21.12.2026. Z programu biura, ta kwota idzie do zatwierdzenia.');
        expect(wierszeKwot()[0]).toContain('420,86 zł, tyle liczy FaktWay.');
        await kliknij(zatwierdzPrzycisk());
        expect(zapisaneKwoty()).toEqual([zapisaneObie]);
      });
    });

    describe('ekran', () => {
      it('dwie różne kwoty stoją obok siebie z podpisami, a zatwierdza się kwota biura', async () => {
        await otworz({ tabele: zWpisana(wpisana('zdrowotna', 83_058)) });
        const zdrowotna = wierszeKwot()[1]!;
        expect(zdrowotna).toContain('830,58 zł, termin 21.12.2026. Z programu biura, ta kwota idzie do zatwierdzenia.');
        expect(zdrowotna).toContain('498,35 zł, tyle liczy FaktWay.');
        expect(zdrowotna).toContain('Wpisuje: Osoba Testowa, 5 grudnia 2026.');
        expect(sekcja('Lista kontrolna')!.querySelector('[data-wiersz="wyliczenie"]')!.textContent).toContain('Policzone składki: 2 z 2, w tym 1 z programu biura.');
        await zaznacz('Nie', 0);
        await zaznacz('Nie', 1);
        await kliknij(zatwierdzPrzycisk());
        expect(zapisaneKwoty()).toEqual([doZapisu([42_086, 'program'], [83_058, 'biuro'])]);
      });

      it('ta sama kwota stoi raz', async () => {
        await otworz({ tabele: zWpisana(wpisana('zdrowotna', 49_835)) });
        expect(wierszeKwot()[1]!.match(/498,35 zł/g)).toHaveLength(1);
        expect(wierszeKwot()[1]).toContain('Z programu biura, ta kwota idzie do zatwierdzenia. FaktWay liczy tyle samo.');
      });

      it('zapis z pola; odmowa serwera zostawia wpisaną wartość z komunikatem przy polu', async () => {
        await otworz({ tabele: gotowy() });
        expect(wierszeKwot()[1]).not.toContain('Ta kwota nie jest zapisana.');
        await wpisz(1, '830,585');
        expect(wierszeKwot()[1]).toContain('Ta kwota nie jest zapisana. Zapisz ją albo wyczyść pole.');
        await kliknij(przycisk('Zapisz kwotę składki zdrowotnej'));
        expect(pole(1).value).toBe('830,585');
        expect(document.getElementById(pole(1).getAttribute('aria-describedby')!.split(' ')[1]!)!.textContent).toContain('najwyżej dwoma miejscami po przecinku');
        expect(wywolania('biuro_wpisz_kwote')).toEqual([]);
        await wpisz(1, '830,58');
        await kliknij(przycisk('Zapisz kwotę składki zdrowotnej'));
        expect(wywolania('biuro_wpisz_kwote')).toEqual([{ p_tenant: T, p_miesiac: '2026-11-01', p_rodzaj: 'zdrowotna', p_kwota_gr: 83_058 }]);
        expect(pole(1).getAttribute('aria-invalid')).toBeNull();
        // Zapisana jest dopiero kwota, którą oddał serwer.
        await otworz({ tabele: zWpisana(wpisana('zdrowotna', 83_058)) });
        expect(wierszeKwot()[1]).not.toContain('Ta kwota nie jest zapisana.');
      });

      it('„Wycofaj” jest tylko przy wpisanej kwocie', async () => {
        await otworz({ tabele: zWpisana(wpisana('zdrowotna', 83_058)) });
        expect(pole(1).value).toBe('830,58');
        expect(przycisk('Wycofaj kwotę składek społecznych')).toBeNull();
        await kliknij(przycisk('Wycofaj kwotę składki zdrowotnej'));
        expect(wywolania('biuro_wycofaj_kwote')).toEqual([{ p_tenant: T, p_miesiac: '2026-11-01', p_rodzaj: 'zdrowotna' }]);
      });

      it('spółka i podatki nie mają pola', async () => {
        await otworz({ tabele: gotowy() });
        expect(sekcja('Kwoty')!.querySelectorAll('input')).toHaveLength(2);
        await otworz({ rodzaj: 'spolka', tabele: gotowy() });
        expect(host.querySelectorAll('input[inputmode="decimal"]')).toHaveLength(0);
      });
    });

    describe('stan kwoty biura (Z-144)', () => {
      const wersja = (nr: number, zdrowotnaGr: number, wyslano: boolean, o: Row = {}) => (['zus_spoleczne', 'zdrowotna'] as const).map((rodzaj, i): Row => ({
        id: id(70 + nr * 2 + i), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: nr, rodzaj, kwota_gr: [42_086, zdrowotnaGr][i], termin: '2026-12-21', zrodlo: 'biuro',
        zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: wyslano ? '2026-12-06T10:00:00Z' : null, zaplacono_o: null, zaplacil: null, ...o,
      }));
      const CZEKA = 'ta kwota idzie do zatwierdzenia';
      const ZATWIERDZONA = 'ta kwota jest zatwierdzona.';
      const WYSLANA = 'ta kwota jest zatwierdzona i wysłana';
      it.each<[string, Row[], string]>([
        ['wpisana', [], CZEKA],
        ['zatwierdzona', wersja(1, 83_058, false), ZATWIERDZONA],
        ['wysłana', wersja(1, 83_058, true), WYSLANA],
        ['zmieniona po wysłaniu', wersja(1, 70_000, true), CZEKA],
        ['zmieniona po wysłaniu i zatwierdzona', [...wersja(1, 70_000, true), ...wersja(2, 83_058, false)], ZATWIERDZONA],
        ['wysłana wcześniej, a w nowej wersji czeka tylko druga składka', [...wersja(1, 83_058, true), ...wersja(2, 83_058, false)], WYSLANA],
        ['zatwierdzona przez poprzednie biuro', wersja(1, 83_058, true, { biuro_id: id(9) }), CZEKA],
      ])('%s', async (_opis, biuro_kwoty, zdanie) => {
        const biuro_miesiace = biuro_kwoty.length > 0 ? [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) })] : [];
        await otworz({ tabele: { ...zWpisana(wpisana('zdrowotna', 83_058)), biuro_miesiace, biuro_kwoty } });
        expect([CZEKA, ZATWIERDZONA, WYSLANA].filter((z) => wierszeKwot()[1]!.includes(z))).toEqual([zdanie]);
      });

      it('koszt po wysłaniu prosi o ponowne zatwierdzenie, a kwota, która się nie zmieniła, jest dalej wysłana', async () => {
        await otworz({ tabele: {
          ...zWpisana(wpisana('zdrowotna', 83_058)), expenses: [koszt(10, { is_reviewed: true, created_at: '2026-12-08T10:00:00Z' })],
          biuro_miesiace: [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) })], biuro_kwoty: wersja(1, 83_058, true),
        } });
        expect(zatwierdzPrzycisk()!.textContent).toBe('Zatwierdź ponownie');
        expect(wierszeKwot()[1]).toContain(WYSLANA);
      });

      it('bez odczytu zatwierdzonych kwot nie mówi żadnego z tych zdań', async () => {
        await otworz({ tabele: { ...zWpisana(wpisana('zdrowotna', 83_058)), biuro_miesiace: [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) })] }, pada: ['biuro_kwoty'] });
        expect(wierszeKwot()[1]).toContain('Z programu biura.');
        expect(wierszeKwot()[1]).not.toMatch(/ta kwota (idzie|jest)/);
      });
    });

    describe('kwota wpisana w polu i niezapisana (Z-144)', () => {
      const ZAPISZ = 'Zapisz wpisaną kwotę składki zdrowotnej.';
      const PUSTE = 'Pole składki zdrowotnej jest puste, ale kwota jest dalej zapisana. Kliknij „Wycofaj” albo wpisz kwotę.';
      /** Obie kwoty z programu biura, więc pytań nie ma i o przycisku decydują same pola. */
      const obie = (zdrowotnaGr = 43_100) => zWpisana(wpisana('zus_spoleczne', 42_086), wpisana('zdrowotna', zdrowotnaGr));

      it('999,00 zł w polu przy zapisanych 431,00 zł zatrzymuje „Zatwierdź miesiąc”, aż kwota będzie zapisana albo przywrócona', async () => {
        await otworz({ tabele: obie() });
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);
        await wpisz(1, '999,00');
        expect(zatwierdzPrzycisk()!.disabled).toBe(true);
        expect(opisPrzycisku()).toBe(ZAPISZ);
        expect(wierszeKwot()[1]).toContain('Ta kwota nie jest zapisana. Zapisz ją albo przywróć 431,00.');
        await kliknij(zatwierdzPrzycisk());
        expect(zapisaneKwoty()).toEqual([]);

        await wpisz(1, '431,00');
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);
        expect(sekcjaZatwierdzenia().textContent).not.toContain(ZAPISZ);

        await wpisz(1, '999,00');
        await kliknij(przycisk('Zapisz kwotę składki zdrowotnej'));
        expect(wywolania('biuro_wpisz_kwote')).toMatchObject([{ p_rodzaj: 'zdrowotna', p_kwota_gr: 99_900 }]);
        // Strona po zapisie: serwer oddaje już nową kwotę, a pole montuje się od nowa.
        await otworz({ tabele: obie(99_900) });
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);
        await kliknij(zatwierdzPrzycisk());
        expect(zapisaneKwoty()).toEqual([doZapisu([42_086, 'biuro'], [99_900, 'biuro'])]);
      });

      it('kwota wpisana, zanim załaduje się skrypt strony, też zatrzymuje, a „Zapisz” bierze ją z pola', async () => {
        ustawBaze({ tabele: obie() });
        const element = await strona();
        act(() => root.unmount());
        host.innerHTML = renderToString(element);
        // React przy przejmowaniu gotowej strony zostawia tekst z pola i nie woła `onChange`.
        pole(1).value = '999,00';
        await act(async () => void (root = hydrateRoot(host, element)));
        expect(pole(1).value).toBe('999,00');
        expect(zatwierdzPrzycisk()!.disabled).toBe(true);
        expect(opisPrzycisku()).toBe(ZAPISZ);
        await kliknij(przycisk('Zapisz kwotę składki zdrowotnej'));
        expect(wywolania('biuro_wpisz_kwote')).toMatchObject([{ p_rodzaj: 'zdrowotna', p_kwota_gr: 99_900 }]);
      });

      it.each(['431.00', '431', ' 431,0 '])('„%s” to ta sama kwota i nie zatrzymuje', async (tekstPola) => {
        await otworz({ tabele: obie() });
        await wpisz(1, tekstPola);
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);
        expect(wierszeKwot()[1]).not.toContain('nie jest zapisana');
      });

      it('wyczyszczone pole przy zapisanej kwocie czeka na „Wycofaj” albo kwotę; puste bez zapisanej nie', async () => {
        await otworz({ tabele: obie() });
        await wpisz(1, '');
        expect(zatwierdzPrzycisk()!.disabled).toBe(true);
        expect(opisPrzycisku()).toContain(PUSTE);
        await wpisz(1, '431,00');
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);

        await otworz({ tabele: gotowy() });
        for (const nr of [0, 1, 2]) await zaznacz('Nie', nr);
        await wpisz(1, 'osiemset');
        expect(opisPrzycisku()).toContain(ZAPISZ);
        await wpisz(1, ' ');
        expect(zatwierdzPrzycisk()!.disabled).toBe(false);
      });

      it('obie niezapisane kwoty stoją osobno', async () => {
        await otworz({ tabele: obie() });
        await wpisz(0, '1');
        await wpisz(1, '2');
        expect(opisPrzycisku()).toBe(`Zapisz wpisaną kwotę składek społecznych.${ZAPISZ}`);
      });

      it('tak samo „Zatwierdź ponownie”', async () => {
        const biuro_kwoty = ['zus_spoleczne', 'zdrowotna'].map((rodzaj, i): Row => ({
          id: id(70 + i), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr: [42_086, 40_000][i], termin: '2026-12-21', zrodlo: 'biuro',
          zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: null, zaplacono_o: null, zaplacil: null,
        }));
        await otworz({ tabele: { ...obie(), biuro_miesiace: [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) })], biuro_kwoty } });
        expect([zatwierdzPrzycisk()!.textContent, zatwierdzPrzycisk()!.disabled]).toEqual(['Zatwierdź ponownie', false]);
        await wpisz(1, '999,00');
        expect(zatwierdzPrzycisk()!.disabled).toBe(true);
        expect(opisPrzycisku()).toContain(ZAPISZ);
      });
    });

    describe('wysłanie ze strony klienta (Z-144)', () => {
      const wersja = (nr: number, zdrowotnaGr: number, wyslano_o: string | null, o: Row = {}) => (['zus_spoleczne', 'zdrowotna'] as const).map((rodzaj, i): Row => ({
        id: id(70 + nr * 2 + i), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: nr, rodzaj, kwota_gr: [42_086, zdrowotnaGr][i], termin: '2026-12-21', zrodlo: 'biuro',
        zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o, zaplacono_o: null, zaplacil: null, ...o,
      }));
      const DNIA_6 = '2026-12-06T10:00:00Z';
      const zatwierdzony = (...biuro_kwoty: Row[]): Ustawienia => ({
        tabele: {
          ...zWpisana(wpisana('zus_spoleczne', 42_086), wpisana('zdrowotna', 43_100)), biuro_kwoty,
          biuro_miesiace: [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4), zatwierdzone_dokumenty: null })],
        },
      });
      const wyslijPrzycisk = () => przycisk('Wyślij klientowi', sekcjaZatwierdzenia()) as HTMLButtonElement | null;

      it.each<[string, Row[], string, boolean]>([
        ['zatwierdzone', wersja(1, 43_100, null), 'Klient nie ma jeszcze tych kwot.', true],
        ['poprawka zatwierdzona', [...wersja(1, 40_000, DNIA_6), ...wersja(2, 43_100, null)], 'Klient nie ma jeszcze tych kwot. Ma te, które wysłano 6 grudnia 2026.', true],
        ['te same kwoty po zmianie biura', [...wersja(1, 43_100, DNIA_6, { biuro_id: id(9) }), ...wersja(2, 43_100, null)], 'Klient ma już takie same kwoty, wysłane 6 grudnia 2026.', true],
        ['wysłane', wersja(1, 43_100, DNIA_6), 'Kwoty wysłane klientowi 6 grudnia 2026.', false],
      ])('%s', async (_opis, kwoty, zdanie, maPrzycisk) => {
        m.zapisz.mockResolvedValue({ data: [], error: null });
        await otworz(zatwierdzony(...kwoty));
        expect([...sekcjaZatwierdzenia().querySelectorAll('p')].map((p) => p.textContent)).toContain(zdanie);
        expect(wyslijPrzycisk() !== null).toBe(maPrzycisk);
      });

      it('przed zatwierdzeniem i przy „Zatwierdź ponownie” przycisku nie ma', async () => {
        await otworz(zatwierdzony(...wersja(1, 40_000, null)));
        expect([zatwierdzPrzycisk()!.textContent, wyslijPrzycisk()]).toEqual(['Zatwierdź ponownie', null]);
        await otworz({ tabele: gotowy() });
        expect(wyslijPrzycisk()).toBeNull();
      });

      describe('okno zostaje z wynikiem, choć akcja odświeżyła stronę, a dane są już inne', () => {
        const plan = (kwotaGr: number) => ({
          skrot: 'a'.repeat(64), bezPowiadomienia: [], juzWyslane: 0, pominieci: [], bezDostepu: 0, spolki: 0,
          doWyslania: [{ nazwa: 'Klient Testowy', poprawka: false, maKonto: true, skladki: [{ rodzaj: 'zdrowotna', kwotaGr, termin: '2026-12-21', poTerminie: false }] }],
        });
        const okno = () => (document.body.querySelector('[role="dialog"]')?.textContent ?? '').replace(/\u00a0/g, ' ');
        const kliknijWOknie = (nazwa: string) => kliknij(przycisk(nazwa, document.body.querySelector('[role="dialog"]')!));
        const otworzOkno = async () => {
          m.podsumuj.mockResolvedValue({ success: true, podsumowanie: plan(43_100) });
          await otworz(zatwierdzony(...wersja(1, 43_100, null)));
          await kliknij(wyslijPrzycisk());
          expect(okno()).toContain('431,00 zł');
        };

        it.each<[string, () => Ustawienia]>([
          ['ktoś zmienił kwotę i zatwierdził ją', () => {
            const u = zatwierdzony(...wersja(1, 43_100, null), ...wersja(2, 99_900, null));
            return { ...u, tabele: { ...u.tabele, biuro_kwoty_wpisane: [wpisana('zus_spoleczne', 42_086), wpisana('zdrowotna', 99_900)] } };
          }],
          ['po odświeżeniu trzeba zatwierdzić ponownie', () => zatwierdzony(...wersja(1, 40_000, null))],
          ['po odświeżeniu nie udał się odczyt kwot', () => ({ ...zatwierdzony(...wersja(1, 43_100, null)), pada: ['biuro_kwoty'] })],
        ])('odmowa: %s', async (_opis, po) => {
          await otworzOkno();
          m.wyslij.mockResolvedValue({ success: false, error: 'Coś się zmieniło, więc niczego teraz nie wysłano. Sprawdź jeszcze raz.', podsumowanie: plan(99_900) });
          await kliknijWOknie('Wyślij kwoty');
          await otworz(po());
          expect(okno()).toContain('Coś się zmieniło, więc niczego teraz nie wysłano.');
          expect(okno()).toContain('999,00 zł');
        });

        it('wysłane bez powiadomienia, a na stronie jest już nowy koszt', async () => {
          await otworzOkno();
          m.wyslij.mockResolvedValue({ success: true, wyslane: [{ tenantId: T, nazwa: 'Klient Testowy' }], niewyslane: [], bezKonta: [], bezPowiadomienia: [{ tenantId: T, nazwa: 'Klient Testowy' }], ponowione: 0 });
          await kliknijWOknie('Wyślij kwoty');
          const u = zatwierdzony(...wersja(1, 43_100, DNIA_6));
          await otworz({ ...u, tabele: { ...u.tabele, expenses: [koszt(10, { is_reviewed: true }), koszt(11, { is_reviewed: true })] } });
          expect(okno()).toContain('klient nie dostał powiadomienia');
          await kliknijWOknie('Zamknij');
          expect([okno(), wyslijPrzycisk()]).toEqual(['', null]);
        });
      });

      it('niezapisana kwota zatrzymuje też wysłanie, z tym samym zdaniem przy przycisku', async () => {
        await otworz(zatwierdzony(...wersja(1, 43_100, null)));
        expect(wyslijPrzycisk()!.disabled).toBe(false);
        await wpisz(1, '999,00');
        expect(wyslijPrzycisk()!.disabled).toBe(true);
        expect(document.getElementById(wyslijPrzycisk()!.getAttribute('aria-describedby')!)!.textContent).toBe('Zapisz wpisaną kwotę składki zdrowotnej.');
        await wpisz(1, '431.00');
        expect(wyslijPrzycisk()!.disabled).toBe(false);
        expect(wyslijPrzycisk()!.hasAttribute('aria-describedby')).toBe(false);
      });
    });

    describe('akcja zapisu', () => {
      const zapiszKwote = (kwota: unknown, o: Row = {}) =>
        wpiszKwoteBiuraAction({ tenantId: T, miesiac: '2026-11', rodzaj: 'zdrowotna', kwota, ...o } as Parameters<typeof wpiszKwoteBiuraAction>[0]);

      it.each(['-1', '-0', '858,945', '', '  ', 'osiemset', '1.234,56', '1234567890123'])('„%s” to odmowa przy polu', async (kwota) => {
        ustawBaze();
        expect(await zapiszKwote(kwota)).toEqual({ success: false, error: 'Wpisz kwotę w złotych od 0,00 zł, z najwyżej dwoma miejscami po przecinku.' });
        expect(m.zapisz).not.toHaveBeenCalled();
      });

      it.each([['0,00', 0], ['858,94', 85_894], ['1 234.5', 123_450]])('„%s” to %i gr', async (kwota, gr) => {
        ustawBaze();
        expect(await zapiszKwote(kwota)).toEqual({ success: true });
        expect(wywolania('biuro_wpisz_kwote')).toMatchObject([{ p_kwota_gr: gr }]);
        expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
      });

      it.each<[string, () => void, string]>([
        ['odmowa bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } }), 'Nie masz już dostępu do tej firmy. Odśwież stronę.'],
        ['awaria bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { message: 'awaria' } }), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
        ['klient, który nie pracuje w biurze', () => ustawBaze({ biura: [] }), 'Panel biura jest niedostępny. Odśwież stronę.'],
      ])('%s: zapis i wycofanie odmawiają', async (_opis, ustaw, error) => {
        ustawBaze();
        ustaw();
        expect(await zapiszKwote('1')).toEqual({ success: false, error });
        expect(await wycofajKwoteBiuraAction({ tenantId: T, miesiac: '2026-11', rodzaj: 'zdrowotna' })).toEqual({ success: false, error });
        expect(m.revalidate).not.toHaveBeenCalled();
      });

      it('podatku ani VAT nie da się wpisać', async () => {
        ustawBaze();
        expect(await zapiszKwote('1', { rodzaj: 'vat' })).toMatchObject({ success: false });
        expect(m.zapisz).not.toHaveBeenCalled();
      });
    });

    it.each<[string, Row[], Row[]]>([
      ['wpisana', [], [wpisana('zdrowotna', 85_894)]],
      ['poprawiona', [wpisana('zdrowotna', 85_894)], [wpisana('zdrowotna', 85_895)]],
      ['wycofana', [wpisana('zdrowotna', 85_894)], []],
      ['wpisana taka sama jak w programie', [], [wpisana('zdrowotna', 49_835)]],
    ])('kwota %s po otwarciu strony: odmowa i świeża strona', async (_opis, przed, po) => {
      ustawBaze({ tabele: zWpisana(...przed) });
      const skrot = await skrotEkranu();
      ustawBaze({ tabele: zWpisana(...po) });
      expect(await wynikAkcji({ skrot })).toBe(ZMIANA);
      expect(zapisaneKwoty()).toEqual([]);
    });

    it('zmiana po zatwierdzeniu prosi o ponowne zatwierdzenie', async () => {
      const zatwierdzoneKwoty = ['zus_spoleczne', 'zdrowotna'].map((rodzaj, i): Row => ({
        id: id(70 + i), biuro_id: id(3), tenant_id: T, miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr: [42_086, 49_835][i], termin: '2026-12-21', zrodlo: 'program',
        zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: null, zaplacono_o: null, zaplacil: null,
      }));
      const po = { biuro_miesiace: [zapisMiesiaca({ zatwierdzono_o: '2026-12-05T10:00:00Z', zatwierdzil: id(4) })], biuro_kwoty: zatwierdzoneKwoty };
      await otworz({ tabele: { ...gotowy(), ...po } });
      expect(zatwierdzPrzycisk()).toBeNull();
      // Ta sama kwota, tylko z innego źródła: klientowi nic się nie zmienia.
      await otworz({ tabele: { ...zWpisana(wpisana('zdrowotna', 49_835)), ...po } });
      expect(zatwierdzPrzycisk()).toBeNull();
      await otworz({ tabele: { ...zWpisana(wpisana('zdrowotna', 85_894)), ...po } });
      expect(zatwierdzPrzycisk()!.textContent).toBe('Zatwierdź ponownie');
      // Obie kwoty od biura: wyłączenie modułu po zatwierdzeniu niczego nie zmienia (Z-133), a nowa kwota dalej prosi o ponowne.
      m.modul = false;
      await otworz({ tabele: { ...zWpisana(wpisana('zus_spoleczne', 42_086), wpisana('zdrowotna', 49_835)), ...po } });
      expect(zatwierdzPrzycisk()).toBeNull();
      await otworz({ tabele: { ...zWpisana(wpisana('zus_spoleczne', 42_086), wpisana('zdrowotna', 85_894)), ...po } });
      expect([zatwierdzPrzycisk()!.textContent, zatwierdzPrzycisk()!.disabled]).toEqual(['Zatwierdź ponownie', false]);
    });
  });
});

describe('samochód z innego kraju UE (Z-095)', () => {
  const auto = { expenses: [koszt(30, { document_number: 'RE-18' })], pojazdy_z_ue: [{ expense_id: id(30), tenant_id: T, stan: 'czeka', fakty: {}, fakty_zmieniono_o: null }] };

  it.each(['dzialalnosc', 'spolka'] as const)('%s: sprawa z tego miesiąca ma formularz, a bez sprawy sekcji nie ma', async (rodzaj) => {
    await otworz({ rodzaj, tabele: auto });
    expect(sekcja('Samochód z innego kraju UE')?.textContent).toContain('Dokument RE-18 z 10.11.2026');
    expect(sekcja('Samochód z innego kraju UE')?.querySelector('form')).not.toBeNull();
    await otworz({ rodzaj });
    expect(sekcja('Samochód z innego kraju UE')).toBeNull();
    expect(tekst()).not.toContain('innego kraju UE');
  });

  it('błąd odczytu to komunikat z 14 dniami, a reszta strony zostaje', async () => {
    await otworz({ tabele: auto, pada: ['pojazdy_z_ue'] });
    expect(tekst()).toMatch(/Nie udało się sprawdzić, czy w tym miesiącu jest samochód z innego kraju UE\. Część terminów .* 14 dni/);
    expect(sekcja('Lista kontrolna')).not.toBeNull();
  });
});

describe('„Auta klienta” (Z-137)', () => {
  const zAutami = (auta: unknown) => ({ tabele: { biuro_klienci: [{ ...powiazanie(id(3)), auta }] } });
  const pola = () => [...sekcja('Auta klienta')!.querySelectorAll('input')];
  const wpisz = (nr: number, tekst: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pola()[nr], tekst);
    pola()[nr]!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const wyslij = () => act(async () => sekcja('Auta klienta')!.querySelector('form')!.requestSubmit());
  const zapisane = () => m.zapisz.mock.calls.filter(([f]) => f === 'biuro_zapisz_auta').map(([, a]) => a);

  const auta = () => sekcja('Auta klienta')!;
  const otworzFormularz = () => kliknij(przycisk('Wpisz auta klienta', auta()) ?? przycisk('Zmień auta klienta', auta()));

  it.each<Rodzaj>(['dzialalnosc', 'spolka'])('%s: na co dzień jeden wiersz z nazwami i ani jednego pola (Z-169)', async (rodzaj) => {
    await otworz({ ...zAutami([]), rodzaj });
    expect(auta().textContent).toBe('Auta klientaNie wpisano autWpisz');
    expect([pola().length, auta().querySelector('form'), przycisk('Wpisz auta klienta', auta())!.getAttribute('aria-expanded')]).toEqual([0, null, 'false']);
    await act(async () => root.render(null));
    await otworz({ ...zAutami(['Bus dostawczy', 'Auto osobowe']), rodzaj });
    expect(auta().textContent).toBe('Auta klientaBus dostawczy, Auto osoboweZmień');
    expect([pola().length, przycisk('Zmień auta klienta', auta())!.textContent]).toEqual([0, 'Zmień']);
  });

  it('formularz: pięć pól z etykietami, kursor w pierwszym i przycisk formularza, więc działa z klawiatury; jest też u spółki', async () => {
    for (const rodzaj of ['dzialalnosc', 'spolka'] as const) {
      await act(async () => root.render(null));
      await otworz({ ...zAutami(['Bus dostawczy', 'Auto osobowe']), rodzaj });
      await otworzFormularz();
      expect(pola().map((p) => [p.labels![0]!.textContent, p.value, p.tabIndex])).toEqual([
        ['Auto 1', 'Bus dostawczy', 0], ['Auto 2', 'Auto osobowe', 0], ['Auto 3', '', 0], ['Auto 4', '', 0], ['Auto 5', '', 0],
      ]);
      expect(document.activeElement).toBe(pola()[0]);
      expect(przycisk('Zapisz auta')!.getAttribute('type')).toBe('submit');
      // Czytnik ekranu: nazwa z sekcją, stan otwarcia i formularz, którego dotyczy.
      const zmien = przycisk('Zmień auta klienta', auta())!;
      expect(zmien.getAttribute('aria-expanded')).toBe('true');
      expect(document.getElementById(zmien.getAttribute('aria-controls')!)).toBe(auta().querySelector('form'));
    }
  });

  it('zapis: do bazy idą same nazwy, bez pustych pól i zbędnych odstępów, a wiersz pokazuje to, co w bazie', async () => {
    await otworz(zAutami([]));
    await otworzFormularz();
    await wpisz(0, '  Bus   dostawczy ');
    await wpisz(2, 'Auto osobowe');
    expect(auta().textContent).toContain('Zmiany nie są zapisane.');
    await wyslij();
    expect(zapisane()).toEqual([{ p_tenant: T, p_auta: ['Bus dostawczy', 'Auto osobowe'] }]);
    // Formularz się zamknął, czytnik słyszy wynik, a kursor wraca na przycisk, który ma już inną nazwę.
    expect(auta().textContent).toBe('Auta klientaBus dostawczy, Auto osoboweZmieńZapisane.');
    expect(auta().querySelector('[role=status]')!.textContent).toBe('Zapisane.');
    expect(document.activeElement).toBe(przycisk('Zmień auta klienta', auta()));
    expect(przycisk('Zmień auta klienta', auta())!.getAttribute('aria-expanded')).toBe('false');
    expect(m.revalidate).toHaveBeenCalledWith(`/biuro/klient/${T}`);
    await otworzFormularz();
    expect(pola().map((p) => p.value)).toEqual(['Bus dostawczy', 'Auto osobowe', '', '', '']);
    expect(auta().textContent).not.toContain('Zapisane.');
  });

  it.each(['Anuluj', 'Zmień auta klienta'])('„%s” zamyka bez zapisu i przywraca nazwy, a kursor wraca na przycisk', async (czym) => {
    await otworz(zAutami(['Bus dostawczy']));
    await otworzFormularz();
    await wpisz(0, 'Inna nazwa');
    await kliknij(przycisk(czym, auta()));
    expect(auta().textContent).toBe('Auta klientaBus dostawczyZmień');
    expect(document.activeElement).toBe(przycisk('Zmień auta klienta', auta()));
    expect(zapisane()).toEqual([]);
    await otworzFormularz();
    expect(pola()[0]!.value).toBe('Bus dostawczy');
  });

  it('powtórzona nazwa zostawia formularz z nazwami i powodem, a „Anuluj” go kasuje', async () => {
    await otworz(zAutami(['Bus']));
    await otworzFormularz();
    await wpisz(1, 'bus');
    await wyslij();
    expect(pola().slice(0, 2).map((p) => p.value)).toEqual(['Bus', 'bus']);
    const powod = auta().querySelector('[role=alert]')!;
    expect(powod.textContent).toContain('jest wpisana dwa razy');
    expect(pola()[0]!.getAttribute('aria-describedby')).toBe(powod.id);
    expect(zapisane()).toEqual([]);
    await kliknij(przycisk('Anuluj', auta()));
    await otworzFormularz();
    expect(auta().querySelector('[role=alert]')).toBeNull();
  });

  it('kto pisze dalej w trakcie zapisu, nie traci tego: formularz zostaje, a „Anuluj” wraca do zapisanych nazw', async () => {
    let odpowiedz: (w: unknown) => void = () => {};
    m.zapisz.mockReturnValue(new Promise((tak) => (odpowiedz = tak)));
    await otworz(zAutami([]));
    await otworzFormularz();
    await wpisz(0, 'Bus');
    await wyslij();
    await wpisz(1, 'Auto osobowe');
    // Przycisk nad formularzem niczego w tym czasie nie zamyka.
    await kliknij(przycisk('Wpisz auta klienta', auta()));
    await act(async () => odpowiedz({ data: null, error: null }));
    expect(pola().slice(0, 2).map((p) => p.value)).toEqual(['Bus', 'Auto osobowe']);
    expect(auta().textContent).toContain('Zmiany nie są zapisane.');
    await kliknij(przycisk('Anuluj', auta()));
    expect(auta().textContent).toBe('Auta klientaBusZmień');
  });

  it('zapis nie zabiera kursora komuś, kto przeszedł już do pola kwoty', async () => {
    let odpowiedz: (w: unknown) => void = () => {};
    m.zapisz.mockReturnValue(new Promise((tak) => (odpowiedz = tak)));
    await otworz(zAutami([]));
    await otworzFormularz();
    await wpisz(0, 'Bus');
    await wyslij();
    const kwota = sekcja('Kwoty')!.querySelector('input')!;
    kwota.focus();
    await act(async () => odpowiedz({ data: null, error: null }));
    expect(auta().textContent).toBe('Auta klientaBusZmieńZapisane.');
    expect(document.activeElement).toBe(kwota);
  });

  it('nazwy zmienione przez inną osobę: wiersz pokazuje nowe po odświeżeniu, a otwarte pola zostają', async () => {
    await otworz(zAutami(['Bus']));
    await otworz(zAutami(['Bus', 'Laweta']));
    expect(auta().textContent).toBe('Auta klientaBus, LawetaZmień');
    await otworzFormularz();
    await wpisz(0, 'Bus dostawczy');
    await otworz(zAutami(['Laweta']));
    expect(pola().slice(0, 2).map((p) => p.value)).toEqual(['Bus dostawczy', 'Laweta']);
  });

  it.each<[string, () => void, string]>([
    ['awaria bazy', () => m.zapisz.mockResolvedValue({ data: null, error: { message: 'awaria' } }), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
    ['odebrany dostęp', () => m.zapisz.mockResolvedValue({ data: null, error: { code: '42501', message: 'insufficient_role' } }), 'Nie masz już dostępu do tej firmy. Odśwież stronę.'],
    ['brak sieci', () => m.sesja.mockRejectedValue(new Error('sieć')), 'Nie udało się zapisać. Spróbuj ponownie za chwilę.'],
  ])('nieudany zapis (%s) zostawia nazwy w polach i mówi dlaczego', async (_opis, zepsuj, error) => {
    await otworz(zAutami(['Bus dostawczy']));
    await otworzFormularz();
    zepsuj();
    await wpisz(1, 'Auto osobowe');
    await wyslij();
    expect(pola().slice(0, 2).map((p) => p.value)).toEqual(['Bus dostawczy', 'Auto osobowe']);
    expect(sekcja('Auta klienta')!.querySelector('[role=alert]')!.textContent).toBe(error);
    expect(sekcja('Auta klienta')!.textContent).toContain('Zmiany nie są zapisane.');
  });

  it.each<[string, string[], string]>([
    ['sześć nazw', ['a', 'b', 'c', 'd', 'e', 'f'], 'najwyżej 5 aut'],
    ['61 znaków', ['x'.repeat(61)], 'najwyżej 60 znaków'],
    ['powtórzona, inną wielkością liter', ['Bus', ' bus '], 'jest wpisana dwa razy'],
  ])('%s: odmowa przed zapisem', async (_opis, auta, zdanie) => {
    ustawBaze();
    const wynik = await zapiszAutaAction({ tenantId: T, auta });
    expect(wynik).toMatchObject({ success: false, error: expect.stringContaining(zdanie) });
    expect(zapisane()).toEqual([]);
  });

  it('60 znaków przechodzi, a same puste pola usuwają nazwy', async () => {
    ustawBaze();
    expect(await zapiszAutaAction({ tenantId: T, auta: ['x'.repeat(60)] })).toEqual({ success: true });
    expect(await zapiszAutaAction({ tenantId: T, auta: ['', ' '] })).toEqual({ success: true });
    expect(zapisane().map((a) => a.p_auta)).toEqual([['x'.repeat(60)], []]);
  });

  it('odpowiedź, która nie wróciła z serwera, zostawia formularz otwarty z nazwami', async () => {
    await otworz(zAutami([]));
    await otworzFormularz();
    await wpisz(0, 'Bus');
    m.brakOdpowiedzi = true;
    await wyslij();
    expect(pola()[0]!.value).toBe('Bus');
    expect(auta().querySelector('[role=alert]')!.textContent).toBe('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
  });

  it('nieudany odczyt mówi to zamiast pustych pól, a przy odświeżeniu nie zabiera wpisanych nazw', async () => {
    await otworz(zAutami(null));
    expect(sekcja('Auta klienta')!.textContent).toContain('Nie udało się odczytać aut klienta');
    expect(pola()).toEqual([]);
    expect(sekcja('Lista kontrolna')).not.toBeNull();

    await otworz(zAutami([]));
    await otworzFormularz();
    await wpisz(0, 'Bus dostawczy');
    await otworz(zAutami(null));
    expect(sekcja('Auta klienta')!.textContent).toContain('Nie udało się odczytać aut klienta');
    expect(pola()[0]!.value).toBe('Bus dostawczy');
  });
});

describe('„Odpowiedzi klienta” (Z-034)', () => {
  const pytanie = (o: Row = {}): Row => ({
    id: id(60), tenant_id: T, kind: 'payment.unknown', status: 'open', title: 'Co to było?', body: '', payload: { month: '2026-10', kwotaGr: 230_000, waluta: 'PLN', kontrahent: 'Jan Testowy', data: '2026-10-12' },
    created_at: '2026-11-05T10:00:00Z', expires_at: '2027-01-05T10:00:00Z', ...o,
  });

  it.each<Rodzaj>(['dzialalnosc', 'spolka'])('%s: pytanie z października czeka na ekranie listopada', async (rodzaj) => {
    await otworz({ rodzaj, tabele: { flo_proposals: [pytanie()] } });
    const s = sekcja('Odpowiedzi klienta')!;
    expect(s.textContent).toContain('Za co był ten przelew?2 300,00 zł, odbiorca: Jan Testowy, 12.10.2026');
    expect(s.textContent).toContain('październik 2026');
    // Biuro nie odpowiada za klienta.
    expect(s.querySelectorAll('button, a, input')).toHaveLength(0);
  });

  it('błąd odczytu pytań nie zabiera reszty strony', async () => {
    await otworz({ pada: ['flo_proposals'] });
    expect(sekcja('Odpowiedzi klienta')?.textContent).toContain('Nie udało się odczytać pytań do klienta');
    expect(sekcja('Lista kontrolna')).not.toBeNull();
  });

  describe('odpytywanie', () => {
    const zapytaj = (miesiac = '2026-11', tenantId = T) => odpowiedziKlientaAction({ tenantId, miesiac });

    it('oddaje to samo co strona', async () => {
      ustawBaze({ tabele: { flo_proposals: [pytanie()] } });
      expect(await zapytaj()).toEqual({
        success: true,
        dane: { czekaja: [{ id: id(60), pytanie: 'Za co był ten przelew?', szczegoly: '2 300,00 zł, odbiorca: Jan Testowy, 12.10.2026', miesiac: '2026-10', od: '2026-11-05T10:00:00Z', zamykaKomplet: false }], odpowiedzi: [] },
      });
    });

    it.each<[string, () => void, Parameters<typeof zapytaj>]>([
      ['wyłączona flaga', () => { m.flaga = false; }, []],
      ['osoba spoza biura', () => ustawBaze({ biura: [] }), []],
      ['firma bez membership', () => ustawBaze({ klienci: [] }), []],
      ['wygasła sesja', () => m.sesja.mockRejectedValue(new ActionAuthError('Niezalogowany')), []],
      ['przyszły miesiąc', () => {}, ['2027-01']],
      ['zły identyfikator firmy', () => {}, ['2026-11', 'nie-uuid']],
      ['awaria bazy', () => ustawBaze({ pada: ['flo_proposals'] }), []],
      ['awaria listy biur', () => { (m.baza as { rpc: unknown }).rpc = async () => ({ data: null, error: { message: 'awaria' } }); }, []],
    ])('%s: bez danych', async (_opis, ustaw, wejscie) => {
      ustawBaze({ tabele: { flo_proposals: [pytanie()] } });
      ustaw();
      expect(await zapytaj(...wejscie)).toEqual({ success: false });
    });
  });
});
