// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, powiazanie, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-173: z zatwierdzonego klienta jednym kliknięciem do następnego gotowego, od wierszy bazy do adresu.
 * Atrapą jest baza, wynik modułu księgowości i nawigacja; strony, stan klienta i dostęp są prawdziwe.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;

const m = vi.hoisted(() => ({ baza: null as unknown, adres: '', refresh: vi.fn() }));

vi.mock('server-only', () => ({}));
// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  redirect: (adres: string) => { throw new Error(`REDIRECT ${adres}`); },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(m.adres),
  useRouter: () => ({ push: () => {}, refresh: m.refresh, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.baza, createClientForOrg: async () => m.baza, createAdminClient: () => m.baza }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.baza }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: async () => ({ success: true }) }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: async () => wyliczenie() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));

const { default: Klienci } = await import('@/app/(dashboard)/biuro/klienci/page');
const { default: Klient } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { default: KontrolaJpk } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/kontrola-jpk/page');
const { default: Nastepny } = await import('@/app/(dashboard)/biuro/klient/nastepny/page');

const MIESIAC = '2026-11';
const CZAS = '2026-12-05T10:00:00Z';
const BIURO = id(900);
const NAZWA = 'Następny gotowy klient';
/** Zapytania przy otwarciu strony klienta A: 29 jak przed Z-173 i jedno o osoby biura (Z-180). Zmieniasz świadomie, gdy strona naprawdę czyta coś nowego. */
const ZAPYTAN_STRONY_KLIENTA = 30;

