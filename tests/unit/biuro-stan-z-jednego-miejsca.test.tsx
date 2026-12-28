// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { terminKwotyBiura } from '@/lib/biuro/kwota-biura';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, kontrola, powiazanie, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-117: „Dziś”, tablica i strona klienta mówią to samo o tej samej firmie, od wierszy bazy do trzech ekranów.
 * Atrapą jest baza, wynik modułu księgowości i nawigacja. Reguły `biuro_stan_miesiaca` sprawdza prawdziwa baza.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;

const m = vi.hoisted(() => ({ modul: true, baza: null as unknown, tenMiesiac: vi.fn(), adres: '' }));

vi.mock('server-only', () => ({}));
// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(m.adres),
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.baza, createClientForOrg: async () => m.baza, createAdminClient: () => m.baza }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.baza }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: async () => ({ success: true }) }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }) }));

const { default: Dzis } = await import('@/app/(dashboard)/biuro/page');
const { default: Klienci } = await import('@/app/(dashboard)/biuro/klienci/page');
const { default: Klient } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');

/** `T` to firma z testu, `DRUGA` to zawsze klient bez żadnej sprawy: zatwierdzony i wysłany. */
const [T, DRUGA, BIURO, POPRZEDNIE_BIURO] = [id(1), id(2), id(3), id(4)];
const MIESIAC = '2026-11';
const CZAS = '2026-12-05T10:00:00Z';

const faktura = (o: Row = {}): Row => ({
  id: id(60), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', issue_date: '2026-11-12', sale_date: null, net_total: '1000.00',
  currency: 'PLN', invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: [], fa3_data: {}, internal_number: 'FV/1', origin: 'ksef_import', correction_cause: null, ...o,
});
const ODRZUCONA = faktura({ id: id(61), internal_number: 'FV/3', ksef_status: 'rejected', ksef_environment: null, issue_date: '2026-03-10' });
const koszt = (o: Row = {}): Row => ({
  id: id(10), tenant_id: T, issue_date: '2026-11-10', seller_name: 'Dostawca', seller_nip: '5252241585', gross_amount: '123.00', is_reviewed: false,
  source: 'ksef_inbox', ksef_invoice_id: id(510), ocr_extracted_data: null, faktura: { currency: 'PLN' }, ...o,
});
const karta = (kind: string, payload: Row, o: Row = {}): Row => ({
  id: id(20), tenant_id: T, kind, status: 'open', expires_at: '2099-01-01T00:00:00Z', payload, title: 'Co to było?', created_at: '2026-12-01T10:00:00Z', executed_at: null, ...o,
});
const zapisMiesiaca = (tenant_id: string, o: Row = {}): Row => ({ ...zapis(), id: `m-${tenant_id}`, tenant_id, ...o });
/** Zatwierdzone kwoty takie, jakie moduł liczy teraz; `o` zmienia obie. */
const zatwierdzone = (tenant_id: string, o: Row = {}, zdrowotna = 49_835): MemoryTables => ({
  biuro_miesiace: [zapisMiesiaca(tenant_id, { zatwierdzono_o: CZAS, kwoty_wyslano_o: o.wyslano_o ?? null })],
  biuro_kwoty: SKLADKI.map((s) => ({
    id: `${tenant_id}-${s.rodzaj}`, biuro_id: BIURO, tenant_id, miesiac: '2026-11-01', wersja: 1, rodzaj: s.rodzaj, kwota_gr: s.rodzaj === 'zdrowotna' ? zdrowotna : s.kwotaGr,
    termin: '2026-12-21', zatwierdzil: null, zatwierdzono_o: CZAS, wyslano_o: null, zaplacono_o: null, zaplacil: null, zrodlo: 'program', ...o,
  })),
});
const WYSLANE = { wyslano_o: CZAS };
const razem = (...zestawy: MemoryTables[]): MemoryTables =>
  zestawy.reduce((wynik, z) => Object.fromEntries([...new Set([...Object.keys(wynik), ...Object.keys(z)])].map((t) => [t, [...(wynik[t] ?? []), ...(z[t] ?? [])]])), {});

interface Ustawienia {
  tabele?: MemoryTables;
  /** Liczniki, które baza oddaje w wierszu firmy. */
  wiersz?: Partial<BiuroStanMiesiacaRow>;
  /** Tabele, których odczyt pada, ale tylko dla firmy `T`. */
  pada?: string[];
  /** Tabela, której odczyt pada w zapytaniu o wiele firm naraz. */
  padaWspolny?: string;
  /** Dzień powiązania firmy `T` z biurem; domyślnie biuro prowadzi ją od dawna. */
  biuroOd?: string;
  adres?: string;
}

/** Tabele z zapytań o wiele firm naraz (`tenant_id` na liście) od ostatniego `ustawBaze`. */
let wspolneZapytania: string[] = [];
/** Tabele z zapytań o samą firmę `T`. */
let zapytaniaFirmy: string[] = [];

