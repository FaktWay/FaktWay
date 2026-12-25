// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { etapy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { NIE_WIEM } from '@/lib/flo/functions/pytanie-klienta';
import { NAZWY_FORM } from '@/lib/ksiegowosc/profil';
import { ActionAuthError } from '@/lib/supabase/auth-context';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { dane, id, kontrola, ok, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-031: „Miesiąc klienta” od wierszy bazy do ekranu. Atrapą jest baza, wynik modułu
 * księgowości, nawigacja i przełączenie firmy; strona, dostęp, odczyt, lista kontrolna,
 * wyjątki, kwoty, akcja „Sprawdzone” i klient z nagłówkiem firmy są prawdziwe.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({
  flaga: true,
  modul: true,
  baza: null as unknown,
  naglowki: [] as (string | undefined)[],
  ustawCiasteczko: vi.fn(),
  przelacz: vi.fn(),
  zapisz: vi.fn(),
  sesja: vi.fn(),
  push: vi.fn(),
  blad: vi.fn(),
  revalidate: vi.fn(),
  tenMiesiac: vi.fn(),
  dziennik: vi.fn(),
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
vi.mock('sonner', () => ({ toast: { error: m.blad, success: () => {} } }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: m.przelacz }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => m.flaga }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/audit/log', () => ({ logAuditWithResult: m.dziennik }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }) }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: m.sesja }));

const { default: MiesiacKlientaPage } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { sprawdzWyjatekAction, zatwierdzMiesiacAction } = await import('@/app/actions/biuro-miesiac');
const { czytajMiesiacKlienta } = await import('@/lib/biuro/miesiac-klienta-dane');
const { kwotyDoZapisu, przeszkody, skrotMiesiaca } = await import('@/lib/biuro/zatwierdzenie');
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
  source: 'manual', ksef_invoice_id: null, ocr_extracted_data: null, faktura: null, ...o,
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
}

function ustawBaze({ rodzaj = 'dzialalnosc', tabele = {}, wygaslO = null, ksef = wygaslO === null, biura = ['biuro-1'], klienci = [T], pada = [] }: Ustawienia = {}) {
  const pamiec = memoryClient({
    tax_profiles: [profil()],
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
  for (const atrapa of [m.ustawCiasteczko, m.przelacz, m.zapisz, m.push, m.blad, m.revalidate]) atrapa.mockReset();
  m.flaga = true;
  m.modul = true;
  m.naglowki = [];
  m.przelacz.mockResolvedValue({ success: true });
  m.dziennik.mockReset().mockResolvedValue(true);
  m.zapisz.mockResolvedValue({ data: null, error: null });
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
});

it('wyłączony moduł księgowości: ani formy opodatkowania, ani kwot, tylko powód', async () => {
  m.modul = false;
  await otworz();
  expect(tekst()).toContain('Formy opodatkowania nie pokazujemy, bo moduł księgowości jest wyłączony dla tej firmy, listopad 2026');
  expect(tekst()).not.toContain('Podatek liniowy');
  expect(sekcja('Kwoty')?.textContent).toContain('Składek nie liczymy: moduł księgowości jest wyłączony dla tej firmy.');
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

describe('„Otwórz dokumenty klienta”', () => {
  describe.each<Rodzaj>(['dzialalnosc', 'spolka'])('%s bez wyjątków', (rodzaj) => {
    it('przełącza firmę dopiero po kliknięciu i otwiera jej pulpit', async () => {
      await otworz({ rodzaj });
      expect(przycisk('Otwórz dokument', sekcja('Do obejrzenia') ?? document.createElement('div'))).toBeNull();
      const otworzDokumenty = przycisk('Otwórz dokumenty klienta');
      expect(otworzDokumenty?.textContent).toBe('Otwórz dokumenty klienta');
      expect(m.przelacz).not.toHaveBeenCalled();
      await kliknij(otworzDokumenty);
      expect(m.przelacz).toHaveBeenCalledExactlyOnceWith(T);
      expect(m.push).toHaveBeenCalledExactlyOnceWith('/dashboard');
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

  it('awaria wyliczenia: powód przy obu składkach, podatki dalej „liczy Twój program”', async () => {
    m.tenMiesiac.mockRejectedValue(new Error('awaria'));
    await otworz();
    const wiersze = [...sekcja('Kwoty')!.querySelectorAll('li')].map((w) => w.textContent!);
    expect(wiersze.filter((w) => w.includes('Nie udało się odczytać wyliczenia składek.'))).toHaveLength(2);
    expect(wiersze.filter((w) => w.includes('liczy Twój program'))).toHaveLength(2);
  });
});

describe('spółka', () => {
  it('ma wyjątki, pytania i listę z kontrolą JPK, bez sekcji kwot i bez żadnej kwoty na stronie', async () => {
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10, { is_reviewed: true })] } });
    expect([...host.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Do obejrzenia (0)', 'Odpowiedzi klienta', 'Lista kontrolna']);
    expect([...sekcja('Lista kontrolna')!.querySelectorAll('li')].map((w) => w.getAttribute('data-wiersz'))).toEqual(['dokumenty', 'pytania', 'kontrola_jpk']);
    expect(sekcja('Kwoty')).toBeNull();
    expect(tekst()).not.toMatch(/\d\s?zł|ZUS|zatwierdz/);
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });

  // Z-037: tablica pisze „Brakuje: opisu 3 kosztów”, więc strona pokazuje te trzy.
  it('trzy nieopisane koszty z tablicy stoją na stronie z linkiem, bez nowego dostawcy i nietypowej kwoty', async () => {
    const historia = Array.from({ length: 6 }, (_, i) => koszt(30 + i, { issue_date: '2026-10-05', is_reviewed: true }));
    // Nowy NIP i kwota ponad trzy razy większa od typowej: u działalności to dwa kolejne powody.
    const nowe = [koszt(10, { seller_nip: '1234567890', gross_amount: '9000.00' }), koszt(11), koszt(12)];
    const tabele = { expenses: [...historia, ...nowe] };
    await otworz({ rodzaj: 'spolka', tabele });
    expect(etapy(stan({ rodzaj: 'spolka', koszty_do_opisania: 3 })).przeglad).toBe('otwarte');
    expect(wyjatkiNaEkranie().map((w) => w.querySelector('p')?.textContent)).toEqual([10, 11, 12].map((n) => `Koszt do opisania: Dostawca ${n}`));
    await kliknij(przycisk('Otwórz dokument', wyjatkiNaEkranie()[0]));
    expect(m.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${id(10)}?miesiac=2026-11`);
    // Tablica czeka na opis, więc „Sprawdzone” nie ma, a dawne sprawdzenie (z czasu działalności) kosztu nie chowa.
    expect(przycisk('Sprawdzone')).toBeNull();
    await otworz({ rodzaj: 'spolka', tabele: { ...tabele, biuro_miesiace: [{ ...zapis(), tenant_id: T, sprawdzone_wyjatki: [`koszt:${id(11)}:12300`] }] } });
    expect(wyjatkiNaEkranie()).toHaveLength(3);
    await otworz({ rodzaj: 'dzialalnosc', tabele });
    expect(wyjatkiNaEkranie()[0]!.querySelector('p')?.textContent).toBe('Koszt do opisania, nowy dostawca, nietypowa kwota: Dostawca 10');
  });

  it('odpowiedź „nie wiem” klienta stoi na stronie spółki z linkiem do kosztu', async () => {
    const pytanie = { id: id(40), tenant_id: T, kind: 'expense.vehicle', status: 'done', payload: { expenseId: id(10) }, title: 'Co kupiono?', created_at: '2026-12-01T10:00:00Z', expires_at: '2027-01-05T10:00:00Z' };
    const wpis = { id: id(41), tenant_id: T, entity_type: 'flo_proposal', entity_id: id(40), action: 'flo.proposal.executed', created_at: '2026-12-02T10:00:00Z', metadata: { odpowiedz: NIE_WIEM.id } };
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10, { is_reviewed: true })], flo_proposals: [pytanie], audit_logs: [wpis] } });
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
        kontrola({ tryb, kiedy: '2026-12-02T10:00:00Z', faktur: 87, zgodnych: 87, faktur_miesiaca: 0 }),
        kontrola({ id: id(921), kiedy: '2026-12-01T10:00:00Z', faktur: 87, zgodnych: 86, bledow: 1, faktur_miesiaca: 0 }),
        kontrola({ id: id(922), kiedy: '2026-12-05T10:00:00Z', miesiac: '2026-10-01', faktur: 1, zgodnych: 1 }),
      ] as unknown as Row[];
      await otworz({ rodzaj, tabele: { biuro_kontrole_jpk, tenants: [{ id: T, nip: '1234567890' }], biuro_klienci: [{ tenant_id: T, rodzaj }] } });
      expect(wiersz().textContent).toContain(`${rodzaj === 'spolka' ? '87 z 87 zgodne' : 'W pliku z tą samą kwotą: 87 z 87'}, sprawdzono 2 grudnia 2026.`);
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
  const zapisaneKwoty = () => m.zapisz.mock.calls.filter(([nazwa]) => nazwa === 'biuro_zatwierdz_miesiac').map(([, argumenty]) => argumenty as Row);
  const sekcjaZatwierdzenia = () => sekcja('Zatwierdzenie miesiąca')!;
  const zaznacz = async (odpowiedz: 'Tak' | 'Nie', ktore = 0) => {
    const grupa = sekcjaZatwierdzenia().querySelectorAll('[role="radiogroup"]')[ktore]!;
    await kliknij([...grupa.querySelectorAll('label')].find((l) => l.textContent === odpowiedz)!.querySelector<HTMLElement>('[role="radio"]'));
  };
  const zatwierdzPrzycisk = () => przycisk('Zatwierdź', sekcjaZatwierdzenia()) as HTMLButtonElement | null;

  beforeEach(() => m.zapisz.mockResolvedValue({ data: 1, error: null }));

  const DWIE_KWOTY = {
    p_tenant: T, p_miesiac: '2026-11-01',
    p_kwoty: [{ rodzaj: 'zus_spoleczne', kwota_gr: 42_086, termin: '2026-12-21' }, { rodzaj: 'zdrowotna', kwota_gr: 49_835, termin: '2026-12-21' }],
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
      ['korekta bez przyczyny', { tabele: gotowy({ invoices: [korekta()] }) }, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
      ['odrzucona faktura sprzedaży z marca', { tabele: gotowy({ invoices: [odrzucona] }) }, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
      ['wygasły certyfikat', { tabele: gotowy(), wygaslO: WYGASL_O }, 'Od 10.11.2026 faktury z KSeF nie spływają, bo tego dnia wygasł certyfikat klienta. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz komplet na liście klientów.'],
      ['firma niepołączona z KSeF', { tabele: gotowy(), ksef: false }, 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają. Gdy masz już wszystkie dokumenty tego miesiąca, oznacz komplet na liście klientów.'],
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
      ['składek społecznych', [brak('zus_spoleczne', 'Brakuje profilu.'), SKLADKI[1]], 'Składki społeczne ZUS: brak kwoty. Brakuje profilu.'],
      ['składki zdrowotnej', [SKLADKI[0], brak('zdrowotna', 'Brakuje przychodu.')], 'Składka zdrowotna: brak kwoty. Brakuje przychodu.'],
    ])('brak kwoty %s', async (_opis, pozycje, powod) => {
      m.tenMiesiac.mockResolvedValue(wyliczenie(pozycje));
      expect((await przeszkoda({ tabele: gotowy() }, powod))!.disabled).toBe(true);
    });

    it.each<[string, () => void, string]>([
      ['tylko jedna składka w wyliczeniu', () => m.tenMiesiac.mockResolvedValue(wyliczenie([SKLADKI[0]])), 'Składka zdrowotna: brak kwoty.'],
      ['wyliczenie bez żadnych danych', () => m.tenMiesiac.mockResolvedValue(null), 'Składki społeczne ZUS: brak kwoty.'],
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

  it.each<[string, Ustawienia]>([
    ['wygasły certyfikat i oznaczony komplet', { tabele: gotowy({ biuro_miesiace: [zapisMiesiaca({ dokumenty_komplet_o: '2026-12-02T10:00:00Z' })] }), wygaslO: WYGASL_O }],
    ['ważny certyfikat bez kompletu', { tabele: gotowy() }],
    ['karta nieudanego zdjęcia (`buildOcrFailedProposal`)', { tabele: gotowy({ flo_proposals: [karta('expense.review', { ocrJobId: id(63), failed: 1 })] }) }],
    ['zbiorcza karta skrzynki KSeF (`expense-inbox.ts`)', { tabele: gotowy({ flo_proposals: [karta('expense.review', { periodKey: '2026-11-15', documentIds: [id(10)], needsDecisionIds: [id(10)] })] }) }],
    ['nieopisany koszt sprawdzony przez biuro', {
      tabele: gotowy({ expenses: [koszt(10, { source: 'ksef_inbox', ksef_invoice_id: id(510), faktura: { currency: 'PLN' } })], biuro_miesiace: [zapisMiesiaca({ sprawdzone_wyjatki: [`koszt:${id(10)}:12300`] })] }),
    }],
    ['korekta bez przyczyny sprawdzona przez biuro', { tabele: gotowy({ invoices: [korekta()], biuro_miesiace: [zapisMiesiaca({ sprawdzone_wyjatki: [`korekta:${id(61)}:-5005`] })] }) }],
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
      ['bez odpowiedzi o wakacje składkowe i zasiłek', { ...NIE, wakacje_albo_zasilek: '' }, BEZ_ODPOWIEDZI],
      ['„tak” o sprzedaż i zawieszenie', { ...NIE, sprzedaz_albo_zawieszenie: 'tak' }, 'Sprzedaż takiej rzeczy oznacz przy jej fakturze'],
      ['„tak” o wyższe składki', { ...NIE, wyzsze_skladki: 'tak' }, 'Kwotę tej składki ma program biura.'],
      ['„tak” o wakacje składkowe i zasiłek', { ...NIE, wakacje_albo_zasilek: 'tak' }, 'obniża składki społeczne, nawet do zera'],
    ])('%s: odmowa z powodem, bez zapisu i bez śladu „nie”', async (_opis, odpowiedzi, powod) => {
      ustawBaze({ tabele: gotowy() });
      // Pusty tekst w tabeli to pytanie bez odpowiedzi.
      const wynik = await zatwierdz({ odpowiedzi: Object.fromEntries(Object.entries(odpowiedzi).filter(([, o]) => o !== '')) });
      expect(wynik.success ? null : wynik.error).toContain(powod);
      expect(zapisaneKwoty()).toEqual([]);
      expect(m.dziennik).not.toHaveBeenCalled();
    });

    it('„Tak” na ekranie blokuje przycisk i pokazuje, co zrobić; pytania mówią o miesiącach do końca listopada', async () => {
      await otworz({ tabele: gotowy() });
      await zaznacz('Nie', 1);
      await zaznacz('Tak', 0);
      expect(zatwierdzPrzycisk()!.disabled).toBe(true);
      expect(sekcjaZatwierdzenia().textContent).toContain('Rok z zawieszeniem działalności rozlicz w swoim programie.');
      expect(sekcjaZatwierdzenia().textContent).toContain('Czy od 01.01.2026 do 30.11.2026 klient sprzedał rzecz używaną w firmie');
      // Zawieszenie od listopada poprzedniego roku też zmienia składkę, więc „zawiesił w tym okresie” by nie wystarczyło.
      expect(sekcjaZatwierdzenia().textContent).toContain('miał zawieszoną działalność, choćby przez część tego czasu, także gdy zawiesił ją wcześniej?');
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

    it.each<[string, Parameters<typeof zatwierdzony>[0], string]>([
      ['kwoty się zmieniły', { zus: 40_000 }, 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone.'],
      ['zatwierdziło poprzednie biuro', { biuro: id(9) }, 'Te kwoty zatwierdziło poprzednie biuro.'],
      ['zatwierdziło biuro, którego już nie ma', { biuro: null }, 'Te kwoty zatwierdziło poprzednie biuro.'],
    ])('„Zatwierdź ponownie”, gdy %s', async (_opis, o, powod) => {
      await otworz({ tabele: zatwierdzony(o) });
      expect(sekcjaZatwierdzenia().textContent).toContain(powod);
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

describe('„Odpowiedzi klienta” (Z-034)', () => {
  const pytanie = (o: Row = {}): Row => ({
    id: id(60), tenant_id: T, kind: 'payment.unknown', status: 'open', title: 'Co to było?', body: '', payload: { month: '2026-10' },
    created_at: '2026-11-05T10:00:00Z', expires_at: '2027-01-05T10:00:00Z', ...o,
  });

  it.each<Rodzaj>(['dzialalnosc', 'spolka'])('%s: pytanie z października czeka na ekranie listopada', async (rodzaj) => {
    await otworz({ rodzaj, tabele: { flo_proposals: [pytanie()] } });
    const s = sekcja('Odpowiedzi klienta')!;
    expect(s.textContent).toContain('Co to było?');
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
        dane: { czekaja: [{ id: id(60), pytanie: 'Co to było?', miesiac: '2026-10', od: '2026-11-05T10:00:00Z' }], odpowiedzi: [] },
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