type Litera = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';
const LITERY: readonly Litera[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const firma = (l: Litera) => id(1 + LITERY.indexOf(l));
type Stan = 'gotowy' | 'do_decyzji' | 'zatwierdzony' | 'wyslany' | 'spolka' | 'awaria' | 'bez_membership';

/** Każde zapytanie do bazy: tabela albo funkcja, firma z warunku i to, czy coś zapisuje. */
let zapytania: { co: string; firma: unknown; zapis: boolean }[] = [];

const faktura = (l: Litera, o: Row = {}): Row => ({
  id: `f-${l}`, tenant_id: firma(l), direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', issue_date: '2026-11-12', sale_date: null, net_total: '1000.00',
  currency: 'PLN', invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: [], fa3_data: {}, internal_number: 'FV/1', origin: 'ksef_import', correction_cause: null, ...o,
});

/** Trzy osoby; zalogowany jest pierwszy. `prowadza`: kto prowadzi które firmy (Z-180). */
const osoby = (prowadza: Partial<Record<'ja' | 'ola', Litera[]>>, widok: string | null = null): Row[] =>
  [['ja', 800], ['ola', 801], ['piotr', 802]].map(([kto, nr]) => ({
    biuro_id: BIURO, user_id: id(nr as number), nazwa: `Osoba ${kto}`, rola: 'pracownik', ja: kto === 'ja', widok: kto === 'ja' ? widok : null,
    firmy: (prowadza[kto as 'ja' | 'ola'] ?? []).map(firma),
  }));

function ustawBaze(firmy: Partial<Record<Litera, Stan>>, { listaPada = false, zespol = [] as Row[] | null } = {}) {
  zapytania = [];
  const wpisy = LITERY.flatMap((l) => (firmy[l] ? [[l, firmy[l]] as const] : []));
  const tabele: MemoryTables = { invoices: [], biuro_klienci: [], biuro_miesiace: [], biuro_kwoty: [] };
  const lista: BiuroStanMiesiacaRow[] = [];
  for (const [l, stan] of wpisy) {
    const t = firma(l);
    const spolka = stan === 'spolka';
    const zatwierdzono_o = stan === 'zatwierdzony' || stan === 'wyslany' ? CZAS : null;
    const wyslano_o = stan === 'wyslany' ? CZAS : null;
    tabele.biuro_klienci!.push({ ...powiazanie(BIURO, t), rodzaj: spolka ? 'spolka' : 'dzialalnosc' });
    tabele.invoices!.push(faktura(l));
    if (stan === 'do_decyzji') tabele.invoices!.push(faktura(l, { id: `o-${l}`, ksef_status: 'rejected', ksef_environment: null, issue_date: '2026-03-10', internal_number: 'FV/3' }));
    if (zatwierdzono_o || spolka) tabele.biuro_miesiace!.push({ ...zapis(), id: `m-${l}`, biuro_id: BIURO, tenant_id: t, zatwierdzono_o, kwoty_wyslano_o: wyslano_o, dokumenty_komplet_o: spolka ? CZAS : null });
    if (zatwierdzono_o) {
      tabele.biuro_kwoty!.push(...SKLADKI.map((s) => ({
        id: `${l}-${s.rodzaj}`, biuro_id: BIURO, tenant_id: t, miesiac: '2026-11-01', wersja: 1, rodzaj: s.rodzaj, kwota_gr: s.kwotaGr, termin: '2026-12-21',
        zatwierdzil: null, zatwierdzono_o, wyslano_o, zaplacono_o: null, zaplacil: null, zrodlo: 'program',
      })));
    }
    lista.push({
      tenant_id: t, nazwa: `Firma ${l}`, nip: '1234567890', rodzaj: spolka ? 'spolka' : 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0,
      najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: spolka ? CZAS : null,
      dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o, zatwierdzil: null, kwoty_wyslano_o: wyslano_o,
    });
  }
  const pada = new Set(wpisy.filter(([, stan]) => stan === 'awaria').map(([l]) => firma(l)));
  const prowadzone = wpisy.filter(([, stan]) => stan !== 'bez_membership').map(([l, stan]) => ({ tenant_id: firma(l), biuro_id: BIURO, rodzaj: stan === 'spolka' ? 'spolka' : 'dzialalnosc' }));
  const pamiec = memoryClient(tabele, { maxRows: 1000 });
  const wynik = (data: unknown) => Promise.resolve({ data, error: null });
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(800) } }, error: null }) },
    rpc: (nazwa: string) => {
      // Przejście woła cztery funkcje i wszystkie tylko czytają.
      zapytania.push({ co: nazwa, firma: null, zapis: !['moje_biura', 'moi_klienci_biura', 'biuro_stan_miesiaca', 'biuro_osoby'].includes(nazwa) });
      if (nazwa === 'moje_biura') return wynik([BIURO]);
      if (nazwa === 'moi_klienci_biura') return memoryClient({ w: prowadzone }).from('w').select();
      if (nazwa === 'biuro_stan_miesiaca') return listaPada ? Promise.resolve({ data: null, error: { message: 'awaria' } }) : wynik(lista);
      if (nazwa === 'biuro_klienci_bez_dostepu') return wynik(0);
      if (nazwa === 'biuro_osoby') return zespol === null ? Promise.resolve({ data: null, error: { message: 'awaria' } }) : wynik(zespol);
      return wynik([]);
    },
    from: (tabela: string) => {
      const q = pamiec.from(tabela) as unknown as Record<string, (...a: unknown[]) => unknown>;
      const zapytanie = { co: tabela, firma: null as unknown, zapis: false };
      q.returns = () => q;
      for (const nazwa of ['insert', 'update', 'delete', 'upsert']) {
        const oryginal = q[nazwa];
        q[nazwa] = (...a) => { zapytanie.zapis = true; return oryginal!(...a); };
      }
      const eq = q.eq!;
      q.eq = (kolumna, wartosc) => {
        if (kolumna === 'tenant_id') zapytanie.firma = wartosc;
        eq(kolumna, wartosc);
        return q;
      };
      const then = q.then!;
      q.then = (tak: unknown, nie: unknown) => {
        zapytania.push(zapytanie);
        if (tabela === 'expenses' && pada.has(zapytanie.firma as string)) return Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak as never);
        return then.call(q, tak, nie);
      };
      return q;
    },
  };
}

let host: HTMLDivElement;
let root: Root;

