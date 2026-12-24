// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { NAZWY_FORM } from '@/lib/ksiegowosc/profil';
import { ActionAuthError } from '@/lib/supabase/auth-context';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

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
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', () => ({ czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }) }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: m.sesja }));

const { default: MiesiacKlientaPage } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { sprawdzWyjatekAction } = await import('@/app/actions/biuro-miesiac');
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
    expect(m.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${id(10)}`);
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
  it('ma dokumenty, pytania i miejsce na kontrolę JPK, bez sekcji kwot i bez żadnej kwoty na stronie', async () => {
    await otworz({ rodzaj: 'spolka', tabele: { expenses: [koszt(10)] } });
    expect([...host.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Dokumenty i pytania', 'Odpowiedzi klienta', 'Kontrola JPK']);
    expect([...sekcja('Dokumenty i pytania')!.querySelectorAll('li')].map((w) => w.getAttribute('data-wiersz'))).toEqual(['dokumenty', 'pytania']);
    expect(sekcja('Kwoty')).toBeNull();
    expect(tekst()).not.toMatch(/\d\s?zł|ZUS|zatwierdz/);
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });

  it('działalność ma całą listę kontrolną', async () => {
    await otworz();
    expect([...sekcja('Lista kontrolna')!.querySelectorAll('li')].map((w) => w.getAttribute('data-wiersz'))).toEqual([
      'dokumenty', 'pytania', 'sprzedaz', 'koszty', 'bank', 'zmiana', 'wyliczenie', 'zatwierdzenie',
    ]);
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
