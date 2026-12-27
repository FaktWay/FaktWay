// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, powiazanie, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-149: dokument, który doszedł po zatwierdzeniu miesiąca z kwotami biura. Strona klienta, stan na listach i okno wysyłki
 * czytają te same wiersze. Atrapą jest baza (z regułami 00271 i 00287), nawigacja i wynik modułu; reguły samej bazy
 * sprawdza `tests/rls-biuro-miesiac-klienta.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({ modul: false, baza: null as unknown, tenMiesiac: vi.fn(), blad: vi.fn(), push: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  useRouter: () => ({ push: m.push, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('sonner', () => ({ toast: { error: m.blad, success: () => {} } }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.baza, createClientForOrg: async () => m.baza }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.baza }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: async () => ({ supabase: m.baza, user: { id: id(2), email: null } }) }));
vi.mock('@/app/actions/organizations', () => ({ setActiveOrganizationAction: async () => ({ success: true }) }));
vi.mock('@/lib/audit/log', () => ({ logAuditWithResult: async () => true }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true, getGlobalFlagForExecution: async () => true }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }) }));

const { default: Klient } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/page');
const { podsumujWysylkeAction, wyslijKwotyAction } = await import('@/app/actions/biuro-wysylka');
const { zatwierdzMiesiacAction } = await import('@/app/actions/biuro-miesiac');
const { czytajMiesiacKlienta } = await import('@/lib/biuro/miesiac-klienta-dane');
const { czytajStanyKlientow } = await import('@/lib/biuro/stany-klientow');
const { granicaPorownania } = await import('@/lib/biuro/dokumenty-po-zatwierdzeniu');
const { skrotMiesiaca } = await import('@/lib/biuro/zatwierdzenie');

const [T, BIURO] = [id(1), id(3)];
const MIESIAC = '2026-11';
/** Miesiąc zatwierdza się i wysyła 10.12, a dokumenty dochodzą dzień później. */
const DZIEN_ZATWIERDZENIA = '2026-12-10T12:00:00Z';
const DZIEN_POZNIEJ = '2026-12-11T12:00:00Z';
const PRZED = '2026-11-15T10:00:00Z';

const koszt = (n: number, gross_amount: string, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, issue_date: '2026-11-10', seller_name: 'Znany Dostawca', seller_nip: '5252241585', gross_amount, is_reviewed: true,
  source: 'manual', ksef_invoice_id: null, ocr_extracted_data: null, faktura: null, created_at: PRZED, ...o,
});
const nowy = (n: number, kwota: string, o: Row = {}) => koszt(n, kwota, { created_at: DZIEN_POZNIEJ, ...o });
const faktura = (n: number, net_total: string, o: Row = {}): Row => ({
  id: id(n), tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', issue_date: '2026-11-30', sale_date: null, net_total,
  currency: 'PLN', invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: [], fa3_data: {}, internal_number: `FV/${n}`, origin: 'app',
  correction_cause: null, created_at: PRZED, ...o,
});
const wpisana = (rodzaj: string, kwota_gr: number): Row => ({
  id: `w-${rodzaj}-${kwota_gr}`, biuro_id: BIURO, tenant_id: T, miesiac: '2026-11-01', rodzaj, kwota_gr, wpisal: id(2), wpisano_o: PRZED, wycofal: null, wycofano_o: null,
});

let tabele: MemoryTables;
let pada: string[];
let odczyty: string[];
/** Raz, w chwili zapisu w bazie: dokument wpada w trakcie zatwierdzania. */
let wTrakcieZapisu: (() => void) | null;

const terazIso = () => new Date().toISOString();
const wersje = () => [...new Set(tabele.biuro_kwoty!.map((k) => k.wersja as number))];

/** `biuro_zatwierdz_miesiac` (00271): te same kwoty nie tworzą wersji i nie cofają wysłania. Lista dokumentów: 00287. */
function zatwierdzWBazie(kwoty: Row[], dokumenty?: Row) {
  const [miesiac] = tabele.biuro_miesiace!;
  const pola = { biuro_id: BIURO, zatwierdzono_o: terazIso(), zatwierdzil: id(2) };
  if (miesiac) Object.assign(miesiac, pola);
  else tabele.biuro_miesiace!.push({ ...zapis(), tenant_id: T, ...pola });
  if (dokumenty) tabele.biuro_miesiace![0]!.zatwierdzone_dokumenty = { zatwierdzono_o: pola.zatwierdzono_o, ...dokumenty };
  const wersja = Math.max(0, ...wersje());
  const ostatnia = tabele.biuro_kwoty!.filter((k) => k.wersja === wersja);
  if (ostatnia.length > 0 && kwoty.every((k) => ostatnia.some((o) => o.rodzaj === k.rodzaj && o.kwota_gr === k.kwota_gr))) return wersja;
  tabele.biuro_miesiace![0]!.kwoty_wyslano_o = null;
  for (const k of kwoty) {
    tabele.biuro_kwoty!.push({
      id: `k-${wersja + 1}-${k.rodzaj}`, biuro_id: BIURO, tenant_id: T, miesiac: '2026-11-01', wersja: wersja + 1, rodzaj: k.rodzaj, kwota_gr: k.kwota_gr, termin: k.termin,
      zrodlo: k.zrodlo, zatwierdzil: id(2), zatwierdzono_o: pola.zatwierdzono_o, wyslano_o: null, zaplacono_o: null, zaplacil: null,
    });
  }
  return wersja + 1;
}

const wiersz = (): BiuroStanMiesiacaRow => ({
  tenant_id: T, nazwa: 'Klient Testowy', nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0,
  najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null,
  dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: (tabele.biuro_miesiace![0]?.zatwierdzono_o ?? null) as string | null, zatwierdzil: null, kwoty_wyslano_o: null,
});

function rpc(nazwa: string, a: Row = {}) {
  odczyty.push(nazwa);
  const wynik = (data: unknown) => Promise.resolve({ data, error: null });
  if (nazwa === 'moje_biura') return wynik([BIURO]);
  if (nazwa === 'moi_klienci_biura') return memoryClient({ w: [{ tenant_id: T, biuro_id: BIURO, rodzaj: 'dzialalnosc' }] }).from('w').select();
  if (nazwa === 'biuro_stan_miesiaca') return wynik([wiersz()]);
  if (nazwa === 'biuro_klienci_bez_dostepu') return wynik(0);
  if (nazwa === 'bank_operations') return wynik({ pending: [], decided: [], accounts: [], pending_total: 0, confirmed_total: 0, skipped_total: 0 });
  // Poprzednie wydanie aplikacji woła funkcję bez listy.
  if (nazwa.startsWith('biuro_zatwierdz_miesiac')) {
    wTrakcieZapisu?.();
    wTrakcieZapisu = null;
    return wynik(zatwierdzWBazie(a.p_kwoty as Row[], a.p_dokumenty as Row | undefined));
  }
  if (nazwa === 'biuro_wyslij_kwoty') {
    const ostatnia = Math.max(...wersje());
    for (const k of tabele.biuro_kwoty!) if (k.wersja === ostatnia) k.wyslano_o ??= terazIso();
    return wynik([{ tenant_id: T, wynik: 'wyslano' }]);
  }
  if (nazwa === 'biuro_klienta') return wynik([{ biuro_id: BIURO, nazwa: 'Biuro Testowe', logo_storage_key: null }]);
  if (nazwa === 'biuro_firmy_z_odbiorca') return wynik(a.p_tenants);
  if (nazwa === 'app_notification_publish') {
    tabele.app_notifications!.push({ id: `p-${tabele.app_notifications!.length}`, tenant_id: T, kind: a.p_kind, object_key: a.p_object_key });
    return wynik(1);
  }
  return wynik([]);
}

let host: HTMLDivElement;
let root: Root;

async function otworz() {
  const element = (await Klient({ params: Promise.resolve({ tenantId: T }), searchParams: Promise.resolve({ miesiac: MIESIAC }) })) as ReactElement;
  await act(async () => root.render(element));
}
const sekcja = () => host.querySelector('section[aria-labelledby="zatwierdzenie"]')!;
const przycisk = () => [...sekcja().querySelectorAll('button')].find((b) => b.textContent!.startsWith('Zatwierdź')) ?? null;
const naLiscie = () => [...sekcja().querySelectorAll('ul[aria-label="Dokumenty zmienione po zatwierdzeniu"] li')];
const kliknij = (b: HTMLElement | null) => act(async () => b!.click());

/** Powód z każdego miejsca, które ma go mówić; `null` wszędzie tylko wtedy, gdy nic nie doszło. */
async function powody() {
  await otworz();
  const tekst = sekcja().textContent!;
  const zdanie = /Zatwierdza: [^.]*\. (.*?w swoim programie\.)/.exec(tekst)?.[1] ?? null;
  const lista = host.querySelector('[data-wiersz="zatwierdzenie"]')!.textContent!;
  const stan = (await czytajStanyKlientow(m.baza as never, [wiersz()], MIESIAC, new Date()))[T]!;
  const plan = await podsumujWysylkeAction({ miesiac: MIESIAC });
  if (!plan.success) throw new Error(plan.error);
  const pominiety = plan.podsumowanie.pominieci[0]?.powod ?? null;
  if (zdanie === null) {
    expect([stan.powod, pominiety, przycisk()]).toEqual([null, null, null]);
    expect(lista).not.toContain('Po zatwierdzeniu');
    return null;
  }
  expect(stan).toMatchObject({ stan: 'do_ponownego', powod: zdanie });
  expect(pominiety).toContain(zdanie);
  expect(lista).toContain(zdanie);
  expect(przycisk()!.textContent).toBe('Zatwierdź ponownie');
  return zdanie;
}

async function wyslij() {
  const plan = await podsumujWysylkeAction({ miesiac: MIESIAC });
  if (!plan.success) throw new Error(plan.error);
  return wyslijKwotyAction({ miesiac: MIESIAC, skrot: plan.podsumowanie.skrot });
}

/** Obie kwoty z programu biura, zatwierdzone z ekranu i wysłane; potem mija dzień. */
async function zatwierdzIWyslij() {
  await otworz();
  await kliknij(przycisk());
  expect(m.blad).not.toHaveBeenCalled();
  expect(await wyslij()).toMatchObject({ success: true, wyslane: [{ tenantId: T }] });
  vi.setSystemTime(new Date(DZIEN_POZNIEJ));
}
const usun = (tabela: string, n: number) => { tabele[tabela] = tabele[tabela]!.filter((w) => w.id !== id(n)); };
const zmien = (tabela: string, n: number, pola: Row) => Object.assign(tabele[tabela]!.find((w) => w.id === id(n))!, pola);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(DZIEN_ZATWIERDZENIA), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.modul = false;
  m.blad.mockReset();
  m.push.mockReset();
  m.tenMiesiac.mockReset().mockResolvedValue(wyliczenie());
  pada = [];
  odczyty = [];
  wTrakcieZapisu = null;
  tabele = {
    expenses: [koszt(10, '100.00'), koszt(11, '599.92'), koszt(12, '50.00', { issue_date: '2026-10-31' })],
    invoices: [faktura(60, '1000.00', { issue_date: '2026-11-12' })],
    biuro_kwoty_wpisane: [wpisana('zus_spoleczne', 120_000), wpisana('zdrowotna', 49_835)],
    biuro_klienci: [powiazanie(BIURO)], tenants: [{ id: T, business_started_on: null }],
    biuro_miesiace: [], biuro_kwoty: [], app_notifications: [], expense_ksef_copies: [], flo_proposals: [], flo_approvals: [], users: [{ id: id(2), name: 'Osoba Testowa' }],
  };
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(2) } }, error: null }) },
    rpc,
    from: (tabela: string) => {
      odczyty.push(tabela);
      const q = memoryClient(tabele, { maxRows: 1000 }).from(tabela) as unknown as Record<string, unknown>;
      q.returns = () => q;
      if (pada.includes(tabela)) q.then = (tak: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak);
      return q;
    },
  };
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

const TRZY = 'Po zatwierdzeniu doszły 2 koszty (599,92 zł, 512,14 zł) i 1 faktura sprzedaży (1 230,00 zł). Sprawdź kwoty w swoim programie.';
const INNE_KWOTY = 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone. Sprawdź je i zatwierdź ponownie.';
const dodajTrzy = () => {
  tabele.expenses!.push(nowy(20, '599.92'), nowy(21, '512.14'));
  tabele.invoices!.push(faktura(61, '1230.00', { created_at: DZIEN_POZNIEJ }));
};

describe('dokumenty, które doszły po zatwierdzeniu i wysłaniu', () => {
  it('strona, stan firmy i okno wysyłki mówią jednym powodem o wszystkich trzech, a każdy da się otworzyć', async () => {
    await zatwierdzIWyslij();
    expect(await powody()).toBeNull();
    dodajTrzy();
    expect(await powody()).toBe(TRZY);
    expect(naLiscie().map((li) => li.querySelector('p')!.textContent)).toEqual([
      'Znany Dostawca, koszt z 10.11.2026', 'Znany Dostawca, koszt z 10.11.2026', 'Faktura sprzedaży FV/61 z 30.11.2026',
    ]);
    expect(naLiscie()[0]!.textContent).toContain('Dodano. Kwota brutto: 599,92 zł');
    expect(naLiscie()[2]!.textContent).toContain('Dodano. Kwota netto: 1 230,00 zł');
    // „Nie ma nic do obejrzenia w tym miesiącu” stało tu, choć trzy dokumenty doszły.
    expect(host.querySelector('section[aria-labelledby="wyjatki"]')!.textContent).toContain('Dokumenty zmienione po zatwierdzeniu są niżej, w części „Zatwierdzenie miesiąca”.');
    // Oba wyjścia stoją obok listy.
    expect(sekcja().textContent).toContain('Gdy kwoty się nie zmieniły, zatwierdź ponownie: klient nie dostanie nic nowego.');
    expect(sekcja().textContent).toContain('Gdy są inne, wpisz je w części „Kwoty”, zatwierdź ponownie i wyślij klientowi poprawkę.');
    await kliknij(naLiscie()[2]!.querySelector('button'));
    expect(m.push).toHaveBeenCalledExactlyOnceWith(`/invoices/${id(61)}?miesiac=2026-11`);
  });

  it('„Zatwierdź ponownie” bez zmiany kwot zamyka to jednym kliknięciem, następny dokument wymienia tylko siebie, a nowa kwota to nowa wersja', async () => {
    await zatwierdzIWyslij();
    dodajTrzy();
    await otworz();
    expect(sekcja().querySelectorAll('[role="radiogroup"]')).toHaveLength(0);
    await kliknij(przycisk());
    expect(m.blad).not.toHaveBeenCalled();
    expect(await powody()).toBeNull();
    // Klient nic nowego nie dostaje: ta sama wersja, już wysłana, i jedno powiadomienie z pierwszego wysłania.
    expect(await wyslij()).toMatchObject({ success: true, wyslane: [], ponowione: 0 });
    expect([wersje(), tabele.app_notifications!.map((p) => p.object_key)]).toEqual([[1], ['2026-11:1']]);

    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    tabele.expenses!.push(nowy(22, '20.00', { created_at: '2026-12-12T12:00:00Z' }));
    expect(await powody()).toBe('Po zatwierdzeniu doszedł 1 koszt (20,00 zł). Sprawdź kwoty w swoim programie.');

    tabele.biuro_kwoty_wpisane = [wpisana('zus_spoleczne', 120_000), wpisana('zdrowotna', 45_000)];
    expect(await powody()).toBe(`${INNE_KWOTY} Po zatwierdzeniu doszedł 1 koszt (20,00 zł). Sprawdź kwoty w swoim programie.`);
    await kliknij(przycisk());
    expect(await wyslij()).toMatchObject({ success: true, wyslane: [{ tenantId: T }] });
    expect([wersje(), tabele.app_notifications!.map((p) => p.object_key)]).toEqual([[1, 2], ['2026-11:1', '2026-11:2']]);
    expect(await powody()).toBeNull();
  });

  it('„Dziś” za następny miesiąc: listopad to jedna sprawa, znika po „Zatwierdź ponownie”, a następny dokument ją przywraca (Z-174)', async () => {
    const starsze = async () => (await czytajStanyKlientow(m.baza as never, [wiersz()], '2026-12', new Date()))[T]!.starsze;
    const NIC = { pytania: 0, doObejrzenia: 0, doPonownego: 0, najstarszyMiesiac: null, niepelne: false };
    const LISTOPAD = { ...NIC, doPonownego: 1, najstarszyMiesiac: MIESIAC };
    await zatwierdzIWyslij();
    expect(await starsze()).toEqual(NIC);
    dodajTrzy();
    expect(await starsze()).toEqual(LISTOPAD);
    await otworz();
    await kliknij(przycisk());
    expect(m.blad).not.toHaveBeenCalled();
    expect(await starsze()).toEqual(NIC);
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    tabele.invoices!.push(faktura(62, '20.00', { created_at: '2026-12-12T12:00:00Z' }));
    expect(await starsze()).toEqual(LISTOPAD);
  });

  it('poprawka samej składki społecznej nie chowa kosztu, który doszedł', async () => {
    await zatwierdzIWyslij();
    tabele.expenses!.push(nowy(20, '599.92'));
    tabele.biuro_kwoty_wpisane = [wpisana('zus_spoleczne', 125_000), wpisana('zdrowotna', 49_835)];
    expect(await powody()).toBe(`${INNE_KWOTY} Po zatwierdzeniu doszedł 1 koszt (599,92 zł). Sprawdź kwoty w swoim programie.`);
    expect(naLiscie()).toHaveLength(1);
    expect(sekcja().textContent).toContain('Sprawdź, czy kwoty z części „Kwoty” obejmują te dokumenty');
    expect(sekcja().textContent).not.toContain('Gdy kwoty się nie zmieniły');
  });

  it('miesiąc zatwierdzony i niewysłany: strona nie mówi, że klient coś ma', async () => {
    await otworz();
    await kliknij(przycisk());
    tabele.expenses!.push(nowy(20, '599.92'));
    await otworz();
    expect(sekcja().textContent).toContain('Gdy kwoty się nie zmieniły, zatwierdź ponownie i wyślij kwoty klientowi.');
    expect(sekcja().textContent).not.toContain('nic nowego');
  });

  it('koszt, o który biuro pytało, zostaje w powodzie także po odpowiedzi klienta', async () => {
    await zatwierdzIWyslij();
    tabele.expenses!.push(nowy(20, '599.92', { source: 'ocr', is_reviewed: false }));
    tabele.flo_proposals = [{
      id: id(40), tenant_id: T, kind: 'expense.review', status: 'open', expires_at: '2027-06-01T00:00:00Z', payload: { expenseId: id(20) }, title: 'Co to było?', created_at: DZIEN_POZNIEJ, executed_at: null,
    }];
    const stan = async () => (await czytajStanyKlientow(m.baza as never, [wiersz()], MIESIAC, new Date()))[T]!;
    expect(await stan()).toMatchObject({ stan: 'czeka', pozostale: 1 });
    tabele.flo_proposals[0]!.status = 'done';
    zmien('expenses', 20, { is_reviewed: true });
    expect(await powody()).toBe('Po zatwierdzeniu doszedł 1 koszt (599,92 zł). Sprawdź kwoty w swoim programie.');
  });

  it.each<[string, () => void, string]>([
    ['zmieniona kwota', () => zmien('expenses', 11, { gross_amount: '5999.20' }), 'Po zatwierdzeniu zmienił się 1 koszt (było 599,92 zł, jest 5 999,20 zł).'],
    ['usunięty koszt', () => usun('expenses', 11), 'Po zatwierdzeniu ubył 1 koszt (599,92 zł).'],
    ['data przestawiona z października', () => zmien('expenses', 12, { issue_date: '2026-11-02' }), 'Po zatwierdzeniu doszedł 1 koszt (50,00 zł).'],
    ['data przestawiona na październik', () => zmien('expenses', 11, { issue_date: '2026-10-02' }), 'Po zatwierdzeniu ubył 1 koszt (599,92 zł).'],
    ['ta sama liczba w innej walucie', () => zmien('expenses', 11, { ocr_extracted_data: { currency: 'EUR' }, source: 'ocr' }), 'Po zatwierdzeniu zmienił się 1 koszt (było 599,92 zł, jest 599,92 EUR).'],
    ['koszt bez czytelnej kwoty', () => { tabele.expenses!.push(nowy(20, 'nieczytelna')); }, 'Po zatwierdzeniu doszedł 1 koszt (bez czytelnej kwoty).'],
    ['kwota zmieniona na 0 zł', () => zmien('expenses', 11, { gross_amount: '0.00' }), 'Po zatwierdzeniu zmienił się 1 koszt (było 599,92 zł, jest 0,00 zł).'],
    ['koszt z KSeF na inną kwotę niż połączone zdjęcie', () => {
      tabele.expenses!.push(nowy(23, '600.00', { source: 'ksef_inbox', ksef_invoice_id: id(523), faktura: { currency: 'PLN' } }));
      tabele.expense_ksef_copies = [{ id: id(30), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(23), status: 'linked' }];
    }, 'Po zatwierdzeniu zmienił się 1 koszt (było 599,92 zł, jest 600,00 zł).'],
    ['wszystko naraz', () => {
      dodajTrzy();
      zmien('expenses', 11, { gross_amount: '5999.20' });
      usun('expenses', 10);
    }, `${TRZY.replace(' Sprawdź kwoty w swoim programie.', '')} Zmienił się 1 koszt (było 599,92 zł, jest 5 999,20 zł). Ubył 1 koszt (100,00 zł).`],
  ])('daje powód: %s', async (_opis, zmiana, powod) => {
    await zatwierdzIWyslij();
    zmiana();
    expect(await powody()).toBe(`${powod} Sprawdź kwoty w swoim programie.`);
  });

  it('daje powód: faktura z 30.11 wystawiona przed zatwierdzeniem, a przyjęta przez KSeF po nim', async () => {
    // Przed przyjęciem stoi w „Do obejrzenia”, a biuro ją sprawdziło.
    tabele.invoices!.push(faktura(61, '1230.00', { ksef_status: 'queued' }));
    tabele.biuro_miesiace = [{ ...zapis(), tenant_id: T, sprawdzone_wyjatki: [`nieprzyjeta:${id(61)}:123000`] }];
    await zatwierdzIWyslij();
    expect(await powody()).toBeNull();
    zmien('invoices', 61, { ksef_status: 'accepted' });
    expect(await powody()).toBe('Po zatwierdzeniu doszła 1 faktura sprzedaży (1 230,00 zł). Sprawdź kwoty w swoim programie.');
  });

  it.each<[string, () => void]>([
    ['oznaczenie zapłaty', () => zmien('expenses', 11, { paid_at: DZIEN_POZNIEJ, updated_at: DZIEN_POZNIEJ })],
    ['zmiana opisu', () => zmien('expenses', 11, { category_id: id(99), description: 'inny opis', updated_at: DZIEN_POZNIEJ })],
    ['zdjęcie połączone z kosztem z KSeF na tę samą kwotę, który doszedł', () => {
      tabele.expenses!.push(nowy(23, '599.92', { source: 'ksef_inbox', ksef_invoice_id: id(523), faktura: { currency: 'PLN' } }));
      tabele.expense_ksef_copies = [{ id: id(30), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(23), status: 'linked' }];
    }],
    ['korekta danych nabywcy na 0 zł', () => { tabele.invoices!.push(faktura(64, '0.00', { invoice_kind: 'correction', invoice_type: 'KOR', correction_cause: 'dane', created_at: DZIEN_POZNIEJ })); }],
    ['dokumenty z innych miesięcy', () => {
      tabele.expenses!.push(nowy(24, '10.00', { issue_date: '2026-10-20' }), nowy(25, '10.00', { issue_date: '2026-12-01' }));
      tabele.invoices!.push(faktura(62, '10.00', { issue_date: '2026-10-20', created_at: DZIEN_POZNIEJ }), faktura(63, '10.00', { issue_date: '2026-12-01', created_at: DZIEN_POZNIEJ }));
    }],
  ])('nie daje powodu: %s', async (_opis, zmiana) => {
    await zatwierdzIWyslij();
    zmiana();
    expect(await powody()).toBeNull();
  });

  it('nie daje powodu: zdjęcie i koszt z KSeF były przy zatwierdzeniu osobno, a potem ktoś je połączył', async () => {
    tabele.expenses!.push(koszt(23, '599.92', { source: 'ksef_inbox', ksef_invoice_id: id(523), faktura: { currency: 'PLN' } }));
    await zatwierdzIWyslij();
    tabele.expense_ksef_copies = [{ id: id(30), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(23), status: 'linked' }];
    expect(await powody()).toBeNull();
  });

  // RP-ZDR-DOCHOD-01: przy skali i podatku liniowym liczy się dochód poprzedniego miesiąca, a za styczeń grudnia.
  it('ekran od razu mówi dwoma zdaniami, z którego miesiąca porównuje dokumenty i co może zmienić poprzedni (Z-169)', async () => {
    await zatwierdzIWyslij();
    await otworz();
    expect(sekcja().textContent).toContain(granicaPorownania(MIESIAC));
    expect(granicaPorownania(MIESIAC)).toBe('O zmianach mówimy tylko w dokumentach z listopada 2026. Zmiana w październiku 2026 może zmienić składkę zdrowotną liczoną od dochodu.');
    expect(granicaPorownania('2027-01')).toBe('O zmianach mówimy tylko w dokumentach ze stycznia 2027. Zmiana w grudniu 2026 może zmienić składkę zdrowotną liczoną od dochodu.');
    expect(granicaPorownania('2026-10')).toContain('z października 2026. Zmiana we wrześniu 2026 może');
  });

  it('dwanaście nowych kosztów: w zdaniu trzy kwoty, na liście dziesięć, dalej sama liczba', async () => {
    await zatwierdzIWyslij();
    for (let n = 0; n < 12; n += 1) tabele.expenses!.push(nowy(200 + n, `${n + 1}.00`));
    expect(await powody()).toBe('Po zatwierdzeniu doszło 12 kosztów (1,00 zł, 2,00 zł, 3,00 zł i 9 innych). Sprawdź kwoty w swoim programie.');
    expect(naLiscie()).toHaveLength(10);
    expect(sekcja().textContent).toContain('Zmienionych dokumentów jest więcej, jeszcze 2.');
  });
});

describe('kwota zdrowotnej z programu: porównujemy same kwoty, jak dotąd', () => {
  it.each<[string, Row[]]>([
    ['obie kwoty z programu', []],
    ['biuro wpisało samą składkę społeczną', [wpisana('zus_spoleczne', 42_086)]],
  ])('%s: koszt niczego nie pokazuje, a zmiana kwoty daje dzisiejszy powód', async (_opis, kwotyBiura) => {
    m.modul = true;
    tabele.biuro_kwoty_wpisane = kwotyBiura;
    zatwierdzWBazie(SKLADKI.map((s) => ({ rodzaj: s.rodzaj, kwota_gr: s.kwotaGr, termin: '2026-12-21', zrodlo: 'program' })), { koszty: [], sprzedaz: [] });
    dodajTrzy();
    await otworz();
    expect([przycisk(), naLiscie()]).toEqual([null, []]);
    expect(sekcja().textContent).not.toContain('Po zatwierdzeniu porównujemy');
    m.tenMiesiac.mockResolvedValue(wyliczenie([SKLADKI[0], { ...SKLADKI[1], kwotaGr: 60_000 }]));
    await otworz();
    expect(sekcja().textContent).toContain('Dane się zmieniły i kwoty są teraz inne niż zatwierdzone. Sprawdź je i zatwierdź ponownie.');
    expect(naLiscie()).toEqual([]);
  });
});

describe('dokument w trakcie zatwierdzania', () => {
  const skrotEkranu = async () => {
    const wynik = await czytajMiesiacKlienta(T, MIESIAC);
    return wynik.ok ? skrotMiesiaca(wynik.dane)! : '';
  };

  it.each([
    ['koszt', () => tabele.expenses!.push(nowy(20, '599.92'))],
    ['faktura sprzedaży', () => tabele.invoices!.push(faktura(61, '1230.00'))],
    ['faktura za tyle, o ile zmalała inna, więc suma jest ta sama', () => { zmien('invoices', 60, { net_total: '900.00' }); tabele.invoices!.push(faktura(61, '100.00')); }],
  ])('doszedł po otwarciu strony: odmowa i nic się nie zapisuje (%s)', async (_opis, zmiana) => {
    const skrot = await skrotEkranu();
    zmiana();
    expect(await zatwierdzMiesiacAction({ tenantId: T, miesiac: MIESIAC, skrot, odpowiedzi: {} })).toEqual({ success: false, error: 'Dane się zmieniły, sprawdź jeszcze raz.' });
    expect(tabele.biuro_kwoty).toEqual([]);
  });

  it('wpadł w trakcie zapisu: strona wymienia go potem jako dodany, choć powstał przed zatwierdzeniem', async () => {
    wTrakcieZapisu = () => tabele.expenses!.push(koszt(20, '599.92'));
    await otworz();
    await kliknij(przycisk());
    expect(await powody()).toBe('Po zatwierdzeniu doszedł 1 koszt (599,92 zł). Sprawdź kwoty w swoim programie.');
  });
});

describe('miesiąc bez zapisanej listy', () => {
  const bezListy = () => { tabele.biuro_miesiace![0]!.zatwierdzone_dokumenty = null; };

  it('liczą się dokumenty utworzone po zatwierdzeniu, bez zdjęcia, które dostało koszt z KSeF', async () => {
    await zatwierdzIWyslij();
    bezListy();
    expect(await powody()).toBeNull();
    tabele.expenses!.push(nowy(23, '599.92', { source: 'ksef_inbox', ksef_invoice_id: id(523), faktura: { currency: 'PLN' } }));
    tabele.expense_ksef_copies = [{ id: id(30), tenant_id: T, copy_expense_id: id(11), ksef_expense_id: id(23), status: 'linked' }];
    expect(await powody()).toBeNull();
    dodajTrzy();
    expect(await powody()).toBe(TRZY);
    // Bez czytelnej daty utworzenia nie wiemy, czy koszt był przy zatwierdzeniu, więc biuro ma go zobaczyć.
    zmien('expenses', 11, { created_at: null });
    expect(await powody()).toContain('doszły 3 koszty');
  });

  it('zdjęcie z datą z innego miesiąca nie chowa kosztu z KSeF, którego w tym miesiącu nie było', async () => {
    await zatwierdzIWyslij();
    bezListy();
    tabele.expenses!.push(koszt(26, '70.00', { issue_date: '2026-10-02' }), nowy(27, '70.00', { source: 'ksef_inbox', ksef_invoice_id: id(527), faktura: { currency: 'PLN' } }));
    tabele.expense_ksef_copies = [{ id: id(31), tenant_id: T, copy_expense_id: id(26), ksef_expense_id: id(27), status: 'linked' }];
    expect(await powody()).toBe('Po zatwierdzeniu doszedł 1 koszt (70,00 zł). Sprawdź kwoty w swoim programie.');
  });

  it('lista z wcześniejszego zatwierdzenia się nie liczy, gdy miesiąc zatwierdziło potem poprzednie wydanie aplikacji', async () => {
    await zatwierdzIWyslij();
    tabele.expenses!.push(koszt(20, '599.92'));
    expect(await powody()).not.toBeNull();
    zatwierdzWBazie([{ rodzaj: 'zus_spoleczne', kwota_gr: 120_000 }, { rodzaj: 'zdrowotna', kwota_gr: 49_835 }]);
    expect(await powody()).toBeNull();
  });

  it('nieczytelna lista prosi o ponowne zatwierdzenie, które zapisuje nową', async () => {
    await zatwierdzIWyslij();
    tabele.biuro_miesiace![0]!.zatwierdzone_dokumenty = { koszty: 'zła' };
    await otworz();
    expect(sekcja().textContent).toContain('Nie wiemy, jakie dokumenty były w tym miesiącu przy zatwierdzeniu');
    await kliknij(przycisk());
    expect(await powody()).toBeNull();
  });
});

describe('odczyty', () => {
  it.each([['expenses', 'Nie udało się odczytać kosztów.'], ['invoices', 'Nie udało się odczytać faktur sprzedaży.']])('nieudany odczyt %s to „nie udało się sprawdzić”, a nie „nic nie doszło”', async (tabela, komunikat) => {
    await zatwierdzIWyslij();
    pada = [tabela];
    await otworz();
    const powod = `Nie udało się sprawdzić, czy po zatwierdzeniu doszły dokumenty. ${komunikat}`;
    expect(sekcja().textContent).toContain(powod);
    expect(przycisk()!.disabled).toBe(true);
    expect((await czytajStanyKlientow(m.baza as never, [wiersz()], MIESIAC, new Date()))[T]).toMatchObject({ stan: 'nieznany' });
    const plan = await podsumujWysylkeAction({ miesiac: MIESIAC });
    expect(plan).toMatchObject({ success: true, podsumowanie: { juzWyslane: 0, pominieci: [{ powod: expect.stringContaining(powod) }] } });
  });

  it('stan firmy na „Dziś” ma stałą liczbę odczytów, bez dodatkowych od Z-149', async () => {
    await zatwierdzIWyslij();
    odczyty = [];
    await czytajStanyKlientow(m.baza as never, [wiersz()], MIESIAC, new Date());
    expect(odczyty.length).toBe(ODCZYTOW_NA_FIRME + ODCZYTOW_NA_LISTE);
    expect(odczyty.filter((t) => t === 'biuro_kontrole_jpk')).toHaveLength(1);
    // Bez kwot biura dokumentów się nie porównuje, a czyta się je tyle samo razy.
    const dokumentow = () => odczyty.filter((t) => ['expenses', 'invoices', 'expense_ksef_copies'].includes(t)).sort();
    const zPorownaniem = dokumentow();
    [tabele.biuro_kwoty_wpisane, odczyty] = [[], []];
    await czytajStanyKlientow(m.baza as never, [wiersz()], MIESIAC, new Date());
    expect(dokumentow()).toEqual(zPorownaniem);
  });
});

/** 16 zmierzone na kodzie sprzed Z-149 tym samym testem i ostatnia kontrola JPK (Z-167). */
const ODCZYTOW_NA_FIRME = 17;
/** Zapisy starszych miesięcy i kwoty biura po jednej pustej stronie, powiązania strona z wierszem i pusta (Z-174): raz na całą listę, a nie na firmę. */
const ODCZYTOW_NA_LISTE = 4;