async function pokaz(element: ReactElement) {
  act(() => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(element));
}

const parametry = (adres: string) => {
  const p = new URL(adres, 'https://faktway.test').searchParams;
  return Promise.resolve(Object.fromEntries([...new Set(p.keys())].map((k) => [k, p.getAll(k).length > 1 ? p.getAll(k) : p.get(k)!])));
};
const linki = (tekst: string) => [...host.querySelectorAll('a')].filter((a) => a.textContent === tekst).map((a) => a.getAttribute('href')!);

/** Otwiera adres panelu tak jak przeglądarka i oddaje adres, pod którym się kończy. */
async function otworz(adres: string): Promise<string> {
  const sciezka = adres.split('?')[0]!;
  const searchParams = parametry(adres);
  const params = Promise.resolve({ tenantId: sciezka.split('/')[3]! });
  m.adres = adres.split('?')[1] ?? '';
  // Pole szukania na liście czyta pasek adresu.
  window.history.replaceState(null, '', adres);
  const strona = () => {
    if (sciezka === '/biuro/klienci') return Klienci({ searchParams });
    if (sciezka === '/biuro/klient/nastepny') return Nastepny({ searchParams });
    if (sciezka.endsWith('/kontrola-jpk')) return KontrolaJpk({ params, searchParams });
    return Klient({ params, searchParams });
  };
  try {
    await pokaz((await strona()) as ReactElement);
    return adres;
  } catch (e) {
    const cel = e instanceof Error ? /^REDIRECT (.*)$/.exec(e.message)?.[1] : undefined;
    if (cel === undefined) throw e;
    return otworz(cel);
  }
}
const adresKlienta = (l: Litera, reszta = '', miesiac = MIESIAC) => `/biuro/klient/${firma(l)}?miesiac=${miesiac}${reszta}`;
const adresPrzejscia = (l: Litera, miesiac = MIESIAC) => `/biuro/klient/nastepny?miesiac=${miesiac}&po=${firma(l)}`;