function ustawBaze({ tabele = { invoices: [faktura()] }, wiersz = {}, pada = [], padaWspolny, biuroOd }: Ustawienia) {
  wspolneZapytania = [];
  zapytaniaFirmy = [];
  const wszystko = razem(tabele, zatwierdzone(DRUGA, WYSLANE), { invoices: [faktura({ id: id(62), tenant_id: DRUGA })], biuro_klienci: [powiazanie(BIURO, T, biuroOd), powiazanie(BIURO, DRUGA)] });
  const pamiec = memoryClient(wszystko, { maxRows: 1000 });
  const wierszListy = (tenant_id: string, nazwa: string, o: Partial<BiuroStanMiesiacaRow>): BiuroStanMiesiacaRow => {
    const z = wszystko.biuro_miesiace!.find((w) => w.tenant_id === tenant_id) as unknown as BiuroStanMiesiacaRow | undefined;
    return {
      tenant_id, nazwa, nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0, najstarszy_miesiac_pytan: null,
      koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: z?.dokumenty_komplet_o ?? null, dokumenty_komplet_kto: null,
      sprawdzone_wyjatki: z?.sprawdzone_wyjatki ?? [], zatwierdzono_o: z?.zatwierdzono_o ?? null, zatwierdzil: null, kwoty_wyslano_o: z?.kwoty_wyslano_o ?? null, ...o,
    };
  };
  const lista = [wierszListy(T, 'Firma z testu', wiersz), wierszListy(DRUGA, 'Druga firma', {})];
  const wynik = (data: unknown) => Promise.resolve({ data, error: null });
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(5) } }, error: null }) },
    rpc: (nazwa: string) => {
      if (nazwa === 'moje_biura') return wynik([BIURO]);
      if (nazwa === 'moi_klienci_biura') return memoryClient({ w: lista.map((w) => ({ tenant_id: w.tenant_id, biuro_id: BIURO, rodzaj: w.rodzaj })) }).from('w').select();
      if (nazwa === 'biuro_stan_miesiaca') return wynik(lista);
      if (nazwa === 'biuro_klienci_bez_dostepu') return wynik(0);
      if (nazwa === 'bank_operations') return wynik({ pending: [], decided: [], accounts: [], pending_total: 0, confirmed_total: 0, skipped_total: 0 });
      return wynik([]);
    },
    from: (tabela: string) => {
      const q = pamiec.from(tabela) as unknown as Record<string, (...a: unknown[]) => unknown>;
      q.returns = () => q;
      const eq = q.eq!;
      let firma: unknown;
      q.eq = (kolumna: unknown, wartosc: unknown) => {
        if (kolumna === 'tenant_id') firma = wartosc;
        eq(kolumna, wartosc);
        return q;
      };
      const wLiscie = q.in!;
      let wspolne = false;
      q.in = (kolumna: unknown, wartosci: unknown) => {
        if (kolumna === 'tenant_id') wspolne = true;
        wLiscie(kolumna, wartosci);
        return q;
      };
      const then = q.then!;
      q.then = (tak: unknown, nie: unknown) => {
        if (wspolne) wspolneZapytania.push(tabela);
        if (firma === T) zapytaniaFirmy.push(tabela);
        const awaria = (firma === T && pada.includes(tabela)) || (wspolne && padaWspolny === tabela);
        return awaria ? Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak as never) : then.call(q, tak, nie);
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

/** Adres linku do kontroli JPK w wierszu firmy. */
const linkKontroli = (wiersz: Element | null | undefined) => wiersz?.querySelector('a[href*="/kontrola-jpk"]')?.getAttribute('href') ?? null;

/** Co o firmie `T` mówi każdy z trzech ekranów. */
async function ekrany(u: Ustawienia = {}, miesiac = MIESIAC) {
  m.adres = `miesiac=${miesiac}${u.adres ?? ''}`;
  ustawBaze(u);
  const searchParams = Promise.resolve({ miesiac });

  await pokaz((await Dzis({ searchParams })) as ReactElement);
  const wiersz = [...host.querySelectorAll('li')].find((li) => li.querySelector('a')?.textContent === 'Firma z testu');
  const dzis = {
    grupa: wiersz?.closest('section')?.querySelector('h2')?.textContent?.replace(/ \(\d+\)$/, '') ?? null,
    zdanie: wiersz?.querySelector('p')?.textContent ?? null,
    kontrola: linkKontroli(wiersz),
    tekst: host.textContent!,
  };

  await pokaz((await Klienci({ searchParams })) as ReactElement);
  const wierszTablicy = [...host.querySelectorAll('tbody tr')].find((tr) => tr.textContent!.includes('Firma z testu'));
  const tablica = wierszTablicy?.querySelector('[data-braki]')?.textContent ?? null;
  const druga = [...host.querySelectorAll('tbody tr')].find((tr) => tr.textContent!.includes('Druga firma'))?.querySelector('[data-braki]')?.textContent ?? null;
  const firmy = [...host.querySelectorAll('tbody tr a')].map((a) => a.textContent);
  const kontrolaNaTablicy = linkKontroli(wierszTablicy);

  await pokaz((await Klient({ params: Promise.resolve({ tenantId: T }), searchParams })) as ReactElement);
  const strona = {
    przeszkody: [...host.querySelectorAll('section[aria-labelledby="zatwierdzenie"] li')].map((li) => li.textContent!),
    doObejrzenia: [...host.querySelectorAll('section[aria-labelledby="wyjatki"] li')].map((li) => li.textContent!),
    zatwierdzenie: host.querySelector('section[aria-labelledby="zatwierdzenie"]')?.textContent ?? '',
    kontrola: host.querySelector('[data-wiersz="kontrola_jpk"]')?.textContent ?? '',
    sprzedaz: host.querySelector('[data-wiersz="sprzedaz"]')?.textContent ?? '',
  };
  return { dzis, tablica, kontrolaNaTablicy, druga, firmy, strona };
}

/** Stan w filtrze tablicy: firma jest na liście tylko przy swoim. */
const przyFiltrze = async (u: Ustawienia, stan: string) => (await ekrany({ ...u, adres: `&stan=${stan}` })).firmy.includes('Firma z testu');

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.modul = true;
  m.tenMiesiac.mockReset().mockResolvedValue(wyliczenie());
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

const BEZ_ZDROWOTNEJ = [SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Brakuje przychodu.' }];

describe('„Do decyzji” z tym samym pierwszym powodem co na stronie klienta', () => {
  it.each<[string, Ustawienia, () => void, string]>([
    ['brak kwoty składki', {}, () => m.tenMiesiac.mockResolvedValue(wyliczenie(BEZ_ZDROWOTNEJ)), 'Wpisz kwotę: składka zdrowotna.'],
    ['wyłączony moduł', {}, () => { m.modul = false; }, 'Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.'],
    ['faktura z marca odrzucona przez KSeF', { tabele: { invoices: [faktura(), ODRZUCONA] } }, () => {}, '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.'],
    ['brak połączenia z KSeF', { wiersz: { ksef_podlaczony: false } }, () => {}, 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają.'],
  ])('%s', async (_opis, u, ustaw, powod) => {
    ustaw();
    const { dzis, tablica, strona } = await ekrany(u);
    const [pierwszy, ...reszta] = strona.przeszkody;
    expect(pierwszy).toContain(powod);
    const zdanie = `${pierwszy}${reszta.length > 0 ? ` I jeszcze ${reszta.length} powód.` : ''}`;
    expect(dzis).toMatchObject({ grupa: 'Do decyzji', zdanie });
    expect(tablica).toBe(zdanie);
    expect(await przyFiltrze(u, 'do_decyzji')).toBe(true);
    expect(await przyFiltrze(u, 'gotowy')).toBe(false);
  });

  it('bez przeszkód: gotowy na listach, a na stronie nie ma powodu, żeby nie zatwierdzić', async () => {
    const { dzis, tablica, strona } = await ekrany();
    expect(strona.przeszkody).toEqual([]);
    expect(dzis.tekst).toContain('1 działalność czeka na zatwierdzenie');
    expect(tablica).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
    expect(await przyFiltrze({}, 'gotowy')).toBe(true);
  });

  it('nowa sprawa po zatwierdzeniu i wysłaniu wraca do decyzji', async () => {
    const u = { tabele: razem(zatwierdzone(T, WYSLANE), { invoices: [faktura(), ODRZUCONA] }) };
    const { dzis, tablica } = await ekrany(u);
    expect(dzis.grupa).toBe('Do decyzji');
    expect(tablica).toBe('Miesiąc jest już zatwierdzony. 1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
  });

  it('brak KSeF po zatwierdzeniu, przed wysłaniem: powód z list stoi też na stronie zatwierdzonego miesiąca', async () => {
    const { tablica, strona } = await ekrany({ tabele: razem(zatwierdzone(T), { invoices: [faktura()] }), wiersz: { ksef_podlaczony: false } });
    expect(strona.przeszkody).toEqual([expect.stringContaining('Firma nie jest połączona z KSeF')]);
    expect(tablica).toBe(`Miesiąc jest już zatwierdzony. ${strona.przeszkody[0]}`);
    expect(strona.zatwierdzenie).toContain('Po zatwierdzeniu doszło:');
  });
});

describe('brak KSeF w miesiącu, którego kwoty klient już ma (Z-177)', () => {
  const POWOD = 'Firma nie jest połączona z KSeF, więc jej faktury nie spływają.';
  const PO_ZATWIERDZENIU = 'Po zatwierdzeniu doszło:';
  const ODLACZONY = { ksef_podlaczony: false };
  const WYGASL = { ...ODLACZONY, ksef_certyfikat_wygasl_o: '2026-12-08T10:00:00Z' };
  const wyslany = (...tabele: MemoryTables[]): Ustawienia => ({ tabele: razem(zatwierdzone(T, WYSLANE), { invoices: [faktura()] }, ...tabele), wiersz: ODLACZONY });
  /** Zdrowotna z programu biura i lista dokumentów z chwili zatwierdzenia: tylko wtedy nowy dokument wymaga ponownego zatwierdzenia (Z-149). */
  const zDokumentem = (): MemoryTables => {
    const t = zatwierdzone(T, WYSLANE);
    Object.assign(t.biuro_miesiace![0]!, { zatwierdzone_dokumenty: { zatwierdzono_o: CZAS, koszty: [], sprzedaz: [{ id: id(60), kwota_gr: 100_000, waluta: 'PLN' }] } });
    t.biuro_kwoty!.find((k) => k.rodzaj === 'zdrowotna')!.zrodlo = 'biuro';
    const wpisana = { id: id(80), biuro_id: BIURO, tenant_id: T, miesiac: '2026-11-01', rodzaj: 'zdrowotna', kwota_gr: 49_835, wpisal: null, wpisano_o: CZAS, wycofal: null, wycofano_o: null };
    return razem(t, { biuro_kwoty_wpisane: [wpisana] });
  };
  const etapDokumenty = () => host.querySelector('[data-wiersz="dokumenty"]')?.textContent ?? '';

  it.each([['wygasły certyfikat', WYGASL], ['odłączony KSeF', ODLACZONY]])('%s: na listach „Zatwierdzony”, na stronie nic nie doszło, a ostrzeżenie o certyfikacie zostaje', async (_opis, wiersz) => {
    const u = { ...wyslany(), wiersz };
    const { dzis, tablica, strona } = await ekrany(u);
    expect(dzis.grupa).toBeNull();
    expect(dzis.tekst).toContain('Nie ma nic do zrobienia');
    expect(tablica).toBe('Miesiąc jest zatwierdzony, kwoty są wysłane.');
    expect(strona.przeszkody).toEqual([]);
    expect(strona.zatwierdzenie).not.toContain(PO_ZATWIERDZENIU);
    // Sam przycisk zostaje, tak jak na liście: komplet dalej można oznaczyć i cofnąć.
    expect(strona.zatwierdzenie).toContain('Dokumenty kompletne');
    expect(etapDokumenty()).toContain('Kwoty są już wysłane, a faktury z KSeF teraz nie spływają.');
    expect(host.querySelector('[data-certyfikat]') !== null).toBe(wiersz === WYGASL);
    expect(await przyFiltrze(u, 'zatwierdzony')).toBe(true);
    expect(await przyFiltrze(u, 'do_decyzji')).toBe(false);
  });

  const ZDJECIE = koszt({ source: 'ocr_photo', ksef_invoice_id: null, faktura: null, kpir_column: 'col_13', category_label: 'Paliwo', categorization_method: 'ml_heuristic', categorization_confidence: '0.60',
    ocr_extracted_data: { currency: 'PLN', uwagi_odczytu: [] }, created_at: '2026-12-08T10:00:00Z' });
  it.each<[string, Ustawienia, string, string, boolean]>([
    ['miesiąc niezatwierdzony', { ...wyslany(), tabele: { invoices: [faktura()] } }, 'Do decyzji', POWOD, true],
    ['zatwierdzony i niewysłany', { ...wyslany(), tabele: razem(zatwierdzone(T), { invoices: [faktura()] }) }, 'Do decyzji', POWOD, true],
    ['wysłany, a kwoty się zmieniły', { ...wyslany(), tabele: razem(zatwierdzone(T, WYSLANE, 40_000), { invoices: [faktura()] }) }, 'Do ponownego zatwierdzenia', 'Dane się zmieniły', true],
    ['wysłany, a potem doszedł dokument', { ...wyslany(), tabele: razem(zDokumentem(), { invoices: [faktura()], expenses: [ZDJECIE] }) }, 'Do ponownego zatwierdzenia', 'Po zatwierdzeniu doszedł 1 koszt', true],
    ['wysłany, a potem przyszło pytanie', wyslany({ flo_proposals: [karta('payment.unknown', { month: MIESIAC })] }), 'Czeka na klienta', '1 pytanie', false],
    ['wysłany, a potem doszła odrzucona faktura', wyslany({ invoices: [ODRZUCONA] }), 'Do decyzji', '1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.', false],
  ])('prawdziwa sprawa zostaje: %s', async (_opis, u, grupa, zdanie, zPowodemKsef) => {
    const { dzis, tablica, strona } = await ekrany(u);
    expect(dzis.grupa).toBe(grupa);
    expect(tablica).toContain(zdanie);
    expect(strona.zatwierdzenie.includes(POWOD)).toBe(zPowodemKsef);
    expect(strona.zatwierdzenie).toContain('Dokumenty kompletne');
  });

  const wpis = (komplet: boolean, created_at: string, o: Row = {}): Row => ({
    id: `${created_at}-${komplet}`, tenant_id: T, action: 'biuro.documents_marked', metadata: { miesiac: '2026-11-01', komplet }, created_at, ...o,
  });
  const PRZED = '2026-12-04T10:00:00Z';
  const PO = '2026-12-06T10:00:00Z';
  it.each<[string, Row[], boolean]>([
    ['cofnięty po zatwierdzeniu', [wpis(true, PRZED), wpis(false, PO)], true],
    ['cofnięty, oznaczony i znowu cofnięty', [wpis(false, PO), wpis(true, '2026-12-07T10:00:00Z'), wpis(false, '2026-12-08T10:00:00Z')], true],
    ['cofnięty przed zatwierdzeniem, gdy KSeF jeszcze działał', [wpis(true, '2026-12-03T10:00:00Z'), wpis(false, PRZED)], false],
    ['cofnięty w innym miesiącu', [wpis(false, PO, { metadata: { miesiac: '2026-10-01', komplet: false } })], false],
    ['cofnięty w innej firmie', [wpis(false, PO, { tenant_id: DRUGA })], false],
  ])('komplet %s: powód o KSeF stoi tylko, gdy biuro samo otworzyło ten miesiąc', async (_opis, audit_logs, otwarty) => {
    const { dzis, tablica, strona } = await ekrany(wyslany({ audit_logs }));
    expect(dzis.grupa).toBe(otwarty ? 'Do decyzji' : null);
    expect(tablica!.includes(POWOD)).toBe(otwarty);
    expect(strona.przeszkody).toEqual(otwarty ? [expect.stringContaining(POWOD)] : []);
  });

  it('nieudany odczyt dziennika nie zamyka miesiąca, a firma z działającym KSeF w ogóle o niego nie pyta', async () => {
    const { dzis, tablica, strona } = await ekrany({ ...wyslany(), pada: ['audit_logs'] });
    expect(dzis.grupa).toBe('Nie udało się sprawdzić');
    expect(tablica).toBe('Nie udało się sprawdzić. Odśwież stronę za chwilę.');
    expect(strona.zatwierdzenie).toContain(POWOD);
    ustawBaze({ ...wyslany(), wiersz: {} });
    await Klienci({ searchParams: Promise.resolve({ miesiac: MIESIAC }) }).then((e) => pokaz(e as ReactElement));
    expect(zapytaniaFirmy).not.toContain('audit_logs');
  });

  it('ten sam dokument na liście z zatwierdzenia nie jest nową sprawą, więc powodu o KSeF też nie ma', async () => {
    const { tablica, strona } = await ekrany({ ...wyslany(), tabele: razem(zDokumentem(), { invoices: [faktura()] }) });
    expect(tablica).toBe('Miesiąc jest zatwierdzony, kwoty są wysłane.');
    expect(strona.zatwierdzenie).not.toContain(POWOD);
  });
});

describe('wynik kontroli JPK_V7M na listach (Z-167)', () => {
  const LINK = `/biuro/klient/${T}/kontrola-jpk?miesiac=${MIESIAC}`;
  const GOTOWY = 'Niczego nie brakuje, miesiąc czeka na zatwierdzenie.';
  const zBledem = (o: Row = {}): Row => ({ ...kontrola({ faktur: 2, zgodnych: 1, bledow: 1, faktur_miesiaca: 0 }), tenant_id: T, biuro_id: BIURO, ...o });
  const dzialalnosc = (...kontrole: Row[]): Ustawienia => ({ tabele: { expenses: [koszt({ is_reviewed: true })], biuro_kontrole_jpk: kontrole } });
  const spolka = (...kontrole: Row[]): Ustawienia => ({
    tabele: { biuro_kontrole_jpk: kontrole, biuro_miesiace: [zapisMiesiaca(T, { dokumenty_komplet_o: CZAS })] }, wiersz: { rodzaj: 'spolka', dokumenty_komplet_o: CZAS },
  });

  it.each<[string, Ustawienia]>([
    ['działalność gotowa do zatwierdzenia', dzialalnosc(zBledem({ tryb: 'dopasowanie' }))],
    ['spółka z kompletem', spolka(zBledem())],
  ])('%s z jednym błędem: „Do decyzji” z powodem i linkiem do kontroli', async (_opis, u) => {
    const { dzis, tablica, kontrolaNaTablicy, druga } = await ekrany(u);
    expect(dzis).toMatchObject({ grupa: 'Do decyzji', zdanie: expect.stringMatching(/^Kontrola JPK_V7M: błędy: 1\./), kontrola: LINK });
    expect(tablica).toBe(dzis.zdanie);
    expect(kontrolaNaTablicy).toBe(LINK);
    expect(druga).toBe('Miesiąc jest zatwierdzony, kwoty są wysłane.');
    expect(await przyFiltrze(u, 'do_decyzji')).toBe(true);
    expect(await przyFiltrze(u, 'gotowy')).toBe(false);
  });

  it('miesiąca nie wstrzymuje: na stronie działalności nie ma przeszkody, a błąd stoi na liście kontrolnej', async () => {
    const { strona } = await ekrany(dzialalnosc(zBledem({ tryb: 'dopasowanie' })));
    expect(strona.przeszkody).toEqual([]);
    expect(strona.zatwierdzenie).not.toContain('Nie można jeszcze zatwierdzić');
    expect(strona.kontrola).toContain('Błędy: 1.');
  });

  it('znika po kontroli poprawionego pliku', async () => {
    const poprawiony = zBledem({ id: id(921), tryb: 'dopasowanie', kiedy: '2026-12-02T10:00:00Z', zgodnych: 2, bledow: 0 });
    const { tablica, kontrolaNaTablicy } = await ekrany(dzialalnosc(zBledem({ tryb: 'dopasowanie' }), poprawiony));
    expect([tablica, kontrolaNaTablicy]).toEqual([GOTOWY, null]);
    // Faktury po kontroli liczymy tylko przy błędach: inaczej każda firma na liście miałaby kilka zapytań więcej.
    ustawBaze(dzialalnosc(poprawiony));
    await Klienci({ searchParams: Promise.resolve({ miesiac: MIESIAC }) }).then((e) => pokaz(e as ReactElement));
    expect(zapytaniaFirmy.filter((t) => t === 'tenants')).toEqual([]);
  });

  it('przy innym powodzie stoi po nim, bez linku', async () => {
    const u = dzialalnosc(zBledem({ tryb: 'dopasowanie' }));
    const { tablica, kontrolaNaTablicy } = await ekrany({ ...u, wiersz: { ksef_podlaczony: false } });
    expect(tablica).toMatch(/^Firma nie jest połączona z KSeF.* I jeszcze 1 powód\.$/);
    expect(kontrolaNaTablicy).toBeNull();
  });

  it('nieudany odczyt nie udaje ani błędu, ani zgodności, a miesiąc dalej da się zatwierdzić', async () => {
    const { dzis, tablica, strona } = await ekrany({ ...dzialalnosc(), pada: ['biuro_kontrole_jpk'] });
    expect(dzis.grupa).toBe('Nie udało się sprawdzić');
    expect(tablica).toBe('Nie udało się sprawdzić. Odśwież stronę za chwilę.');
    expect(strona.przeszkody).toEqual([]);
  });
});

describe('po zatwierdzeniu', () => {
  const NIC = 'Nie ma nic do zrobienia';
  const z = (o: Row = {}, zdrowotna?: number): Ustawienia => ({ tabele: razem(zatwierdzone(T, o, zdrowotna), { invoices: [faktura()] }) });

  it('niewysłane kwoty to „Do wysłania”', async () => {
    const { dzis, tablica } = await ekrany(z());
    expect(dzis.grupa).toBe('Do wysłania');
    expect(tablica).toBe('Miesiąc jest zatwierdzony, kwoty czekają na wysłanie.');
    expect(dzis.tekst).not.toContain(NIC);
    expect(await przyFiltrze(z(), 'do_wyslania')).toBe(true);
  });

  it.each<[string, Ustawienia, string]>([
    ['sprzedaż po wysłaniu zmieniła składkę', z(WYSLANE, 40_000), 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone.'],
    ['kwoty zatwierdziło poprzednie biuro', z({ ...WYSLANE, biuro_id: POPRZEDNIE_BIURO }), 'Te kwoty zatwierdziło poprzednie biuro.'],
  ])('%s: „Do ponownego zatwierdzenia”', async (_opis, u, powod) => {
    const { dzis, tablica, strona } = await ekrany(u);
    expect(dzis.grupa).toBe('Do ponownego zatwierdzenia');
    expect(tablica).toContain(powod);
    expect(strona.zatwierdzenie).toContain(tablica!);
    expect(dzis.tekst).not.toContain(NIC);
    expect(await przyFiltrze(u, 'do_ponownego')).toBe(true);
  });

  it('„Nie ma nic do zrobienia” stoi, gdy każda działalność ma aktualne i wysłane kwoty', async () => {
    const { dzis, tablica } = await ekrany(z(WYSLANE));
    expect(dzis.tekst).toContain(NIC);
    expect(tablica).toBe('Miesiąc jest zatwierdzony, kwoty są wysłane.');
  });
});

describe('sprawy, o których wiedziała tylko strona klienta', () => {
  it('odpowiedź „nie wiem” to „Do decyzji”', async () => {
    const zgoda = { id: id(30), tenant_id: T, proposal_id: id(20), user_id: id(6), consumed_at: CZAS, snapshot: { input: { value: 'nie_wiem' }, payload: { odpowiedzi: ['inne', 'nie_wiem'].map((o) => ({ id: o, label: o })) } } };
    const u = { tabele: { invoices: [faktura()], flo_proposals: [karta('payment.unknown', { month: MIESIAC, data: '2026-11-20' }, { status: 'done', executed_at: CZAS })], flo_approvals: [zgoda] } };
    const { dzis, tablica, strona } = await ekrany(u);
    expect(strona.doObejrzenia[0]).toContain('Nie wiem, zapytaj biuro');
    expect(dzis.grupa).toBe('Do decyzji');
    expect(tablica).toBe('1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
  });

  it.each([
    ['podwykonawca', 'Klient ma rachunek na 1 850,00 zł, jeszcze go nie dodał'],
    ['inne', 'Przelew 1 850,00 zł bez dokumentu, klient odpowiedział „Inne”'],
  ])('odpowiedź „%s” bez kosztu to „Do decyzji” wszędzie, dopóki klient nie doda dokumentu (Z-165)', async (value, tytul) => {
    const zgoda = { id: id(30), tenant_id: T, proposal_id: id(20), user_id: id(6), consumed_at: CZAS, snapshot: { input: { value }, payload: { odpowiedzi: ['podwykonawca', 'inne'].map((o) => ({ id: o, label: o })) } } };
    const przelew = { month: MIESIAC, data: '2026-11-14', kwotaGr: 185_000, waluta: 'PLN', kontrahent: 'Jan Testowy' };
    const u = (expenses: Row[] = []): Ustawienia => ({
      tabele: { invoices: [faktura()], expenses, flo_proposals: [karta('payment.unknown', przelew, { status: 'done', executed_at: CZAS })], flo_approvals: [zgoda] },
    });
    const { dzis, tablica, strona } = await ekrany(u());
    expect(strona.doObejrzenia).toHaveLength(1);
    for (const tekst of [tytul, 'Przelew z 14.11.2026, odbiorca: Jan Testowy.', 'Sprawdzone']) expect(strona.doObejrzenia[0]).toContain(tekst);
    expect(strona.przeszkody).toEqual(['1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.']);
    expect(dzis.grupa).toBe('Do decyzji');
    expect(tablica).toBe(strona.przeszkody[0]);

    // Rachunek wystawiony w grudniu: nie ma go w kosztach listopada, a pozycję zamyka.
    const dodany = await ekrany(u([koszt({ issue_date: '2026-12-03', gross_amount: 1850, is_reviewed: true })]));
    expect(dodany.strona).toMatchObject({ doObejrzenia: [], przeszkody: [] });
    expect(dodany.tablica).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
  });

  /** Po jednej karcie „mam rachunek” na 1 850,00 zł na każdy podany dzień przelewu. */
  const rachunki = (...dni: string[]): MemoryTables => ({
    flo_proposals: dni.map((data, i) => karta('payment.unknown', { month: data.slice(0, 7), data, kwotaGr: 185_000, waluta: 'PLN', kontrahent: 'Jan Testowy' }, { id: id(20 + i), status: 'done', executed_at: CZAS })),
    flo_approvals: dni.map((_, i) => ({
      id: id(30 + i), tenant_id: T, proposal_id: id(20 + i), user_id: id(6), consumed_at: CZAS, snapshot: { input: { value: 'podwykonawca' }, payload: { odpowiedzi: ['podwykonawca', 'inne'].map((o) => ({ id: o, label: o })) } },
    })),
  });

  it('zatwierdzony i wysłany miesiąc wraca do decyzji, gdy starszy przelew zabierze mu koszt, a wysłane kwoty i zatwierdzenie zostają (Z-165)', async () => {
    const expenses = [koszt({ issue_date: '2026-11-05', gross_amount: 1850, is_reviewed: true })];
    const u = (dni: string[], sprawdzone_wyjatki: string[] = []): Ustawienia => {
      const kwoty = zatwierdzone(T, WYSLANE);
      return { tabele: razem({ ...kwoty, biuro_miesiace: kwoty.biuro_miesiace!.map((w) => ({ ...w, sprawdzone_wyjatki, zatwierdzone_dokumenty: { zatwierdzono_o: CZAS, koszty: [{ id: id(10), kwota_gr: 185_000, waluta: 'PLN' }], sprzedaz: [{ id: id(60), kwota_gr: 100_000 }] } })) }, { invoices: [faktura()], expenses }, rachunki(...dni)) };
    };
    const WYSLANY = 'Miesiąc jest zatwierdzony, kwoty są wysłane.';
    expect((await ekrany(u(['2026-11-14']))).tablica).toBe(WYSLANY);

    const { dzis, tablica, strona } = await ekrany(u(['2026-11-14', '2026-10-20']));
    expect(dzis.grupa).toBe('Do decyzji');
    expect(tablica).toBe('Miesiąc jest już zatwierdzony. 1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
    expect(strona.doObejrzenia).toHaveLength(1);
    // Kwoty klienta się nie zmieniły, więc nikt nie prosi o ponowne zatwierdzenie.
    expect(strona.zatwierdzenie).not.toContain('Dane się zmieniły');

    expect((await ekrany(u(['2026-11-14', '2026-10-20'], [`pytanie:${id(20)}:dokument`]))).tablica).toBe(WYSLANY);
  });

  it('nieudane sprawdzenie rachunku do przelewu: strona mówi, że lista może być niepełna, i nie pozwala zatwierdzić, a listy nie zgadują stanu (Z-165)', async () => {
    const u: Ustawienia = { tabele: razem({ invoices: [faktura()], expenses: [koszt({ issue_date: '2026-12-03', gross_amount: 1850 })] }, rachunki('2026-11-14')), pada: ['expense_receipt_matches'] };
    const { dzis, strona } = await ekrany(u);
    const komunikat = 'Nie udało się sprawdzić, czy klient dodał rachunki do przelewów.';
    expect(host.textContent).toContain(`${komunikat} Lista może być niepełna.`);
    expect(strona.przeszkody).toEqual([komunikat]);
    expect(dzis.grupa).not.toBe('Do decyzji');
    expect(await przyFiltrze(u, 'gotowy')).toBe(false);
  });

  it('koszt „Sprawdzone” nie liczy się nigdzie, a po zmianie kwoty wraca wszędzie', async () => {
    const z = (kwota: string): Ustawienia => ({
      tabele: { invoices: [faktura()], expenses: [koszt({ gross_amount: kwota })], biuro_miesiace: [zapisMiesiaca(T, { sprawdzone_wyjatki: [`koszt:${id(10)}:12300`] })] },
      wiersz: { koszty_do_opisania: 1 },
    });
    const sprawdzony = await ekrany(z('123.00'));
    expect(sprawdzony.strona).toMatchObject({ przeszkody: [], doObejrzenia: [] });
    expect(sprawdzony.dzis.grupa).toBeNull();
    expect(sprawdzony.tablica).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
    const zmieniony = await ekrany(z('150.00'));
    expect(zmieniony.strona.doObejrzenia).toHaveLength(1);
    expect(zmieniony.dzis.grupa).toBe('Do decyzji');
    expect(zmieniony.tablica).toBe(zmieniony.strona.przeszkody[0]);
  });

  it('faktura cofnięta do szkicu po nieudanej wysyłce (Z-121) to „Do decyzji” wszędzie', async () => {
    const szkic = faktura({ id: id(63), ksef_status: 'draft', created_at: CZAS });
    const wpis = { id: id(70), tenant_id: T, entity_type: 'invoice', action: 'invoice.send_reset', entity_id: szkic.id };
    const { dzis, tablica, strona } = await ekrany({ tabele: { invoices: [faktura(), szkic], audit_logs: [wpis] } });
    expect(strona.doObejrzenia[0]).toContain('Faktura cofnięta do szkicu');
    expect(dzis.grupa).toBe('Do decyzji');
    expect(tablica).toBe(strona.przeszkody[0]);
  });

  it('kwoty wpisane przez biuro przy wyłączonym module: miesiąc da się zatwierdzić i nigdzie nie jest „Do decyzji”', async () => {
    m.modul = false;
    const biuro_kwoty_wpisane = SKLADKI.map((s) => ({ id: `w-${s.rodzaj}`, tenant_id: T, biuro_id: BIURO, miesiac: '2026-11-01', rodzaj: s.rodzaj, kwota_gr: 50_000, wpisal: null, wpisano_o: CZAS, wycofano_o: null }));
    const { dzis, tablica, strona } = await ekrany({ tabele: { invoices: [faktura()], biuro_kwoty_wpisane } });
    expect(strona.przeszkody).toEqual([]);
    // Druga firma też nie ma modułu, a kwot nikt jej nie wpisał, więc ona wraca do biura.
    expect(dzis.grupa).toBeNull();
    expect(dzis.tekst).toContain('2 działalności: 1 gotowa');
    expect(tablica).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
  });

  it('kwoty z programu biura: korekta bez przyczyny i odrzucona faktura nie wstrzymują miesiąca, a numer faktury zostaje w wierszu „Sprzedaż” (Z-136)', async () => {
    m.modul = false;
    const biuro_kwoty_wpisane = SKLADKI.map((s) => ({ id: `w-${s.rodzaj}`, tenant_id: T, biuro_id: BIURO, miesiac: '2026-11-01', rodzaj: s.rodzaj, kwota_gr: 50_000, wpisal: null, wpisano_o: CZAS, wycofano_o: null }));
    const korekta = faktura({ id: id(63), internal_number: 'KOR/1', invoice_kind: 'correction', invoice_type: 'KOR', net_total: '-50.05' });
    const u = { tabele: { invoices: [faktura(), ODRZUCONA, korekta], biuro_kwoty_wpisane } };
    const { dzis, tablica, strona } = await ekrany(u);
    expect([strona.doObejrzenia, strona.przeszkody]).toEqual([[], []]);
    expect(dzis.grupa).toBeNull();
    expect(tablica).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
    expect(await przyFiltrze(u, 'gotowy')).toBe(true);
    expect(strona.sprzedaz).toContain('poza sumą: FV/3 z 10.03.2026.');
  });

  it('klient z KSeF bez dokumentów: tablica o tym mówi', async () => {
    const { tablica } = await ekrany({ tabele: { invoices: [] }, wiersz: { dokumenty: 0 } });
    expect(tablica).toBe('0 dokumentów w tym miesiącu. Miesiąc czeka na zatwierdzenie.');
  });

  it('koszt z połączoną kopią, o który pytamy, wszędzie czeka na klienta', async () => {
    const u: Ustawienia = {
      tabele: {
        invoices: [faktura()],
        expenses: [koszt(), koszt({ id: id(11), source: 'ocr_photo', ksef_invoice_id: null, faktura: null })],
        expense_ksef_copies: [{ id: id(40), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(10), status: 'linked' }],
        flo_proposals: [karta('expense.vehicle', { expenseId: id(11) })],
      },
      wiersz: { koszty_do_opisania: 1 },
    };
    const { dzis, tablica, strona } = await ekrany(u);
    expect(strona.przeszkody).toEqual(['1 pytanie do klienta czeka na odpowiedź.']);
    expect(dzis).toMatchObject({ grupa: 'Czeka na klienta', zdanie: '1 pytanie do klienta, czeka 9 dni.' });
    expect(tablica).toBe('Brakuje: odpowiedzi na 1 pytanie.');
  });

  it('spółka: powód „Do decyzji” da się obejrzeć i zamknąć na jej stronie', async () => {
    const { dzis, tablica, strona } = await ekrany({ tabele: { expenses: [koszt()], biuro_miesiace: [zapisMiesiaca(T, { dokumenty_komplet_o: CZAS })] }, wiersz: { rodzaj: 'spolka', koszty_do_opisania: 1 } });
    expect(dzis.grupa).toBe('Do decyzji');
    expect(tablica).toBe('1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
    expect(strona.doObejrzenia).toHaveLength(1);
    expect(strona.doObejrzenia[0]).toContain('Sprawdzone');
  });

  it('spółka bez otwartych spraw czeka tylko na komplet dokumentów', async () => {
    const z = (komplet: string | null): Ustawienia => ({ tabele: { biuro_miesiace: [zapisMiesiaca(T, { dokumenty_komplet_o: komplet })] }, wiersz: { rodzaj: 'spolka' } });
    expect((await ekrany(z(null))).dzis.grupa).toBe('Brak dokumentów');
    const { dzis, tablica } = await ekrany(z(CZAS));
    expect(dzis.tekst).toContain('Nie ma nic do zrobienia');
    expect(tablica).toBe('Niczego nie brakuje.');
  });
});

describe('pytanie, na które klient nie odpowiedział (Z-124)', () => {
  const PYTANIE = 'Za co był ten przelew?';
  /** Pytanie o przelew z 20.11.2026 r., zadane 21 listopada na 30 dni. */
  const przelew = (o: Row = {}) => karta('payment.unknown', { month: MIESIAC, data: '2026-11-20', kwotaGr: 123_000, waluta: 'PLN', kontrahent: 'Jan Testowy' }, {
    topic_key: 'payment.unknown:op-1', title: 'Tytuł karty', created_at: '2026-11-21T10:00:00Z', expires_at: '2026-12-21T10:00:00Z', dismissed_reason: null, ...o,
  });
  const PO_TERMINIE = { status: 'expired', dismissed_reason: 'auto_expired' };
  const NIE_TERAZ = { status: 'dismissed', dismissed_reason: 'not_now' };
  const z = (karty: Row[], o: Ustawienia = {}): Ustawienia => ({ ...o, tabele: { invoices: [faktura()], flo_proposals: karty, ...o.tabele } });
  /** Dzień po terminie pytania. */
  beforeEach(() => void vi.setSystemTime(new Date('2026-12-22T12:00:00Z')));

  it.each<[string, Row, string]>([
    ['po 30 dniach, zanim poranny przebieg zmieni stan karty', przelew(), 'nie odpowiedział w terminie'],
    ['po 30 dniach, gdy karta już wygasła', przelew(PO_TERMINIE), 'nie odpowiedział w terminie'],
    ['po „Nie teraz”', przelew(NIE_TERAZ), 'Klient zamknął pytanie'],
  ])('%s: „Do decyzji” na listach i pozycja „Do obejrzenia”, a „Sprawdzone” zamyka ją wszędzie', async (_opis, pytanie, powod) => {
    for (const rodzaj of ['dzialalnosc', 'spolka'] as const) {
      const otwarte = await ekrany(z([pytanie], { wiersz: { rodzaj } }));
      expect(otwarte.strona.doObejrzenia).toHaveLength(1);
      for (const tekst of ['Klient nie odpowiedział', PYTANIE, '1 230,00 zł, odbiorca: Jan Testowy, 20.11.2026', powod]) expect(otwarte.strona.doObejrzenia[0]).toContain(tekst);
      expect(otwarte.dzis.grupa).toBe('Do decyzji');
      expect(otwarte.tablica).toBe('1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.');
      expect(await przyFiltrze(z([pytanie], { wiersz: { rodzaj } }), 'do_decyzji')).toBe(true);

      const sprawdzone = await ekrany(z([pytanie], { wiersz: { rodzaj }, tabele: { biuro_miesiace: [zapisMiesiaca(T, { dokumenty_komplet_o: CZAS, sprawdzone_wyjatki: [`pytanie:${id(20)}`] })] } }));
      expect(sprawdzone.strona.doObejrzenia).toEqual([]);
      expect(sprawdzone.dzis.grupa).toBeNull();
      expect(sprawdzone.tablica).toContain('Niczego nie brakuje');
    }
  });

  it.each<[string, Row]>([
    ['przed terminem', { status: 'approved', expires_at: '2099-01-01T00:00:00Z' }],
    ['po terminie, zanim poranny przebieg zmieni stan karty', { status: 'approved' }],
    ['po terminie, gdy karta już wygasła', PO_TERMINIE],
  ])('klient odpowiedział, ale zapis przepadł, %s: biuro nie czyta, że klient nie odpowiedział', async (_opis, o) => {
    // Zgoda jak w bazie: zużyta w chwili przejęcia karty. Przelewu i auta telefon po przerwaniu nie domyka (`domykaZgode`), więc to nie jest już pytanie.
    const chwila = '2026-12-01T10:00:00Z';
    const zgoda = { id: id(30), tenant_id: T, proposal_id: id(20), user_id: id(6), consumed_at: chwila, snapshot: { input: { value: 'prywatne' }, clickedAt: chwila } };
    const { strona, dzis } = await ekrany(z([przelew({ approved_at: chwila, ...o })], { tabele: { flo_approvals: [zgoda] } }));
    // Jedna karta to jedna sprawa: pozycja dla biura i żadnego „czeka na klienta” obok.
    expect(strona.przeszkody).toEqual(['1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.']);
    expect(strona.doObejrzenia).toHaveLength(1);
    expect(strona.doObejrzenia[0]).toContain('Odpowiedź klienta się nie zapisała');
    expect(strona.doObejrzenia[0]).not.toContain('nie odpowiedział');
    expect(dzis.grupa).toBe('Do decyzji');
  });

  it('dwa przelewy na tę samą kwotę: każda pozycja ma odbiorcę i dzień, a zamiast „Otwórz bank” zostaje samo „Sprawdzone” (Z-136)', async () => {
    const nieWie = (n: number, kontrahent: string, data: string) => przelew({
      id: id(n), topic_key: `payment.unknown:op-${n}`, status: 'done', executed_at: CZAS, payload: { month: MIESIAC, data, kwotaGr: 230_000, waluta: 'PLN', kontrahent },
    });
    const zgoda = (n: number) => ({
      id: id(n + 10), tenant_id: T, proposal_id: id(n), user_id: id(6), consumed_at: CZAS, input: { value: 'nie_wiem' }, odpowiedzi: ['inne', 'nie_wiem'].map((o) => ({ id: o, label: o })),
      snapshot: { input: { value: 'nie_wiem' }, payload: { odpowiedzi: ['inne', 'nie_wiem'].map((o) => ({ id: o, label: o })) } },
    });
    const { strona } = await ekrany(z([nieWie(20, 'Jan Testowy', '2026-11-12'), nieWie(21, 'Anna Zmyślona', '2026-11-20')], { tabele: { flo_approvals: [zgoda(20), zgoda(21)] } }));
    const [jan, anna] = strona.doObejrzenia.map((t) => t.replace(/\u00a0/g, ' '));
    expect(strona.doObejrzenia).toHaveLength(2);
    expect(jan).toContain('Klient nie zna odpowiedzi');
    expect(jan).toContain('„Za co był ten przelew?” (2 300,00 zł, odbiorca: Jan Testowy, 12.11.2026)');
    expect(anna).toContain('(2 300,00 zł, odbiorca: Anna Zmyślona, 20.11.2026)');
    for (const pozycja of [jan, anna]) {
      expect(pozycja).toMatch(/Sprawdzone$/);
      expect(pozycja).not.toContain('Otwórz');
    }
  });

  it('pytanie o auto dołącza do pozycji swojego kosztu', async () => {
    const auto = karta('expense.vehicle', { expenseId: id(10) }, { topic_key: `expense.vehicle:${id(10)}`, ...NIE_TERAZ });
    const { strona, dzis } = await ekrany(z([auto], { tabele: { expenses: [koszt()] } }));
    expect(strona.doObejrzenia).toHaveLength(1);
    expect(strona.doObejrzenia[0]).toContain('Koszt do opisania, klient nie odpowiedział: Dostawca');
    expect(dzis.grupa).toBe('Do decyzji');
  });

  const nowsza = (o: Row) => przelew({ id: id(21), created_at: '2026-12-21T12:00:00Z', expires_at: '2027-01-20T12:00:00Z', ...o });
  it.each<[string, Row[]]>([
    ['odrzucona z powodem, który nie jest odpowiedzią klienta', [przelew({ status: 'dismissed', dismissed_reason: 'undone' })]],
    ['zgaszona, bo sprawa sama zniknęła', [przelew({ status: 'expired', dismissed_reason: 'stale' })]],
    ['z nowszą kartą, na którą klient odpowiedział', [nowsza({ status: 'done', executed_at: '2026-12-21T13:00:00Z' }), przelew(PO_TERMINIE)]],
    ['z nowszą kartą zgaszoną, bo sprawa zniknęła', [przelew(NIE_TERAZ), nowsza({ status: 'expired', dismissed_reason: 'stale' })]],
    ['o usuniętym koszcie', [karta('expense.vehicle', { expenseId: id(99) }, { topic_key: 'a', created_at: '2026-11-21T10:00:00Z', ...NIE_TERAZ })]],
    ['o innym miesiącu', [przelew({ payload: { month: '2026-10', data: '2026-10-20' }, ...PO_TERMINIE })]],
    ['która nie jest pytaniem do klienta, choć ma listę odpowiedzi', [karta('payment.confirm', { month: MIESIAC, odpowiedzi: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, { topic_key: 'c', ...NIE_TERAZ })]],
    ['innego rodzaju niż pytanie z wyborem', [karta('expense.rule', { month: MIESIAC }, { topic_key: 'r', ...PO_TERMINIE })]],
  ])('nie daje jej karta %s', async (_opis, karty) => {
    const { strona, dzis, tablica } = await ekrany(z(karty));
    expect(strona).toMatchObject({ doObejrzenia: [], przeszkody: [] });
    expect(dzis.grupa).toBeNull();
    expect(tablica).toBe('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');
  });

  it.each<[string, Row, Row[], string]>([
    ['„Nie teraz”', NIE_TERAZ, [], 'Klient nie odpowiedział: Dostawca'],
    ['„Nie wiem”', { status: 'done', executed_at: CZAS }, [
      { id: id(30), tenant_id: T, proposal_id: id(20), user_id: id(6), consumed_at: CZAS, snapshot: { input: { value: 'nie_wiem' }, payload: { odpowiedzi: ['pojazd_1', 'nie_wiem'].map((o) => ({ id: o, label: o })) } } },
    ], 'Klient nie zna odpowiedzi: Dostawca'],
  ])('pytanie z marca, a data kosztu poprawiona potem na listopad, %s: pozycja jest na ekranie listopada', async (_opis, o, flo_approvals, tytul) => {
    const auto = karta('expense.vehicle', { expenseId: id(10) }, { topic_key: 'a', created_at: '2026-03-05T10:00:00Z', ...o });
    const { strona } = await ekrany(z([auto], { tabele: { expenses: [koszt({ is_reviewed: true })], flo_approvals } }));
    expect(strona.doObejrzenia[0]).toContain(tytul);
  });

  it('dwie karty tej samej sprawy z tą samą chwilą: jedna pozycja, bez względu na kolejność z bazy', async () => {
    const para = [przelew(PO_TERMINIE), przelew({ id: id(21), ...PO_TERMINIE })];
    for (const karty of [para, [...para].reverse()]) expect((await ekrany(z(karty))).strona.doObejrzenia).toHaveLength(1);
  });

  it('to samo pytanie zadane jeszcze raz znów czeka na klienta, a stara karta nie dokłada pozycji', async () => {
    const { strona, dzis } = await ekrany(z([przelew(PO_TERMINIE), nowsza({})]));
    expect(strona).toMatchObject({ doObejrzenia: [], przeszkody: ['1 pytanie do klienta czeka na odpowiedź.'] });
    expect(dzis.grupa).toBe('Czeka na klienta');
  });
});

describe('„Starsze miesiące” na „Dziś” (Z-168)', () => {
  const GRUDZIEN = '2026-12';
  /** Pytanie z 5.12.2026 o przelew z 20.11.2026 r.; 30 dni mija 4 stycznia 2027 r. o 10:00 UTC. */
  const przelew = (o: Row = {}) => karta('payment.unknown', { month: MIESIAC, data: '2026-11-20', kwotaGr: 123_000, waluta: 'PLN', kontrahent: 'Jan Testowy' }, {
    topic_key: 'payment.unknown:op-1', created_at: '2026-12-05T10:00:00Z', expires_at: '2027-01-04T10:00:00Z', dismissed_reason: null, ...o,
  });
  const auto = (kosztId: string, o: Row = {}) => karta('expense.vehicle', { expenseId: kosztId }, { topic_key: `expense.vehicle:${kosztId}`, created_at: '2026-12-05T10:00:00Z', dismissed_reason: null, ...o });
  const NIE_TERAZ = { status: 'dismissed', dismissed_reason: 'not_now' };
  const NIE_WIE = { status: 'done', executed_at: CZAS };
  const zgoda = (value: string, o: Row = {}): Row => ({
    id: id(30), tenant_id: T, proposal_id: id(20), user_id: id(6), consumed_at: CZAS, snapshot: { input: { value }, clickedAt: CZAS, payload: { odpowiedzi: ['prywatne', 'nie_wiem'].map((x) => ({ id: x, label: x })) } }, ...o,
  });
  const ZDJECIE = { source: 'ocr_photo', ksef_invoice_id: null, faktura: null };
  const przerwana = (o: Row = {}) => karta('expense.review', { expenseId: id(10) }, { status: 'approved', approved_at: CZAS, topic_key: `expense.review:${id(10)}`, created_at: '2026-12-01T10:00:00Z', ...o });
  const sprawdzone = (...klucze: string[]) => zapisMiesiaca(T, { sprawdzone_wyjatki: klucze });

  const linkStarszych = () => [...host.querySelectorAll('a[href^="/biuro?"]')].map((a) => [a.textContent, a.getAttribute('href')]);
  /** Sam ekran „Dziś”: wiersz „Starsze miesiące” i cały tekst. */
  async function dzis(tabele: MemoryTables, { miesiac = GRUDZIEN, ...u }: Ustawienia & { miesiac?: string } = {}) {
    ustawBaze({ ...u, tabele });
    await pokaz((await Dzis({ searchParams: Promise.resolve({ miesiac }) })) as ReactElement);
    return { wiersz: linkStarszych(), tekst: host.textContent! };
  }
  const wiersz = (tekst: string, miesiac = MIESIAC) => [[`Starsze miesiące: ${tekst}`, `/biuro?miesiac=${miesiac}`]];
  const JEDNA = wiersz('1 sprawa u 1 klienta, z listopada 2026');
  const JEDNO = wiersz('1 pytanie u 1 klienta, z listopada 2026');

  beforeEach(() => void vi.setSystemTime(new Date('2027-01-05T12:00:00Z')));

  it('pytanie, które minęło 4 stycznia, zostaje na „Dziś” za grudzień i prowadzi do listopada, a „Sprawdzone” w listopadzie je zdejmuje', async () => {
    // Bez miesiąca w adresie „Dziś” 5 stycznia pokazuje grudzień.
    ustawBaze({ tabele: { flo_proposals: [przelew()] } });
    await pokaz((await Dzis({ searchParams: Promise.resolve({}) })) as ReactElement);
    expect(host.textContent).toContain('grudzień 2026');
    expect(linkStarszych()).toEqual(JEDNA);
    // To samo po kliknięciu: listopad ma jedną pozycję „Do obejrzenia”.
    const { strona, dzis: listopad } = await ekrany({ tabele: { invoices: [faktura()], flo_proposals: [przelew()] } });
    expect(strona.doObejrzenia).toHaveLength(1);
    expect(listopad.tekst).not.toContain('Starsze miesiące');

    expect((await dzis({ flo_proposals: [przelew()], biuro_miesiace: [sprawdzone(`pytanie:${id(20)}`)] })).wiersz).toEqual([]);
    // „Sprawdzone” w innym miesiącu albo u innej firmy tej sprawy nie zamyka.
    const obce = [zapisMiesiaca(T, { id: 'm-x', miesiac: '2026-10-01', sprawdzone_wyjatki: [`pytanie:${id(20)}`] }), zapisMiesiaca(DRUGA, { id: 'm-y', sprawdzone_wyjatki: [`pytanie:${id(20)}`] })];
    expect((await dzis({ flo_proposals: [przelew()], biuro_miesiace: obce })).wiersz).toEqual(JEDNA);
  });

  it('dzień wcześniej klient może jeszcze odpowiedzieć, więc wiersz mówi o pytaniu', async () => {
    vi.setSystemTime(new Date('2027-01-04T09:00:00Z'));
    expect((await dzis({ flo_proposals: [przelew()] })).wiersz).toEqual(JEDNO);
  });

  const nowsza = (o: Row) => przelew({ id: id(21), created_at: '2026-12-21T12:00:00Z', ...o });
  it.each<[string, MemoryTables, ReturnType<typeof wiersz>]>([
    ['otwarte pytanie', { flo_proposals: [przelew({ expires_at: '2099-01-01T00:00:00Z' })] }, JEDNO],
    ['przerwana zgoda', { expenses: [koszt(ZDJECIE)], flo_proposals: [przerwana()], flo_approvals: [zgoda('zgadza_sie')] }, JEDNO],
    ['„Nie teraz”', { flo_proposals: [przelew(NIE_TERAZ)] }, JEDNA],
    ['„Nie wiem”', { flo_proposals: [przelew(NIE_WIE)], flo_approvals: [zgoda('nie_wiem')] }, JEDNA],
    ['„Nie teraz” o auto przy koszcie', { expenses: [koszt()], flo_proposals: [auto(id(10), NIE_TERAZ)] }, JEDNA],
    ['odpowiedź „Prywatne”', { flo_proposals: [przelew(NIE_WIE)], flo_approvals: [zgoda('prywatne')] }, []],
    ['karta zgaszona, bo sprawa zniknęła', { flo_proposals: [przelew({ status: 'expired', dismissed_reason: 'stale' })] }, []],
    ['karta z nowszą kartą, na którą klient odpowiedział', { flo_proposals: [przelew(NIE_TERAZ), nowsza(NIE_WIE)], flo_approvals: [zgoda('prywatne', { proposal_id: id(21) })] }, []],
    ['karta z nowszą otwartą kartą: jedna sprawa, nie dwie', { flo_proposals: [przelew(NIE_TERAZ), nowsza({ expires_at: '2099-01-01T00:00:00Z' })] }, JEDNO],
    ['zamknięte pytanie o usunięty koszt', { flo_proposals: [auto(id(99), { created_at: '2026-11-21T10:00:00Z', ...NIE_TERAZ })] }, []],
    ['otwarte pytanie o auto przy usuniętym koszcie', { flo_proposals: [auto(id(99), { created_at: '2026-11-21T10:00:00Z', expires_at: '2099-01-01T00:00:00Z' })] }, []],
    ['otwarte pytanie o opis usuniętego kosztu', { flo_proposals: [karta('expense.review', { expenseId: id(99) }, { topic_key: 'r', created_at: '2026-11-21T10:00:00Z' })] }, []],
    ['pytanie z wybranego miesiąca', { flo_proposals: [przelew({ payload: { month: GRUDZIEN, data: '2026-12-03' } }), przelew({ id: id(21), topic_key: 'x', payload: { month: GRUDZIEN }, ...NIE_TERAZ })] }, []],
    ['pytanie z miesiąca po wybranym', { flo_proposals: [przelew({ payload: { month: '2027-01', data: '2027-01-02' }, ...NIE_TERAZ })] }, []],
  ])('%s', async (_opis, tabele, wynik) => {
    expect((await dzis(tabele)).wiersz).toEqual(wynik);
  });

  it('sprawa przy koszcie zamyka się razem z pozycją kosztu, a po zmianie kwoty wraca, tak jak w listopadzie', async () => {
    const klucz = `koszt:${id(10)}:12300:${id(20).slice(-8)}`;
    const z = (kwota: string, zapisany: string): MemoryTables => ({ expenses: [koszt({ gross_amount: kwota })], flo_proposals: [auto(id(10), NIE_TERAZ)], biuro_miesiace: [sprawdzone(zapisany)] });
    for (const [kwota, zapisany, ile] of [['123.00', klucz, 0], ['150.00', klucz, 1], ['123.00', `koszt:${id(10)}:12300`, 1], ['123.00', `koszt:${id(10)}:12300:opis`, 1]] as const) {
      expect((await dzis(z(kwota, zapisany))).wiersz).toHaveLength(ile);
      expect((await ekrany({ tabele: { invoices: [faktura()], ...z(kwota, zapisany) } })).strona.doObejrzenia).toHaveLength(ile);
    }
  });

  it.each<[string, Row, string]>([
    ['w walucie obcej', { gross_amount: '123.00', faktura: { currency: 'EUR' } }, '12300'],
    ['ze zdjęcia w walucie obcej, bez kursu', { gross_amount: '99.99', ...ZDJECIE, ocr_extracted_data: { currency: 'USD' } }, '9999'],
    ['bez kwoty', { gross_amount: null }, 'brak'],
    ['z ostatniego dnia miesiąca', { issue_date: '2026-11-30' }, '12300'],
  ])('koszt %s: ten sam klucz „Sprawdzone” zamyka sprawę w listopadzie i na „Dziś”', async (_opis, o, kwota) => {
    const z = (...klucze: string[]): MemoryTables => ({ expenses: [koszt({ is_reviewed: true, ...o })], flo_proposals: [auto(id(10), NIE_TERAZ)], biuro_miesiace: [sprawdzone(...klucze)] });
    for (const [tabele, ile] of [[z(), 1], [z(`koszt:${id(10)}:${kwota}:${id(20).slice(-8)}`), 0]] as const) {
      expect((await dzis(tabele)).wiersz).toHaveLength(ile);
      expect((await ekrany({ tabele: { invoices: [faktura()], ...tabele } })).strona.doObejrzenia).toHaveLength(ile);
    }
  });

  it.each([
    ['koszt z KSeF jest w tym samym miesiącu: pozycja jest przy nim', '2026-11-10', `koszt:${id(10)}:20000:${id(20).slice(-8)}`],
    ['koszt z KSeF jest w innym miesiącu: pozycja jest osobna', '2026-10-31', `pytanie:${id(20)}`],
  ])('pytanie o kopię połączoną z KSeF, %s', async (_opis, issue_date, klucz) => {
    const tabele = (...klucze: string[]): MemoryTables => ({
      // Koszt z KSeF jest opisany, więc sam nie jest sprawą (Z-174).
      expenses: [koszt({ gross_amount: '200.00', issue_date, is_reviewed: true }), koszt({ id: id(11), ...ZDJECIE })],
      expense_ksef_copies: [{ id: id(40), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(10), status: 'linked' }],
      flo_proposals: [auto(id(11), NIE_TERAZ)],
      biuro_miesiace: [sprawdzone(...klucze)],
    });
    expect((await dzis(tabele())).wiersz).toEqual(JEDNA);
    expect((await dzis(tabele(klucz))).wiersz).toEqual([]);
    const zKluczem = await ekrany({ tabele: { invoices: [faktura()], ...tabele(klucz) } });
    expect(zKluczem.strona.doObejrzenia.join()).not.toContain('klient nie odpowiedział');
  });

  describe('przelew, do którego klient ma dokument, a kosztu nie ma (Z-165)', () => {
    /** Karta na 1 850,00 zł z każdego podanego dnia, z odpowiedzią `value`. */
    const przelewy = (value: string, ...dni: string[]): MemoryTables => ({
      flo_proposals: dni.map((data, i) => przelew({ id: id(20 + i), topic_key: `p-${i}`, payload: { month: data.slice(0, 7), data, kwotaGr: 185_000, waluta: 'PLN', kontrahent: 'Jan Testowy' }, ...NIE_WIE })),
      flo_approvals: dni.map((_, i) => zgoda(value, { id: id(30 + i), proposal_id: id(20 + i), snapshot: { input: { value }, payload: { odpowiedzi: ['podwykonawca', 'inne'].map((x) => ({ id: x, label: x })) } } })),
    });
    const rachunek = (o: Row = {}) => koszt({ gross_amount: 1850, is_reviewed: true, ...o });

    it.each(['podwykonawca', 'inne'])('odpowiedź „%s”: sprawa liczy się, dopóki nie ma kosztu albo „Sprawdzone”, tak jak w listopadzie', async (value) => {
      const z = (o: MemoryTables = {}): MemoryTables => ({ ...przelewy(value, '2026-11-14'), ...o });
      for (const [tabele, ile] of [
        [z(), 1],
        [z({ expenses: [rachunek({ issue_date: '2026-12-03' })] }), 0],
        [z({ biuro_miesiace: [sprawdzone(`pytanie:${id(20)}:dokument`)] }), 0],
        [z({ biuro_miesiace: [sprawdzone(`pytanie:${id(20)}`)] }), 1],
      ] as const) {
        expect((await dzis(tabele)).wiersz).toEqual(ile === 1 ? JEDNA : []);
        expect((await ekrany({ tabele: { invoices: [faktura()], ...tabele } })).strona.doObejrzenia).toHaveLength(ile);
      }
    });

    it('jeden koszt zamyka starszy z dwóch przelewów, więc zostaje sprawa z tego miesiąca, w którym stoi pozycja', async () => {
      const tabele: MemoryTables = { ...przelewy('podwykonawca', '2026-11-14', '2026-10-20'), expenses: [rachunek({ issue_date: '2026-11-05' })] };
      expect((await dzis(tabele)).wiersz).toEqual(JEDNA);
      expect((await ekrany({ tabele })).strona.doObejrzenia).toHaveLength(1);
      expect((await ekrany({ tabele }, '2026-10')).strona.doObejrzenia).toEqual([]);
    });

    it('faktura z KSeF spoza okresu przelewu nie odbiera mu połączonej z nią kopii, choć inny przelew ma ją w swoim okresie', async () => {
      const inny = przelewy('podwykonawca', '2026-07-10', '2026-11-14');
      Object.assign(inny.flo_proposals![1]!.payload as Row, { kwotaGr: 50_000 });
      const tabele: MemoryTables = {
        ...inny,
        expenses: [rachunek({ issue_date: '2026-10-20' }), rachunek({ id: id(11), issue_date: '2026-07-05', ...ZDJECIE })],
        expense_ksef_copies: [{ id: id(40), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(10), status: 'linked' }],
      };
      expect((await ekrany({ tabele }, '2026-07')).strona.doObejrzenia).toEqual([]);
      expect((await dzis(tabele)).wiersz).toEqual(JEDNA);
    });

    it('nieudany odczyt kosztów: liczba z drugiej firmy ma „co najmniej”', async () => {
      const druga = przelew({ id: id(29), topic_key: 'd', tenant_id: DRUGA });
      const tabele = przelewy('podwykonawca', '2026-11-14');
      expect((await dzis({ ...tabele, flo_proposals: [...tabele.flo_proposals!, druga] }, { pada: ['expenses'] })).wiersz).toEqual(wiersz('co najmniej 1 sprawa u 1 klienta, z listopada 2026'));
    });
  });

  it('dwie firmy i dwa miesiące: suma spraw, liczba firm i najstarszy miesiąc, a po kliknięciu zostaje to, co w nim stoi', async () => {
    const tabele: MemoryTables = {
      flo_proposals: [
        przelew(),
        przelew({ id: id(21), topic_key: 'b', payload: { month: '2026-10', data: '2026-10-20' }, ...NIE_TERAZ }),
        przelew({ id: id(22), topic_key: 'c', tenant_id: DRUGA, expires_at: '2099-01-01T00:00:00Z' }),
      ],
    };
    expect((await dzis(tabele)).wiersz).toEqual(wiersz('3 sprawy u 2 klientów, najstarsza z października 2026', '2026-10'));
    expect((await dzis(tabele, { miesiac: MIESIAC })).wiersz).toEqual(wiersz('1 sprawa u 1 klienta, z października 2026', '2026-10'));
    const pazdziernik = await ekrany({ tabele }, '2026-10');
    expect(pazdziernik.strona.doObejrzenia).toHaveLength(1);
    expect(pazdziernik.dzis.tekst).not.toContain('Starsze miesiące');
  });

  describe('nieudany odczyt', () => {
    const DWIE: MemoryTables = { flo_proposals: [przelew(), przelew({ id: id(22), topic_key: 'c', tenant_id: DRUGA })] };

    it.each(['flo_proposals', 'expense_ksef_copies'])('%s jednej firmy: liczba pozostałych ze słowem „co najmniej”', async (tabela) => {
      expect((await dzis(DWIE, { pada: [tabela] })).wiersz).toEqual(wiersz('co najmniej 1 sprawa u 1 klienta, z listopada 2026'));
    });

    it('awaria części, która z pytaniami nie ma związku, liczby nie zmienia', async () => {
      // Kwoty tej firmy stan czyta zawsze, a do liczby spraw idą z odczytu całej listy.
      expect((await dzis(DWIE, { pada: ['biuro_kwoty_wpisane'] })).wiersz).toEqual(wiersz('2 sprawy u 2 klientów, najstarsza z listopada 2026'));
      expect(zapytaniaFirmy).toContain('biuro_kwoty_wpisane');
    });

    it('gdy nie wiadomo o żadnej sprawie, a jednej firmy nie sprawdzono, strona mówi to wprost i nie ma linku', async () => {
      const { wiersz: link, tekst } = await dzis({}, { pada: ['flo_proposals'] });
      expect(link).toEqual([]);
      expect(tekst).toContain('Nie udało się sprawdzić starszych miesięcy u 1 klienta.');
    });

    it('nie wiadomo, co jest „Sprawdzone”: pytania liczą się dalej, a pozycje nie udają otwartych ani zamkniętych', async () => {
      const zPytaniem: MemoryTables = { flo_proposals: [przelew(), przelew({ id: id(22), topic_key: 'c', tenant_id: DRUGA, expires_at: '2099-01-01T00:00:00Z' })] };
      expect((await dzis(zPytaniem, { padaWspolny: 'biuro_miesiace' })).wiersz).toEqual(wiersz('co najmniej 1 pytanie u 1 klienta, z listopada 2026'));
      // Od Z-174 ten sam odczyt mówi też, które miesiące są zatwierdzone, więc niepełne są obie działalności.
      expect((await dzis({ flo_proposals: [przelew()] }, { padaWspolny: 'biuro_miesiace' })).tekst).toContain('Nie udało się sprawdzić starszych miesięcy u 2 klientów.');
    });
  });

  it('pusta lista wie, że są starsze sprawy', async () => {
    const wyslaneObie = { ...razem(zatwierdzone(T, WYSLANE), { invoices: [faktura()] }), flo_proposals: [przelew({ payload: { month: '2026-10', data: '2026-10-20' }, ...NIE_TERAZ })] };
    const { wiersz: link, tekst } = await dzis(wyslaneObie, { miesiac: MIESIAC });
    expect(link).toHaveLength(1);
    expect(tekst).toContain('Za listopad 2026 nie ma nic do zrobienia');
    expect(tekst).not.toContain('Nie ma nic do zrobienia');
  });

  it('długa historia odpowiedzi: 81 zamkniętych kart z 9 miesięcy to jeden odczyt zgód i jeden kosztów, a nie po jednym na miesiąc', async () => {
    const dni = Array.from({ length: 81 }, (_, i) => `2026-0${1 + (i % 9)}-15`);
    const historia: MemoryTables = {
      flo_proposals: dni.map((data, i) => przelew({ id: id(200 + i), topic_key: `h-${i}`, payload: { month: data.slice(0, 7), data, kwotaGr: 10_000 + i, waluta: 'PLN' }, ...NIE_WIE })),
      flo_approvals: dni.map((_, i) => zgoda('inne', { id: id(400 + i), proposal_id: id(200 + i), snapshot: { input: { value: 'inne' }, payload: { odpowiedzi: ['podwykonawca', 'inne'].map((x) => ({ id: x, label: x })) } } })),
    };
    const ile = (tabela: string) => zapytaniaFirmy.filter((t) => t === tabela).length;
    await dzis({});
    const [zgody, koszty] = [ile('flo_approvals'), ile('expenses')];
    expect((await dzis(historia)).wiersz).toEqual(wiersz('81 spraw u 1 klienta, najstarsza ze stycznia 2026', '2026-01'));
    // Odczyt stronami: strona z wierszami i pusta, która kończy listę. W jednym zapytaniu mieści się 88 kart (`inListChunks`), każde następne 88 to znów dwa zapytania. Kosztów na te kwoty nie ma, więc jest tylko pusta.
    expect([ile('flo_approvals') - zgody, ile('expenses') - koszty]).toEqual([2, 1]);
  });

  it('„Sprawdzone” starszych miesięcy czyta jeden odczyt dla wszystkich firm, a drugi jest tylko przy sprawie sprzed sześciu miesięcy', async () => {
    const zapisy = () => wspolneZapytania.filter((t) => t === 'biuro_miesiace').length;
    await dzis({ flo_proposals: [przelew(), przelew({ id: id(22), topic_key: 'c', tenant_id: DRUGA })] });
    // Odczyt stronami: strona z wierszami i pusta, która kończy listę. Liczba firm tego nie zmienia.
    expect(zapisy()).toBe(2);
    const dawna = przelew({ payload: { month: '2026-02', data: '2026-02-20' }, ...NIE_TERAZ });
    expect((await dzis({ flo_proposals: [dawna] })).wiersz).toEqual(wiersz('1 sprawa u 1 klienta, z lutego 2026', '2026-02'));
    expect(zapisy()).toBe(3);
    const luty = zapisMiesiaca(T, { id: 'm-luty', miesiac: '2026-02-01', sprawdzone_wyjatki: [`pytanie:${id(20)}`] });
    expect((await dzis({ flo_proposals: [dawna], biuro_miesiace: [luty] })).wiersz).toEqual([]);
  });
});

describe('czytelne zdjęcie kosztu nie jest pytaniem (Z-162)', () => {
  /** Koszt ze zdjęcia z oceną odczytu; `uwagi: null` to koszt zapisany przed Z-162. */
  const zdjecie = (uwagi: unknown, o: Row = {}): Row =>
    koszt({
      source: 'ocr_photo', ksef_invoice_id: null, faktura: null, gross_amount: '80.00', kpir_column: 'col_13', category_label: 'Paliwo', categorization_method: 'ml_heuristic',
      categorization_confidence: '0.60', ocr_extracted_data: uwagi === null ? { currency: 'PLN' } : { currency: 'PLN', uwagi_odczytu: uwagi }, ...o,
    });
  const kartaKosztu = (issues: unknown, o: Row = {}) => karta('expense.review', { expenseId: id(10), issues }, { topic_key: `expense.review:${id(10)}`, ...o });
  const u = (expense: Row, ...flo_proposals: Row[]): Ustawienia => ({ tabele: { invoices: [faktura()], expenses: [expense], flo_proposals } });
  const PO_TERMINIE = { expires_at: '2026-12-10T12:00:00Z' };
  const wierszKosztow = () => host.querySelector('[data-wiersz="koszty"]')?.textContent ?? '';
  const DO_OPISANIA = [expect.stringContaining('Koszt do opisania: Dostawca')];

  it.each<[string, Row[]]>([
    ['z otwartą kartą', [kartaKosztu([])]],
    ['po 30 dniach', [kartaKosztu([], PO_TERMINIE)]],
    ['z kartą zamkniętą po terminie', [kartaKosztu([], { ...PO_TERMINIE, status: 'expired' })]],
    ['przy wyłączonym rodzaju pytań, czyli bez karty', []],
  ])('paragon na 80,00 zł bez uwag, %s: nikt na nic nie czeka, a wiersz „Koszty” go liczy', async (_opis, karty) => {
    const { strona, dzis, tablica } = await ekrany(u(zdjecie([]), ...karty));
    expect(strona).toMatchObject({ przeszkody: [], doObejrzenia: [] });
    expect(dzis.grupa).toBeNull();
    expect(tablica).not.toContain('pytanie');
    expect(wierszKosztow()).toContain('1 koszt na 80,00 zł brutto, 1 czytelne zdjęcie bez uwag.');
  });

  it('koszt z uwagą czeka na klienta, a bez jego odpowiedzi zostaje biuru', async () => {
    const zUwaga = zdjecie(['low_confidence']);
    const pytanie = await ekrany(u(zUwaga, kartaKosztu(['low_confidence'])));
    expect(pytanie.strona).toMatchObject({ przeszkody: ['1 pytanie do klienta czeka na odpowiedź.'], doObejrzenia: [] });
    expect(pytanie.dzis.grupa).toBe('Czeka na klienta');
    for (const karty of [[kartaKosztu(['low_confidence'], PO_TERMINIE)], [kartaKosztu(['low_confidence'], { status: 'dismissed', dismissed_reason: 'not_now' })], []]) {
      const { strona, dzis } = await ekrany(u(zUwaga, ...karty));
      expect(strona.doObejrzenia).toEqual(DO_OPISANIA);
      expect(dzis.grupa).toBe('Do decyzji');
    }
  });

  it.each<[string, Row]>([
    ['bez kategorii', zdjecie([], { category_label: null })],
    ['z pustą kategorią', zdjecie([], { category_label: ' ' })],
    ['z cofniętą kategorią', zdjecie([], { kpir_column: null })],
    ['z kategorią domyślną, bo program niczego nie rozpoznał', zdjecie([], { category_label: 'Pozostałe wydatki', categorization_method: 'manual', categorization_confidence: '0.30' })],
    ['z kategorią domyślną bez zapisanej pewności', zdjecie([], { category_label: 'Pozostałe wydatki', categorization_method: 'manual', categorization_confidence: null })],
    ['z kategorią, którą program sam wyłącza z KPiR', zdjecie([], { category_label: 'Reprezentacja' })],
    ['z niepewną kategorią od modelu', zdjecie([], { categorization_method: 'ai_claude', categorization_confidence: '0.40' })],
    ['z kategorią zmienioną po odczycie na spożywczą', zdjecie([], { category_label: 'Artykuły spożywcze' })],
    ['zapisany przed zmianą, bez oceny', zdjecie(null)],
    ['z zepsutą oceną', zdjecie('')],
    ['z uwagą, której ta wersja nie zna', zdjecie(['cos_nowego'])],
    ['z nieczytelną kwotą', zdjecie([], { gross_amount: null })],
    ['z kwotą, która nie jest już w złotych', zdjecie([], { ocr_extracted_data: { currency: 'EUR', uwagi_odczytu: [] } })],
  ])('koszt %s nie jest pytaniem, ale jest „Kosztem do opisania”', async (_opis, expense) => {
    const { strona, dzis } = await ekrany(u(expense, kartaKosztu([])));
    expect(strona.doObejrzenia).toEqual(DO_OPISANIA);
    expect(dzis.grupa).toBe('Do decyzji');
  });

  it('kategoria „Pozostałe wydatki” wybrana przez człowieka albo model to kategoria', async () => {
    const wybrana = zdjecie([], { category_label: 'Pozostałe wydatki', categorization_method: 'ai_claude', categorization_confidence: '0.70' });
    expect((await ekrany(u(wybrana, kartaKosztu([])))).strona.doObejrzenia).toEqual([]);
  });

  it('pytanie o auto przy czytelnym zdjęciu dalej czeka na klienta', async () => {
    const auto = karta('expense.vehicle', { expenseId: id(10) }, { id: id(21), topic_key: `expense.vehicle:${id(10)}` });
    const { strona } = await ekrany(u(zdjecie([]), kartaKosztu([]), auto));
    expect(strona.przeszkody).toEqual(['1 pytanie do klienta czeka na odpowiedź.']);
    expect(wierszKosztow()).toContain('1 czeka na odpowiedź klienta');
  });

  describe('„Starsze miesiące” na „Dziś” za grudzień, koszt z listopada', () => {
    const starsze = async (ustawienia: Ustawienia) => {
      ustawBaze(ustawienia);
      await pokaz((await Dzis({ searchParams: Promise.resolve({ miesiac: '2026-12' }) })) as ReactElement);
      return host.querySelector('a[href="/biuro?miesiac=2026-11"]')?.textContent ?? null;
    };
    const SPRAWA = 'Starsze miesiące: 1 sprawa u 1 klienta, z listopada 2026';
    const DOMYSLNA = { category_label: 'Pozostałe wydatki', categorization_method: 'manual', categorization_confidence: '0.30' };

    it.each<[string, Row, unknown, string | null]>([
      ['czytelne zdjęcie z kategorią: nic', zdjecie([]), [], null],
      ['koszt z uwagą: pytanie do klienta', zdjecie(['arithmetic']), ['arithmetic'], 'Starsze miesiące: 1 pytanie u 1 klienta, z listopada 2026'],
      ['kategoria domyślna, bo limit AI się skończył', zdjecie([], DOMYSLNA), [], SPRAWA],
      ['bez kategorii', zdjecie([], { category_label: null }), [], SPRAWA],
      ['reprezentacja', zdjecie([], { category_label: 'Reprezentacja' }), [], SPRAWA],
      ['cofnięta kategoria', zdjecie([], { kpir_column: null }), [], SPRAWA],
      ['kategoria zmieniona po odczycie na odzież', zdjecie([], { category_label: 'Odzież robocza' }), [], SPRAWA],
      ['karta sprzed zmiany, koszt bez oceny', zdjecie(null), [], SPRAWA],
      ['kwota już nie w złotych', zdjecie([], { ocr_extracted_data: { currency: 'EUR', uwagi_odczytu: [] } }), [], SPRAWA],
      ['nieczytelna kwota', zdjecie([], { gross_amount: null }), [], SPRAWA],
      ['koszt już opisany', zdjecie([], { ...DOMYSLNA, is_reviewed: true }), [], null],
    ])('%s', async (_opis, expense, issues, oczekiwany) => {
      expect(await starsze(u(expense, kartaKosztu(issues)))).toBe(oczekiwany);
    });

    it('listopad ma tę samą pozycję, a „Sprawdzone” w listopadzie zdejmuje ją z „Dziś”; po zmianie kwoty wraca', async () => {
      const expense = zdjecie([], DOMYSLNA);
      const { strona } = await ekrany(u(expense, kartaKosztu([])));
      expect(strona.doObejrzenia).toEqual(DO_OPISANIA);
      const sprawdzony = u(expense, kartaKosztu([]));
      sprawdzony.tabele!.biuro_miesiace = [zapisMiesiaca(T, { sprawdzone_wyjatki: [`koszt:${id(10)}:8000`] })];
      expect(await starsze(sprawdzony)).toBeNull();
      expense.gross_amount = '90.00';
      expect(await starsze(sprawdzony)).toBe(SPRAWA);
    });

    it('ten sam koszt liczy się raz: z pytaniem o auto jako pytanie, a z odpowiedzią „nie wiem” jako jedna sprawa', async () => {
      const auto = (o: Row = {}) => karta('expense.vehicle', { expenseId: id(10) }, { id: id(21), topic_key: `expense.vehicle:${id(10)}`, ...o });
      expect(await starsze(u(zdjecie([], DOMYSLNA), kartaKosztu([]), auto()))).toBe('Starsze miesiące: 1 pytanie u 1 klienta, z listopada 2026');
      expect(await starsze(u(zdjecie([], DOMYSLNA), kartaKosztu([]), auto({ status: 'dismissed', dismissed_reason: 'not_now' })))).toBe(SPRAWA);
    });

    it('zdjęcie z 10 grudnia 2026 r. z rokiem 2023: pytanie jest w „Starszych miesiącach”, a po poprawieniu daty koszt stoi w grudniu bez pytania (Z-175, punkt 1)', async () => {
      const naDzis = async (ustawienia: Ustawienia) => {
        await starsze(ustawienia);
        return [...host.querySelectorAll('a[href^="/biuro?miesiac="]')].map((a) => a.textContent).filter((t) => t!.startsWith('Starsze'));
      };
      expect(await naDzis(u(zdjecie(['unusual_date'], { issue_date: '2023-12-03' }), kartaKosztu(['unusual_date'])))).toEqual(['Starsze miesiące: 1 pytanie u 1 klienta, z grudnia 2023']);
      // Zapis poprawki w formularzu oznacza koszt jako opisany i gasi kartę (`reviewExpense`).
      const poprawiony = u(zdjecie(['unusual_date'], { issue_date: '2026-12-03', is_reviewed: true }), kartaKosztu(['unusual_date'], { status: 'expired', dismissed_reason: 'stale' }));
      expect(await naDzis(poprawiony)).toEqual([]);
      await ekrany(poprawiony, '2026-12');
      expect(wierszKosztow()).toContain('1 koszt na 80,00 zł brutto, wszystkie opisane.');
    });

    it('koszt usunięty nie jest sprawą, a nieopisany jest nią także po terminie karty i wtedy, gdy karty nie ma (Z-174)', async () => {
      expect(await starsze({ tabele: { flo_proposals: [kartaKosztu([])] } })).toBeNull();
      expect(await starsze(u(zdjecie([], DOMYSLNA), kartaKosztu([], PO_TERMINIE)))).toBe(SPRAWA);
      expect(await starsze(u(zdjecie([], DOMYSLNA)))).toBe(SPRAWA);
    });

    it('koszt sprzed sześciu miesięcy, którego „Dziś” nie czyta, liczy się tak długo, jak otwarta jest karta, i tylko w miesiącu biura', async () => {
      const luty = (karta: Row, biuroOd?: string) => ({ ...u(zdjecie([], { ...DOMYSLNA, issue_date: '2026-02-10' }), karta), ...(biuroOd ? { biuroOd } : {}) });
      const wiersz = () => host.querySelector('a[href="/biuro?miesiac=2026-02"]')?.textContent ?? null;
      await starsze(luty(kartaKosztu([])));
      expect(wiersz()).toBe('Starsze miesiące: 1 sprawa u 1 klienta, z lutego 2026');
      await starsze(luty(kartaKosztu([], PO_TERMINIE)));
      expect(wiersz()).toBeNull();
      await starsze(luty(kartaKosztu([]), '2026-10-15T10:00:00Z'));
      expect(wiersz()).toBeNull();
    });
  });
});

describe('koszt do opisania i dokument po zatwierdzeniu w „Starszych miesiącach” (Z-174)', () => {
  const PAZDZIERNIK = '2026-10';
  const ZATWIERDZONO = '2026-11-05T10:00:00Z';
  const PRZED_ZATWIERDZENIEM = '2026-10-20T10:00:00Z';
  const DZIS_RANO = '2026-12-10T09:00:00Z';
  /** Powiązanie z 15 października: pierwszy miesiąc biura to wrzesień (`domyslnyMiesiacBiura`). */
  const OD_WRZESNIA = '2026-10-15T10:00:00Z';

  /** Czytelne zdjęcie z kategorią, dodane dziś. */
  const paragon = (o: Row = {}): Row =>
    koszt({
      source: 'ocr_photo', ksef_invoice_id: null, faktura: null, issue_date: '2026-10-28', gross_amount: '80.00', kpir_column: 'col_13', category_label: 'Paliwo',
      categorization_method: 'ml_heuristic', categorization_confidence: '0.60', ocr_extracted_data: { currency: 'PLN', uwagi_odczytu: [] }, created_at: DZIS_RANO, ...o,
    });
  const bezKategorii = (o: Row = {}) => paragon({ category_label: null, ...o });
  const zapisZ = (miesiac: string, o: Row = {}) => zapisMiesiaca(T, { id: `m-${miesiac}`, miesiac: `${miesiac}-01`, ...o });

  /** Moduł podaje termin składek tego miesiąca, o który pyta strona. Bez tego październik miałby „inne kwoty” przez sam termin. */
  const termin = (miesiac: string) => terminKwotyBiura(miesiac)!;
  beforeEach(() => void m.tenMiesiac.mockImplementation(async (_client: unknown, _firma: string, miesiac: string) =>
    wyliczenie(SKLADKI.map((s) => ({ ...s, termin: { ...s.termin, faktyczny: termin(miesiac) } })))));

  type Lista = { koszty?: Row[]; sprzedaz?: Row[] };
  /** Miesiąc zatwierdzony 5 listopada: społeczne z programu, zdrowotna z programu biura (`zdrowotna`: skąd jest teraz). */
  const zatwierdzony = (miesiac = PAZDZIERNIK, { koszty = [], sprzedaz = [] }: Lista = {}, zdrowotna: 'biuro' | 'program' = 'biuro', o: Row = {}): MemoryTables => ({
    biuro_miesiace: [zapisZ(miesiac, { zatwierdzono_o: ZATWIERDZONO, zatwierdzone_dokumenty: { zatwierdzono_o: ZATWIERDZONO, koszty, sprzedaz }, ...o })],
    biuro_kwoty: SKLADKI.map((s) => ({
      id: `k-${miesiac}-${s.rodzaj}`, biuro_id: BIURO, tenant_id: T, miesiac: `${miesiac}-01`, wersja: 1, rodzaj: s.rodzaj, kwota_gr: s.kwotaGr, termin: termin(miesiac), zatwierdzil: null,
      zatwierdzono_o: ZATWIERDZONO, wyslano_o: ZATWIERDZONO, zaplacono_o: null, zaplacil: null, zrodlo: s.rodzaj === 'zdrowotna' ? zdrowotna : 'program',
    })),
    biuro_kwoty_wpisane: zdrowotna === 'program' ? [] : [
      { id: `w-${miesiac}`, biuro_id: BIURO, tenant_id: T, miesiac: `${miesiac}-01`, rodzaj: 'zdrowotna', kwota_gr: 49_835, wpisal: null, wpisano_o: ZATWIERDZONO, wycofal: null, wycofano_o: null },
    ],
  });
  const naLiscie = (n: number, kwota_gr: number) => ({ id: id(n), kwota_gr, waluta: 'PLN' });
  const sprzedazPazdziernika = (o: Row = {}) => faktura({ id: id(70), issue_date: '2026-10-30', internal_number: 'FV/70', created_at: PRZED_ZATWIERDZENIEM, ...o });

  /** Wiersz „Starsze miesiące”, gdy biuro ogląda listopad. */
  async function starsze(u: Ustawienia, miesiac = MIESIAC) {
    ustawBaze(u);
    await pokaz((await Dzis({ searchParams: Promise.resolve({ miesiac }) })) as ReactElement);
    return [...host.querySelectorAll('a[href^="/biuro?"]')].map((a) => [a.textContent, a.getAttribute('href')]);
  }
  const wiersz = (tekst: string, miesiac = PAZDZIERNIK) => [[`Starsze miesiące: ${tekst}`, `/biuro?miesiac=${miesiac}`]];
  const JEDNA = wiersz('1 sprawa u 1 klienta, z października 2026');
  const JEDNO = wiersz('1 pytanie u 1 klienta, z października 2026');

  it('zdjęcie z 28 października bez kategorii, dodane 10 grudnia: jedna sprawa z października, a opis kosztu albo „Sprawdzone” ją zdejmuje', async () => {
    const u = (o: Row = {}, ...biuro_miesiace: Row[]): Ustawienia => ({ biuroOd: OD_WRZESNIA, tabele: { expenses: [bezKategorii(o)], biuro_miesiace } });
    expect(await starsze(u())).toEqual(JEDNA);
    const pazdziernik = await ekrany(u(), PAZDZIERNIK);
    // Obok stoi „Przychód od stycznia”, bo biuro prowadzi firmę od września: „Dziś” go nie liczy, tak jak przed zmianą.
    expect(pazdziernik.strona.doObejrzenia.filter((p) => p.startsWith('Koszt do opisania: Dostawca'))).toHaveLength(1);
    expect(pazdziernik.dzis.tekst).not.toContain('Starsze miesiące');

    expect(await starsze(u({ is_reviewed: true }))).toEqual([]);
    const sprawdzone = zapisZ(PAZDZIERNIK, { sprawdzone_wyjatki: [`koszt:${id(10)}:8000`] });
    expect(await starsze(u({}, sprawdzone))).toEqual([]);
    expect((await ekrany(u({}, sprawdzone), PAZDZIERNIK)).strona.doObejrzenia.join()).not.toContain('Koszt do opisania');
    // Po zmianie kwoty koszt wraca w obu miejscach.
    expect(await starsze(u({ gross_amount: '90.00' }, sprawdzone))).toEqual(JEDNA);
  });

  it('dwa czytelne paragony w zatwierdzonym październiku to jedna sprawa; znika po ponownym zatwierdzeniu, a następny dokument ją przywraca', async () => {
    const dwa = [paragon(), paragon({ id: id(11), issue_date: '2026-10-29', gross_amount: '120.00' })];
    const u: Ustawienia = { tabele: razem(zatwierdzony(), { expenses: dwa }) };
    expect(await starsze(u)).toEqual(JEDNA);
    const pazdziernik = await ekrany(u, PAZDZIERNIK);
    expect(pazdziernik.dzis.grupa).toBe('Do ponownego zatwierdzenia');
    expect(pazdziernik.strona.zatwierdzenie).toContain('Po zatwierdzeniu doszły 2 koszty (80,00 zł, 120,00 zł).');

    const ponownie = zatwierdzony(PAZDZIERNIK, { koszty: [naLiscie(10, 8_000), naLiscie(11, 12_000)] });
    expect(await starsze({ tabele: razem(ponownie, { expenses: dwa }) })).toEqual([]);
    expect(await starsze({ tabele: razem(ponownie, { expenses: [...dwa, paragon({ id: id(12) })] }) })).toEqual(JEDNA);
  });

  const STARY = paragon({ created_at: PRZED_ZATWIERDZENIEM });
  it.each<[string, MemoryTables]>([
    ['faktura sprzedaży przyjęta po zatwierdzeniu', razem(zatwierdzony(), { invoices: [sprzedazPazdziernika()] })],
    ['faktura sprzedaży ze zmienioną kwotą', razem(zatwierdzony(PAZDZIERNIK, { sprzedaz: [{ id: id(70), kwota_gr: 90_000 }] }), { invoices: [sprzedazPazdziernika()] })],
    ['usunięty koszt', zatwierdzony(PAZDZIERNIK, { koszty: [naLiscie(10, 8_000)] })],
    ['koszt ze zmienioną kwotą', razem(zatwierdzony(PAZDZIERNIK, { koszty: [naLiscie(10, 7_000)] }), { expenses: [STARY] })],
    ['koszt przestawiony na listopad', razem(zatwierdzony(PAZDZIERNIK, { koszty: [naLiscie(10, 8_000)] }), { expenses: [{ ...STARY, issue_date: '2026-11-02' }] })],
    ['nowy koszt w miesiącu zatwierdzonym, zanim program zapisywał listę', razem(zatwierdzony(PAZDZIERNIK, {}, 'biuro', { zatwierdzone_dokumenty: null }), { expenses: [paragon()] })],
    ['nieczytelna lista dokumentów z zatwierdzenia', zatwierdzony(PAZDZIERNIK, {}, 'biuro', { zatwierdzone_dokumenty: { co: 'to' } })],
  ])('liczy się: %s, tak jak na stronie października', async (_opis, tabele) => {
    expect(await starsze({ tabele })).toEqual(JEDNA);
    const { dzis, strona } = await ekrany({ tabele }, PAZDZIERNIK);
    expect(dzis.grupa).toBe('Do ponownego zatwierdzenia');
    // Powodem są dokumenty, a nie kwoty, które się nie zmieniły.
    expect(strona.zatwierdzenie).toMatch(/Po zatwierdzeniu (dosz|zmieni|uby)|Nie wiemy, jakie dokumenty były/);
    expect(strona.zatwierdzenie).not.toContain('kwoty są teraz inne niż zatwierdzone');
  });

  it.each<[string, Ustawienia]>([
    ['czytelny koszt z kategorią w miesiącu, którego biuro nie zatwierdziło', { tabele: { expenses: [paragon()] } }],
    ['nieopisany koszt z miesiąca sprzed biura', { biuroOd: '2026-12-01T10:00:00Z', tabele: { expenses: [bezKategorii()] } }],
    ['nieopisany koszt sprzed biura, gdy w tamtym miesiącu biuro tylko coś sprawdziło', { biuroOd: '2026-12-01T10:00:00Z', tabele: { expenses: [bezKategorii()], biuro_miesiace: [zapisZ(PAZDZIERNIK, { sprawdzone_wyjatki: ['pytanie:x'] })] } }],
    ['zdjęcie połączone z kosztem z KSeF', { tabele: {
      expenses: [bezKategorii(), koszt({ id: id(11), issue_date: '2026-10-28', gross_amount: '80.00', is_reviewed: true })],
      expense_ksef_copies: [{ id: id(40), tenant_id: T, copy_expense_id: id(10), ksef_expense_id: id(11), status: 'linked' }],
    } }],
    ['koszt z wybranego miesiąca', { tabele: { expenses: [bezKategorii({ issue_date: '2026-11-20' })] } }],
    ['koszt z miesiąca po wybranym', { tabele: { expenses: [bezKategorii({ issue_date: '2026-12-02' })] } }],
    ['dokumenty na 0 zł w zatwierdzonym miesiącu', { tabele: razem(zatwierdzony(), { expenses: [paragon({ gross_amount: '0.00' })], invoices: [sprzedazPazdziernika({ net_total: '0.00' })] }) }],
    ['nowy koszt w miesiącu ze zdrowotną z programu', { tabele: razem(zatwierdzony(PAZDZIERNIK, {}, 'program'), { expenses: [paragon()] }) }],
    ['nowy koszt, gdy biuro wycofało swoją zdrowotną', { tabele: razem({ ...zatwierdzony(), biuro_kwoty_wpisane: [{ ...zatwierdzony().biuro_kwoty_wpisane![0]!, wycofano_o: DZIS_RANO }] }, { expenses: [paragon()] }) }],
    ['zatwierdzony miesiąc bez zmian', { tabele: razem(zatwierdzony(PAZDZIERNIK, { koszty: [naLiscie(10, 8_000)], sprzedaz: [{ id: id(70), kwota_gr: 100_000 }] }), { expenses: [STARY], invoices: [sprzedazPazdziernika()] }) }],
  ])('nie liczy się: %s, a strona października nie prosi o ponowne zatwierdzenie', async (_opis, u) => {
    expect(await starsze(u)).toEqual([]);
    expect(host.textContent).not.toContain('Nie udało się sprawdzić starszych miesięcy');
    const { dzis, strona } = await ekrany(u, PAZDZIERNIK);
    expect(dzis.grupa).not.toBe('Do ponownego zatwierdzenia');
    expect(strona.zatwierdzenie).not.toMatch(/Po zatwierdzeniu (dosz|zmieni|uby)|Zatwierdź ponownie/);
    // Koszt sprzed biura strona pokazuje, gdy ktoś ją otworzy. „Dziś” do niego nie prowadzi, bo tamten miesiąc rozliczał ktoś inny.
    expect(strona.doObejrzenia.some((p) => p.startsWith('Koszt do opisania'))).toBe(u.biuroOd !== undefined);
  });

  it.each<[string, Row]>([['zatwierdzonym', { zatwierdzono_o: ZATWIERDZONO }], ['z kompletem dokumentów', { dokumenty_komplet_o: ZATWIERDZONO }]])(
    'miesiąc sprzed powiązania, ale %s przez biuro: nieopisany koszt się liczy', async (_opis, o) => {
      expect(await starsze({ biuroOd: '2026-12-01T10:00:00Z', tabele: { expenses: [bezKategorii()], biuro_miesiace: [zapisZ(PAZDZIERNIK, o)] } })).toEqual(JEDNA);
    });

  describe('po jednej sprawie, a nie po dwie', () => {
    const pytanie = (o: Row = {}) => karta('expense.review', { expenseId: id(10), issues: ['low_confidence'] }, { topic_key: `expense.review:${id(10)}`, ...o });
    const zUwaga = bezKategorii({ ocr_extracted_data: { currency: 'PLN', uwagi_odczytu: ['low_confidence'] } });
    const BEZ_ODPOWIEDZI = { status: 'dismissed', dismissed_reason: 'not_now' };
    const auto = karta('expense.vehicle', { expenseId: id(10) }, { id: id(21), topic_key: `expense.vehicle:${id(10)}`, ...BEZ_ODPOWIEDZI });

    it.each<[string, MemoryTables, ReturnType<typeof wiersz>]>([
      ['koszt z otwartym pytaniem', { expenses: [zUwaga], flo_proposals: [pytanie()] }, JEDNO],
      ['koszt z otwartym pytaniem w zatwierdzonym miesiącu', razem(zatwierdzony(), { expenses: [zUwaga], flo_proposals: [pytanie()] }), JEDNO],
      ['koszt z pytaniem bez odpowiedzi', { expenses: [zUwaga], flo_proposals: [pytanie(BEZ_ODPOWIEDZI)] }, JEDNA],
      ['koszt do opisania z pytaniem o auto bez odpowiedzi', { expenses: [bezKategorii()], flo_proposals: [auto] }, JEDNA],
      ['koszt do opisania, który doszedł do zatwierdzonego miesiąca', razem(zatwierdzony(), { expenses: [bezKategorii()] }), JEDNA],
    ])('%s', async (_opis, tabele, wynik) => {
      expect(await starsze({ tabele })).toEqual(wynik);
    });

    it('„Sprawdzone” zdejmuje koszt, ale miesiąc dalej czeka na ponowne zatwierdzenie, więc zostaje jedna sprawa', async () => {
      const klucz = { sprawdzone_wyjatki: [`koszt:${id(10)}:8000`] };
      expect(await starsze({ tabele: razem(zatwierdzony(PAZDZIERNIK, {}, 'biuro', klucz), { expenses: [bezKategorii()] }) })).toEqual(JEDNA);
      expect(await starsze({ tabele: razem(zatwierdzony(PAZDZIERNIK, { koszty: [naLiscie(10, 8_000)] }, 'biuro', klucz), { expenses: [bezKategorii()] }) })).toEqual([]);
    });
  });

  it('opis zapisany kiedyś przez biuro nie zamyka kosztu, który znowu wymaga opisania, tak samo jak w październiku', async () => {
    const u: Ustawienia = { tabele: { expenses: [bezKategorii()], biuro_miesiace: [zapisZ(PAZDZIERNIK, { sprawdzone_wyjatki: [`koszt:${id(10)}:8000:opis`] })] } };
    expect((await ekrany(u, PAZDZIERNIK)).strona.doObejrzenia).toHaveLength(1);
    expect(await starsze(u)).toEqual(JEDNA);
  });

  it('sześć miesięcy wstecz: maj się liczy, kwiecień bez karty nie, a dwie sprawy z dwóch miesięcy prowadzą do starszego', async () => {
    const maj = bezKategorii({ id: id(12), issue_date: '2026-05-02' });
    expect(await starsze({ tabele: { expenses: [maj, bezKategorii({ id: id(13), issue_date: '2026-04-30' })] } })).toEqual(wiersz('1 sprawa u 1 klienta, z maja 2026', '2026-05'));
    expect(await starsze({ tabele: { expenses: [maj, bezKategorii()] } })).toEqual(wiersz('2 sprawy u 1 klienta, najstarsza z maja 2026', '2026-05'));
  });

  it('zatwierdzony wrzesień: liczy się nowy koszt, a sprzedaży, której „Dziś” za listopad nie czyta, nie uznaje za usuniętą', async () => {
    const wrzesien = zatwierdzony('2026-09', { sprzedaz: [{ id: id(71), kwota_gr: 100_000 }] });
    const sprzedana = sprzedazPazdziernika({ id: id(71), issue_date: '2026-09-15' });
    expect(await starsze({ tabele: razem(wrzesien, { invoices: [sprzedana] }) })).toEqual([]);
    expect(await starsze({ tabele: razem(wrzesien, { invoices: [sprzedana], expenses: [paragon({ issue_date: '2026-09-28' })] }) })).toEqual(wiersz('1 sprawa u 1 klienta, z września 2026', '2026-09'));
  });

  it('spółka: koszt do opisania się liczy, a zapis miesiąca niczego nie dokłada', async () => {
    const spolka = (expense: Row): Ustawienia => ({ wiersz: { rodzaj: 'spolka' }, tabele: razem(zatwierdzony(), { expenses: [expense] }) });
    expect(await starsze(spolka(bezKategorii()))).toEqual(JEDNA);
    expect(await starsze(spolka(paragon()))).toEqual([]);
  });

  describe('nieudany odczyt', () => {
    const PYTANIE_DRUGIEJ = karta('payment.unknown', { month: PAZDZIERNIK, data: '2026-10-20' }, { id: id(22), tenant_id: DRUGA, topic_key: 'd' });
    const doszedl = razem(zatwierdzony(), { expenses: [paragon()], flo_proposals: [PYTANIE_DRUGIEJ] });
    const CO_NAJMNIEJ = wiersz('co najmniej 1 pytanie u 1 klienta, z października 2026');

    it.each(['biuro_miesiace', 'biuro_kwoty_wpisane'])('%s wszystkich firm: pytanie drugiej firmy zostaje ze słowem „co najmniej”', async (padaWspolny) => {
      expect(await starsze({ tabele: doszedl })).toEqual(wiersz('2 sprawy u 2 klientów, najstarsza z października 2026'));
      expect(await starsze({ tabele: doszedl, padaWspolny })).toEqual(CO_NAJMNIEJ);
    });

    it('dzień podpięcia: nie wiadomo, czy koszt jest sprzed biura, chyba że miesiąc jest zatwierdzony', async () => {
      const tabele: MemoryTables = { expenses: [bezKategorii()], flo_proposals: [PYTANIE_DRUGIEJ] };
      expect(await starsze({ tabele, padaWspolny: 'biuro_klienci' })).toEqual(CO_NAJMNIEJ);
      expect(await starsze({ tabele: razem(tabele, zatwierdzony()), padaWspolny: 'biuro_klienci' })).toEqual(wiersz('2 sprawy u 2 klientów, najstarsza z października 2026'));
    });

    it.each(['expenses', 'invoices'])('%s jednej firmy z zatwierdzonym październikiem', async (tabela) => {
      expect(await starsze({ tabele: razem(zatwierdzony(), { flo_proposals: [PYTANIE_DRUGIEJ] }), pada: [tabela] })).toEqual(CO_NAJMNIEJ);
    });

    it('nieodczytana sprzedaż nie zasłania kosztu, o którym wiadomo', async () => {
      expect(await starsze({ tabele: razem(zatwierdzony(), { expenses: [paragon()] }), pada: ['invoices'] })).toEqual(JEDNA);
    });
  });

  it('zapytania: firma ma ich tyle samo co bez starszych spraw, a cała lista trzy odczyty, bez względu na liczbę spraw', async () => {
    const dokumenty = (o: Row): MemoryTables => ({ expenses: [bezKategorii(o), paragon({ id: id(11), issue_date: '2026-08-28' })], invoices: [sprzedazPazdziernika()] });
    expect(await starsze({ tabele: dokumenty({ is_reviewed: true }) })).toEqual([]);
    const [firmy, wspolne] = [[...zapytaniaFirmy].sort(), [...new Set(wspolneZapytania)].sort()];
    expect(await starsze({ tabele: razem(zatwierdzony(), zatwierdzony('2026-08'), dokumenty({})) })).toEqual(wiersz('2 sprawy u 1 klienta, najstarsza z sierpnia 2026', '2026-08'));
    expect([...zapytaniaFirmy].sort()).toEqual(firmy);
    expect([...new Set(wspolneZapytania)].sort()).toEqual(wspolne);
    expect(wspolne).toEqual(['biuro_klienci', 'biuro_kwoty_wpisane', 'biuro_miesiace']);
    // Odczyt stronami: strona z wierszami i pusta, która kończy listę.
    expect(wspolneZapytania.length).toBeLessThanOrEqual(6);
  });
});

describe('zgoda klienta, której wykonanie się nie udało (Z-124)', () => {
  /** Zdjęcie paragonu na 123,00 zł i karta „Zgadza się”, którą `executeProposal` oddał do ponownej zgody. */
  const u = (o: Row = {}, input: Row | null = { value: 'zgadza_sie' }): Ustawienia => ({
    tabele: {
      invoices: [faktura()],
      expenses: [koszt({ source: 'ocr_photo', ksef_invoice_id: null, faktura: null })],
      flo_proposals: [karta('expense.review', { expenseId: id(10) }, { status: 'approved', approved_at: CZAS, topic_key: `expense.review:${id(10)}`, ...o })],
      flo_approvals: [{ id: id(30), tenant_id: T, proposal_id: id(20), user_id: id(6), created_at: CZAS, consumed_at: CZAS, snapshot: { input } }],
    },
  });

  it('jest pytaniem do klienta na stronie i na listach, a koszt nie jest „do opisania”', async () => {
    const { strona, dzis, tablica } = await ekrany(u());
    expect(strona).toMatchObject({ przeszkody: ['1 pytanie do klienta czeka na odpowiedź.'], doObejrzenia: [] });
    expect(dzis).toMatchObject({ grupa: 'Czeka na klienta', zdanie: '1 pytanie do klienta, czeka 9 dni.' });
    expect(tablica).toBe('Brakuje: odpowiedzi na 1 pytanie.');
  });

  it('zgoda, której klient nie ma jak domknąć: miesiąc na niego nie czeka, koszt opisuje biuro', async () => {
    const { strona, dzis } = await ekrany(u({}, { value: 'col_10' }));
    expect(strona.przeszkody).toEqual(['1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.']);
    expect(dzis.grupa).toBe('Do decyzji');
  });

  it('koszt już opisany, a nie zamknęła się tylko karta: miesiąc nie czeka na klienta', async () => {
    const opisany = u();
    Object.assign(opisany.tabele!.expenses![0]!, { is_reviewed: true });
    const { strona, dzis } = await ekrany(opisany);
    expect(strona).toMatchObject({ przeszkody: [], doObejrzenia: [] });
    expect(dzis.grupa).toBeNull();
  });

  it.each<[string, Row]>([
    ['po ponownej zgodzie', { status: 'done', executed_at: '2026-12-10T11:00:00Z' }],
    ['w trakcie ponownego wykonania', { status: 'executing' }],
    ['po terminie', { expires_at: '2026-12-10T12:00:00Z' }],
  ])('%s przestaje się liczyć', async (_opis, o) => {
    const { strona, dzis } = await ekrany(u(o));
    expect(strona.przeszkody).toEqual(['1 pozycja z listy „Do obejrzenia” czeka na sprawdzenie.']);
    expect(strona.doObejrzenia[0]).toContain('Koszt do opisania: Dostawca');
    expect(dzis.grupa).toBe('Do decyzji');
  });
});

describe('odczyt', () => {
  it.each(['expenses', 'invoices', 'flo_proposals', 'biuro_miesiace', 'biuro_kwoty_wpisane'])('awaria %s u jednej firmy: przy niej „Nie udało się sprawdzić”, druga ma swój stan', async (tabela) => {
    const { dzis, tablica, druga, firmy } = await ekrany({ pada: [tabela] });
    expect(dzis.grupa).toBe('Nie udało się sprawdzić');
    expect(tablica).toContain('Nie udało się sprawdzić.');
    expect(druga).toContain('Miesiąc jest zatwierdzony, kwoty są wysłane.');
    expect(dzis.tekst).toContain('1 zatwierdzona');
    expect(dzis.tekst).not.toMatch(/1 gotowa|czeka na zatwierdzenie|Nie ma nic do zrobienia/);
    expect(firmy).toHaveLength(2);
  });

  it('otwarte pytanie widać mimo awarii innej części', async () => {
    const { dzis, tablica } = await ekrany({ tabele: { invoices: [faktura()], flo_proposals: [karta('payment.unknown', { month: MIESIAC, data: '2026-11-20' })] }, pada: ['expenses'] });
    expect(dzis).toMatchObject({ grupa: 'Czeka na klienta', zdanie: '1 pytanie do klienta, czeka 9 dni.' });
    expect(tablica).toBe('Brakuje: odpowiedzi na 1 pytanie.');
  });

  it('awaria wewnątrz modułu to też „Nie udało się sprawdzić”, a nie brak kwoty do uzupełnienia', async () => {
    m.tenMiesiac.mockResolvedValue({ ok: false, braki: ['Nie udało się odczytać rozliczeń.'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true });
    expect((await ekrany()).dzis.grupa).toBe('Nie udało się sprawdzić');
  });

  it('zanim stany się policzą, widać firmy bez żadnego stanu', async () => {
    m.adres = `miesiac=${MIESIAC}`;
    ustawBaze({});
    let policz!: (w: unknown) => void;
    m.tenMiesiac.mockReturnValue(new Promise((r) => (policz = r)));
    const NIE_MA = /gotow|zatwierdzon|na zatwierdzenie|Nie ma nic|nie brakuje/i;
    for (const Strona of [Dzis, Klienci]) {
      await pokaz((await Strona({ searchParams: Promise.resolve({ miesiac: MIESIAC }) })) as ReactElement);
      expect(host.textContent).toContain('Firma z testu');
      expect(host.textContent).toContain('Liczymy stan');
      expect(host.textContent!.replaceAll('Zatwierdzenie', '')).not.toMatch(NIE_MA);
      await act(async () => policz(wyliczenie()));
      expect(host.textContent).toMatch(/czeka na zatwierdzenie/);
      m.tenMiesiac.mockReturnValue(new Promise((r) => (policz = r)));
    }
  });
});

describe('miesiąc, który trwa', () => {
  it('jedyna przeszkoda to koniec miesiąca, więc „trwa”, a inna jest ważniejsza', async () => {
    const trwa = await ekrany({}, '2026-12');
    expect(trwa.tablica).toContain('iesiąc jeszcze trwa.');
    expect(trwa.dzis.tekst).not.toMatch(/gotow|na zatwierdzenie/);
    m.tenMiesiac.mockResolvedValue(wyliczenie(BEZ_ZDROWOTNEJ));
    const zBrakiem = await ekrany({}, '2026-12');
    expect(zBrakiem.dzis.grupa).toBe('Do decyzji');
    expect(zBrakiem.tablica).toContain('Wpisz kwotę: składka zdrowotna.');
  });
});