/** Ze strony klienta klika „Następny gotowy klient” i mówi, gdzie się skończyło. */
async function nastepnyPo(l: Litera): Promise<string> {
  await otworz(adresKlienta(l));
  return otworz(linki(NAZWA)[0]!);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('dokąd prowadzi „Następny gotowy klient”', () => {
  it('po zatwierdzonym A do C, bo B czeka na decyzję, a z D do A, dopóki A nie jest zatwierdzone', async () => {
    ustawBaze({ A: 'zatwierdzony', B: 'do_decyzji', C: 'gotowy', D: 'gotowy' });
    expect(await nastepnyPo('A')).toBe(adresKlienta('C'));
    expect(await nastepnyPo('C')).toBe(adresKlienta('D'));
    expect(await nastepnyPo('D')).toBe(adresKlienta('C'));
    ustawBaze({ A: 'gotowy', B: 'do_decyzji', C: 'gotowy', D: 'gotowy' });
    expect(await nastepnyPo('D')).toBe(adresKlienta('A'));
  });

  it('klient zatwierdzony przez kogoś innego po otwarciu strony jest pominięty', async () => {
    ustawBaze({ A: 'zatwierdzony', C: 'gotowy', D: 'gotowy' });
    await otworz(adresKlienta('A'));
    const link = linki(NAZWA)[0]!;
    ustawBaze({ A: 'zatwierdzony', C: 'zatwierdzony', D: 'gotowy' });
    expect(await otworz(link)).toBe(adresKlienta('D'));
  });

  it('spółka i firma bez dostępu nie są podpowiadane', async () => {
    ustawBaze({ A: 'zatwierdzony', B: 'spolka', C: 'bez_membership', D: 'gotowy' });
    expect(await nastepnyPo('A')).toBe(adresKlienta('D'));
    ustawBaze({ A: 'zatwierdzony', B: 'spolka' });
    expect(await nastepnyPo('A')).toBe(adresPrzejscia('A'));
    // Miesiąca spółki nikt nie zatwierdza, więc na jej stronie linku nie ma.
    await otworz(adresKlienta('B'));
    expect(linki(NAZWA)).toEqual([]);
  });

  it('miesiąc, który trwa: bez linku, a wejście z adresu niczego nie szuka', async () => {
    ustawBaze({ A: 'gotowy', B: 'gotowy' });
    await otworz(adresKlienta('A', '', '2026-12'));
    expect(linki(NAZWA)).toEqual([]);
    zapytania = [];
    await otworz(adresPrzejscia('A', '2026-12'));
    expect(host.textContent).toContain('Miesiąc jeszcze trwa, więc nikt nie jest gotowy do zatwierdzenia.');
    expect(zapytania.map((z) => z.co)).not.toContain('biuro_stan_miesiaca');
  });

  it('firma z adresu, której nie ma na liście: szuka od początku', async () => {
    ustawBaze({ B: 'do_decyzji', C: 'gotowy' });
    expect(await otworz(adresPrzejscia('G'))).toBe(adresKlienta('C'));
    expect(await otworz(`/biuro/klient/nastepny?miesiac=${MIESIAC}`)).toBe(adresKlienta('C'));
  });
});

describe('zostaje w widoku i w szukanej nazwie (Z-180)', () => {
  const GOTOWE = { A: 'zatwierdzony', B: 'gotowy', C: 'gotowy', D: 'gotowy' } as const;

  it('w „Moi” pomija klientów innych osób, a bierze swoich i tych bez osoby', async () => {
    ustawBaze(GOTOWE, { zespol: osoby({ ja: ['A', 'D'], ola: ['B'] }) });
    await otworz(adresKlienta('A', '&widok=moi'));
    const poA = await otworz(linki(NAZWA)[0]!);
    expect(poA).toBe(adresKlienta('C', '&widok=moi'));
    // Stan cudzego klienta nie jest nawet czytany.
    expect(zapytania.filter((z) => z.firma === firma('B'))).toEqual([]);
    expect(await otworz(linki(NAZWA)[0]!)).toBe(adresKlienta('D', '&widok=moi'));
    expect(linki('Moi klienci')[0]).toBe(`/biuro/klienci?miesiac=${MIESIAC}&widok=moi`);
  });

  it('gdy nie wiadomo, kto kogo prowadzi, nie otwiera klienta innej osoby, tylko mówi to i pozwala ponowić', async () => {
    ustawBaze(GOTOWE, { zespol: null });
    for (const widok of ['&widok=moi', '']) {
      const adres = `${adresPrzejscia('A')}${widok}`;
      expect(await otworz(adres)).toBe(adres);
      expect(host.textContent).toContain('Nie udało się sprawdzić, kto prowadzi klientów.');
      expect(host.textContent).not.toContain('Nie ma więcej');
      expect(host.querySelector('button')).not.toBeNull();
    }
    expect(await otworz(`${adresPrzejscia('A')}&widok=wszyscy`)).toBe(adresKlienta('B', '&widok=wszyscy'));
  });

  it('bez widoku w adresie obowiązuje zapisany przy koncie', async () => {
    ustawBaze(GOTOWE, { zespol: osoby({ ola: ['B'] }, 'moi') });
    expect(await nastepnyPo('A')).toBe(adresKlienta('C'));
    ustawBaze(GOTOWE, { zespol: osoby({ ola: ['B'] }) });
    expect(await nastepnyPo('A')).toBe(adresKlienta('B'));
  });

  it('z listy zawężonej nazwą nie wychodzi poza nią, a gdy gotowych już nie ma, proponuje wszystkich', async () => {
    ustawBaze(GOTOWE);
    await otworz(adresKlienta('A', '&szukaj=firma+d'));
    expect(await otworz(linki(NAZWA)[0]!)).toBe(adresKlienta('D', '&szukaj=firma+d'));
    await otworz(linki(NAZWA)[0]!);
    expect(host.textContent).toContain('Nie ma więcej klientów gotowych do zatwierdzenia pasujących do „firma d”.');
    expect(await otworz(linki('Szukaj wśród wszystkich klientów')[0]!)).toBe(adresKlienta('B'));
  });

  it('koniec w „Moi” mówi, czyich klientów szukano, i przechodzi do wszystkich', async () => {
    ustawBaze(GOTOWE, { zespol: osoby({ ja: ['A'], ola: ['B', 'C', 'D'] }) });
    await otworz(adresKlienta('A', '&widok=moi'));
    await otworz(linki(NAZWA)[0]!);
    expect(host.textContent).toContain('Nie ma więcej klientów gotowych do zatwierdzenia wśród Twoich klientów.');
    expect(await otworz(linki('Szukaj wśród wszystkich klientów')[0]!)).toBe(adresKlienta('B', '&widok=wszyscy'));
  });
});

describe('gdy nie ma dokąd iść', () => {
  it('nieudany odczyt jednej firmy nie zatrzymuje przejścia, a bez innej gotowej strona o nim mówi', async () => {
    ustawBaze({ A: 'zatwierdzony', B: 'awaria', C: 'gotowy' });
    expect(await nastepnyPo('A')).toBe(adresKlienta('C'));
    ustawBaze({ A: 'zatwierdzony', B: 'awaria', C: 'zatwierdzony' });
    expect(await nastepnyPo('A')).toBe(adresPrzejscia('A'));
    expect(host.textContent).toContain('Nie ma więcej klientów gotowych do zatwierdzenia, ale jednej firmy nie udało się sprawdzić.');
    act(() => host.querySelector('button')!.click());
    expect(m.refresh).toHaveBeenCalled();
    ustawBaze({ A: 'zatwierdzony', B: 'awaria', C: 'awaria' });
    await nastepnyPo('A');
    expect(host.textContent).toContain('ale 2 firm nie udało się sprawdzić.');
  });

  it('bez gotowych jest jedno zdanie i dwa linki, a nie powrót do tego samego klienta', async () => {
    ustawBaze({ A: 'gotowy', B: 'do_decyzji' });
    expect(await nastepnyPo('A')).toBe(adresPrzejscia('A'));
    expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['Zatwierdzanie miesiąca, listopad 2026.', 'Nie ma więcej klientów gotowych do zatwierdzenia.']);
    expect([...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Wszyscy klienci', `/biuro/klienci?miesiac=${MIESIAC}`], ['Dziś', `/biuro?miesiac=${MIESIAC}`],
    ]);
    expect(host.querySelector('button')).toBeNull();
  });

  it('nieudany odczyt listy firm nie mówi, że gotowych nie ma', async () => {
    ustawBaze({ A: 'gotowy', B: 'gotowy' }, { listaPada: true });
    await otworz(adresPrzejscia('A'));
    expect(host.textContent).toContain('Nie udało się wczytać klientów.');
    expect(host.textContent).not.toContain('Nie ma więcej');
  });
});

describe('ile to kosztuje', () => {
  it('strona klienta robi tyle samo zapytań co przed zmianą i nie pyta o inne firmy', async () => {
    ustawBaze({ A: 'zatwierdzony', B: 'gotowy', C: 'gotowy' });
    await otworz(adresKlienta('A'));
    expect(zapytania).toHaveLength(ZAPYTAN_STRONY_KLIENTA);
    expect(zapytania.filter((z) => z.firma !== null && z.firma !== firma('A'))).toEqual([]);
  });

  it('przejście niczego nie zapisuje i kończy na partii z pierwszą gotową firmą', async () => {
    ustawBaze({ A: 'zatwierdzony', B: 'gotowy', C: 'gotowy', D: 'gotowy', E: 'gotowy', F: 'gotowy', G: 'gotowy' });
    await expect(Nastepny({ searchParams: parametry(adresPrzejscia('A')) })).rejects.toThrow(`REDIRECT ${adresKlienta('B')}`);
    expect(zapytania.filter((z) => z.zapis)).toEqual([]);
    // Partia ma 5 firm: od B do F.
    expect([...new Set(zapytania.flatMap((z) => (typeof z.firma === 'string' ? [z.firma] : [])))].sort()).toEqual((['B', 'C', 'D', 'E', 'F'] as const).map(firma));
  });
});

describe('gdzie stoi link', () => {
  const wZatwierdzeniu = () => [...host.querySelectorAll('section[aria-labelledby="zatwierdzenie"] a')].filter((a) => a.textContent === NAZWA).length;

  it.each<[string, Stan, number]>([
    ['przed zatwierdzeniem tylko na górze', 'gotowy', 0],
    ['po zatwierdzeniu także obok „Wyślij klientowi”', 'zatwierdzony', 1],
    ['po wysłaniu kwot także przy zdaniu o wysłaniu', 'wyslany', 1],
  ])('%s', async (_opis, stan, wSekcji) => {
    ustawBaze({ A: stan });
    await otworz(adresKlienta('A'));
    expect([linki(NAZWA).length, wZatwierdzeniu()]).toEqual([1 + wSekcji, wSekcji]);
    expect(new Set(linki(NAZWA))).toEqual(new Set([adresPrzejscia('A')]));
    expect(host.textContent!.includes('Wyślij klientowi')).toBe(stan === 'zatwierdzony');
  });
});

describe('„Wszyscy klienci” wraca na tę samą listę', () => {
  const FILTRY = '&stan=gotowy&rodzaj=dzialalnosc&szukaj=Firma+%26+C';
  const LISTA = `/biuro/klienci?miesiac=${MIESIAC}`;

  it('lista z filtrami i nazwą, klient, następny klient, kontrola JPK: filtry są te same', async () => {
    ustawBaze({ A: 'gotowy', B: 'gotowy' });
    await otworz(`${LISTA}&szukaj=firma&stan=gotowy`);
    await vi.waitFor(() => expect(host.textContent).not.toContain('Liczymy stan'));
    const doA = linki('Firma A')[0]!;
    await otworz(doA);
    expect(linki('Wszyscy klienci')).toEqual([`${LISTA}&stan=gotowy&szukaj=firma`]);
    const doB = await otworz(linki(NAZWA)[0]!);
    expect(doB.startsWith(adresKlienta('B'))).toBe(true);
    expect(linki('Wszyscy klienci')).toEqual([`${LISTA}&stan=gotowy&szukaj=firma`]);
    await otworz(linki('Porównaj plik JPK_V7M z fakturami z KSeF')[0]!);
    await otworz(linki('Miesiąc klienta')[0]!);
    expect(linki('Wszyscy klienci')).toEqual([`${LISTA}&stan=gotowy&szukaj=firma`]);
  });

  it('znaki specjalne w nazwie nie zmieniają adresu', async () => {
    ustawBaze({ A: 'gotowy' });
    await otworz(adresKlienta('A', FILTRY));
    expect(linki('Wszyscy klienci')).toEqual([`${LISTA}${FILTRY}`]);
  });

  it.each([
    ['bez filtrów, np. z „Dziś”', ''],
    ['adres powrotu spoza listy', '&powrot=https%3A%2F%2Fzly.example&lista=%2F%2Fzly.example&next=/dashboard'],
    ['nieznane i powtórzone wartości', '&stan=https://zly.example&rodzaj=dzialalnosc&rodzaj=spolka&szukaj=a&szukaj=b'],
  ])('%s: lista za ten miesiąc bez filtra', async (_opis, reszta) => {
    ustawBaze({ A: 'gotowy' });
    await otworz(adresKlienta('A', reszta));
    expect(linki('Wszyscy klienci')).toEqual([LISTA]);
  });

  it('gdy gotowych już nie ma, lista jest cała, bo z filtrem „Gotowy” byłaby pusta', async () => {
    ustawBaze({ A: 'zatwierdzony' });
    await otworz(`${adresPrzejscia('A')}${FILTRY}`);
    expect(linki('Wszyscy klienci')).toEqual([LISTA]);
  });
});
