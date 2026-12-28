import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import type { Podsumowanie } from '@/lib/biuro/wysylka';
import { PARAMETRY } from '@/lib/ksiegowosc/parametry';
import { ActionAuthError } from '@/lib/supabase/auth-context';

import { fakePostgrest } from '../helpers/fake-postgrest';
import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';
import { id, kontrola, powiazanie, SKLADKI, wyliczenie, zapis } from './helpers/miesiac-klienta';

/**
 * Z-054: wysłanie kwot klientom od wierszy bazy do wyniku akcji. Atrapą jest baza (z regułami `biuro_wyslij_kwoty`
 * i `app_notification_publish`), wynik modułu księgowości, i sesja; akcje, plan i powiadomienia są prawdziwe. Reguły samej bazy sprawdza `tests/rls-biuro-wysylka.test.ts`.
 */

const m = vi.hoisted(() => ({ flaga: true, baza: null as unknown, sesja: vi.fn(), tenMiesiac: vi.fn(), revalidate: vi.fn(), modul: true }));

vi.mock('next/navigation', () => ({ notFound: () => undefined }));
vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }));
vi.mock('@sentry/nextjs', () => ({ captureException: () => {} }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => m.flaga, getGlobalFlagForExecution: async () => m.flaga }));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({ ...(await orig<object>()), czytajTenMiesiac: m.tenMiesiac }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: m.modul }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.baza, createClientForOrg: async () => m.baza }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.baza }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: m.sesja }));

const { czytajMiesiacDoWysylki } = await import('@/lib/biuro/miesiac-klienta-dane');
const { sprzedazDoSprawdzenia } = await import('@/lib/biuro/wyjatki');
const { podsumujWysylkeAction, wyslijKwotyAction } = await import('@/app/actions/biuro-wysylka');

const [BIURO, POPRZEDNIE_BIURO] = [id(901), id(902)];
const MIESIAC = '2026-11';
const CZAS = '2026-12-05T10:00:00+00:00';
const [A, B, C, SPOLKA] = [id(1), id(2), id(3), id(4)];
const NAZWY: Record<string, string> = { [A]: 'Firma A', [B]: 'Firma B', [C]: 'Firma C', [SPOLKA]: 'Spółka D' };

let tabele: MemoryTables;
/** Firmy zalogowanego w biurze (z aktywnym membership). */
let klienci: string[];
/** `moje_biura`: puste dla klienta i każdego, kto nie pracuje w biurze. */
let biura: string[];
let bezDostepu: number | null;
/** Dla tych firm zapis powiadomienia pada. */
let padaPowiadomienie: Set<string>;
/** Firmy, w których są tylko pracownicy biura (`biuro_firmy_z_odbiorca`, 00273). */
let bezOdbiorcy: Set<string>;
let padaRpc: Set<string>;
/** Pada tylko odczyt wersji wysłanych wcześniej (`czyPoprawka`). */
let padaWczesniejsza: boolean;
/** Raz, tuż przed wysłaniem w bazie: tu test zmienia coś między planem a wysłaniem. */
let przedWyslaniem: (() => void) | null;

const kwoty = () => tabele.biuro_kwoty!;
const wpisy = () => tabele.app_notifications!.map((w) => [w.tenant_id, w.object_key]);
const wyslaneWersje = () => kwoty().filter((k) => k.wyslano_o !== null && k.rodzaj === 'zdrowotna').map((k) => [k.tenant_id, k.wersja]);
const wywolania = vi.fn();

/** Zatwierdzenie jak w `biuro_zatwierdz_miesiac`: nowa wersja, która czeka na wysłanie. */
function zatwierdz(firma: string, { biuro = BIURO, spoleczne = 42_086, zdrowotna = 49_835 }: { biuro?: string; spoleczne?: number; zdrowotna?: number } = {}) {
  const wersja = Math.max(0, ...kwoty().filter((k) => k.tenant_id === firma).map((k) => k.wersja as number)) + 1;
  const miesiac = tabele.biuro_miesiace!.find((w) => w.tenant_id === firma);
  const pola = { biuro_id: biuro, zatwierdzono_o: CZAS, zatwierdzil: null, kwoty_wyslano_o: null };
  if (miesiac) Object.assign(miesiac, pola);
  else tabele.biuro_miesiace!.push({ ...zapis(), id: `m-${firma}`, tenant_id: firma, ...pola });
  for (const [rodzaj, kwota_gr] of [['zus_spoleczne', spoleczne], ['zdrowotna', zdrowotna]] as const) {
    kwoty().push({
      id: `${firma}-${wersja}-${rodzaj}`, biuro_id: biuro, tenant_id: firma, miesiac: '2026-11-01', wersja, rodzaj, kwota_gr, termin: '2026-12-21',
      zatwierdzil: null, zatwierdzono_o: CZAS, wyslano_o: null, zaplacono_o: null, zaplacil: null,
    });
  }
}

const stan = (firma: string): BiuroStanMiesiacaRow => {
  const w = tabele.biuro_miesiace!.find((x) => x.tenant_id === firma);
  return {
    tenant_id: firma, nazwa: NAZWY[firma]!, nip: '1234567890', rodzaj: firma === SPOLKA ? 'spolka' : 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null,
    starsze_pytania: 0, najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null,
    dokumenty_komplet_o: null, dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: (w?.zatwierdzono_o ?? null) as string | null,
    zatwierdzil: null, kwoty_wyslano_o: (w?.kwoty_wyslano_o ?? null) as string | null,
  };
};

/** Reguły `biuro_wyslij_kwoty` (00245): ostatnia wersja tego biura, raz wysłana zostaje z pierwszą datą. */
function wyslijWBazie(firmy: string[]) {
  return firmy.map((firma) => {
    if (!klienci.includes(firma)) return { tenant_id: firma, wynik: 'brak_dostepu' };
    const wersja = Math.max(0, ...kwoty().filter((k) => k.tenant_id === firma).map((k) => k.wersja as number));
    const ostatnia = kwoty().filter((k) => k.tenant_id === firma && k.wersja === wersja);
    if (!stan(firma).zatwierdzono_o || !ostatnia.some((k) => k.biuro_id === BIURO)) return { tenant_id: firma, wynik: 'niezatwierdzony' };
    for (const k of ostatnia) k.wyslano_o ??= CZAS;
    tabele.biuro_miesiace!.find((w) => w.tenant_id === firma)!.kwoty_wyslano_o ??= CZAS;
    return { tenant_id: firma, wynik: 'wyslano' };
  });
}

/** Wiersze `biuro_osoby` (00300); zalogowana jest osoba 2. */
let osoby: Row[] = [];
const prowadza = (moje: string[], cudze: string[]): Row[] =>
  [[2, moje], [5, cudze]].map(([nr, firmy]) => ({ biuro_id: BIURO, user_id: id(nr as number), nazwa: `Osoba ${nr}`, rola: 'pracownik', ja: nr === 2, widok: null, firmy }));

function rpc(nazwa: string, a: Row) {
  wywolania(nazwa, a);
  if (padaRpc.has(nazwa)) return Promise.resolve({ data: null, error: { message: 'awaria' } });
  const wynik = (data: unknown) => Promise.resolve({ data, error: null });
  if (nazwa === 'moje_biura') return wynik(biura);
  if (nazwa === 'moi_klienci_biura') {
    return memoryClient({ w: klienci.map((tenant_id) => ({ tenant_id, biuro_id: BIURO, rodzaj: stan(tenant_id).rodzaj })) }).from('w').select();
  }
  if (nazwa === 'biuro_stan_miesiaca') return wynik(klienci.map(stan));
  if (nazwa === 'biuro_klienci_bez_dostepu') return wynik(bezDostepu);
  if (nazwa === 'biuro_osoby') return wynik(osoby);
  if (nazwa === 'biuro_klienta') return wynik([{ biuro_id: BIURO, nazwa: 'Wzorcowe', logo_storage_key: null }]);
  if (nazwa === 'biuro_wyslij_kwoty') {
    przedWyslaniem?.();
    przedWyslaniem = null;
    return wynik(wyslijWBazie(a.p_tenants as string[]));
  }
  if (nazwa === 'biuro_firmy_z_odbiorca') return wynik((a.p_tenants as string[]).filter((f) => !bezOdbiorcy.has(f)));
  if (nazwa === 'app_notification_publish') {
    const firma = a.p_tenant_id as string;
    if (padaPowiadomienie.has(firma)) return Promise.resolve({ data: null, error: { message: 'awaria' } });
    if (bezOdbiorcy.has(firma) || wpisy().some(([f, klucz]) => f === firma && klucz === a.p_object_key)) return wynik(0);
    tabele.app_notifications!.push({ id: `p-${tabele.app_notifications!.length}`, tenant_id: firma, kind: a.p_kind, object_key: a.p_object_key, title: a.p_title, body: a.p_body });
    return wynik(1);
  }
  throw new Error(`nieznana funkcja ${nazwa}`);
}

/** Zapytanie, które kończy się błędem bazy bez względu na dalsze warunki. */
const padnij = (): unknown => {
  const q: unknown = new Proxy({}, { get: (_c, k) => (k === 'then' ? (tak: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak) : () => q) });
  return q;
};
const podsumuj = async (miesiac = MIESIAC) => {
  const wynik = await podsumujWysylkeAction({ miesiac });
  if (!wynik.success) throw new Error(wynik.error);
  return wynik.podsumowanie;
};
const wyslij = (skrot: string, miesiac = MIESIAC) => wyslijKwotyAction({ miesiac, skrot });
const nazwy = (p: Podsumowanie) => p.doWyslania.map((f) => f.nazwa);
const ileRazy = (nazwa: string) => wywolania.mock.calls.filter(([n]) => n === nazwa).length;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  m.flaga = true;
  m.modul = true;
  tabele = { biuro_miesiace: [], biuro_kwoty: [], app_notifications: [], users: [], biuro_klienci: [A, B, C].map((firma) => powiazanie(BIURO, firma)) };
  klienci = [A, B, C, SPOLKA];
  biura = [BIURO];
  bezDostepu = 0;
  osoby = [];
  padaPowiadomienie = new Set();
  bezOdbiorcy = new Set();
  padaRpc = new Set();
  padaWczesniejsza = false;
  przedWyslaniem = null;
  wywolania.mockReset();
  m.revalidate.mockReset();
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: id(2) } }, error: null }) },
    rpc,
    // Świeży klient na każde pytanie, bo testy podmieniają `tabele`.
    from: (tabela: string) => {
      const q = memoryClient(tabele, { maxRows: 1000 }).from(tabela) as unknown as Record<string, unknown>;
      q.returns = () => q;
      const lt = q.lt as (kolumna: string, wartosc: unknown) => unknown;
      q.lt = (kolumna: string, wartosc: unknown) => (padaWczesniejsza ? padnij() : lt(kolumna, wartosc));
      return q;
    },
  };
  m.sesja.mockReset().mockImplementation(async () => ({ supabase: m.baza, user: { id: id(2), email: null } }));
  m.tenMiesiac.mockReset().mockResolvedValue(wyliczenie());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('wysyłka', () => {
  it('z trzech firm wysyła dwie zatwierdzone i mówi o trzeciej', async () => {
    zatwierdz(A);
    zatwierdz(B);
    const p = await podsumuj();
    expect(p).toMatchObject({
      doWyslania: [{ nazwa: 'Firma A' }, { nazwa: 'Firma B' }], juzWyslane: 0, bezPowiadomienia: [], bezDostepu: 0, spolki: 1,
      pominieci: [{ powod: 'Miesiąc nie jest zatwierdzony.', firmy: ['Firma C'] }],
    });
    // Podsumowanie niczego nie wysyła.
    expect([ileRazy('biuro_wyslij_kwoty'), ileRazy('app_notification_publish')]).toEqual([0, 0]);
    expect(await wyslij(p.skrot)).toEqual({
      success: true, wyslane: [{ tenantId: A, nazwa: 'Firma A' }, { tenantId: B, nazwa: 'Firma B' }], niewyslane: [], bezKonta: [], bezPowiadomienia: [], ponowione: 0,
    });
    expect(wywolania).toHaveBeenCalledWith('biuro_wyslij_kwoty', { p_tenants: [A, B], p_miesiac: '2026-11-01' });
    expect(wyslaneWersje()).toEqual([[A, 1], [B, 1]]);
    expect(wpisy()).toEqual([[A, '2026-11:1'], [B, '2026-11:1']]);
    expect(m.revalidate).toHaveBeenCalledWith('/biuro/klienci');
  });

  it('dwa kliknięcia naraz: jedno wysłanie wersji i jedno powiadomienie na firmę', async () => {
    zatwierdz(A);
    zatwierdz(B);
    const { skrot } = await podsumuj();
    const wyniki = await Promise.all([wyslij(skrot), wyslij(skrot)]);
    // Drugie kliknięcie trafia przed zapisem pierwszego (wysłane bez zmian) albo po nim (lista już inna).
    for (const w of wyniki) expect(w.success || w.error.startsWith('Lista się zmieniła')).toBe(true);
    expect(wyniki.some((w) => w.success)).toBe(true);
    expect(wyslaneWersje()).toEqual([[A, 1], [B, 1]]);
    expect(wpisy()).toEqual([[A, '2026-11:1'], [B, '2026-11:1']]);
  });

  it('ponowienie z tym samym potwierdzeniem niczego nie wysyła i mówi, że kwoty już poszły', async () => {
    zatwierdz(A);
    const { skrot } = await podsumuj();
    await wyslij(skrot);
    wywolania.mockClear();
    expect(await wyslij(skrot)).toMatchObject({ success: false, error: expect.stringContaining('Lista się zmieniła'), podsumowanie: { doWyslania: [], juzWyslane: 1, bezPowiadomienia: [] } });
    expect([ileRazy('biuro_wyslij_kwoty'), ileRazy('app_notification_publish')]).toEqual([0, 0]);
  });

  it('nowa wersja po poprawce czeka na ponowne wysłanie i daje jedno nowe powiadomienie', async () => {
    zatwierdz(A);
    await wyslij((await podsumuj()).skrot);
    expect((await podsumuj()).doWyslania).toEqual([]);

    m.tenMiesiac.mockResolvedValue(wyliczenie([SKLADKI[0], { ...SKLADKI[1], kwotaGr: 60_000 }]));
    const zmienione = 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone. Sprawdź je i zatwierdź ponownie. Klient widzi kwoty wysłane wcześniej.';
    expect((await podsumuj()).pominieci).toContainEqual({ powod: zmienione, firmy: ['Firma A'] });

    zatwierdz(A, { zdrowotna: 60_000 });
    const poprawka = await podsumuj();
    expect(poprawka).toMatchObject({ doWyslania: [{ nazwa: 'Firma A', poprawka: true }], juzWyslane: 0 });
    expect(await wyslij(poprawka.skrot)).toMatchObject({ success: true, bezPowiadomienia: [] });
    expect(wyslaneWersje()).toEqual([[A, 1], [A, 2]]);
    expect(wpisy()).toEqual([[A, '2026-11:1'], [A, '2026-11:2']]);
  });

  it('błąd powiadomienia zostawia kwoty wysłane, a następne kliknięcie ponawia samo powiadomienie', async () => {
    zatwierdz(A);
    zatwierdz(B);
    padaPowiadomienie.add(B);
    expect(await wyslij((await podsumuj()).skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A }, { tenantId: B }], bezPowiadomienia: [{ tenantId: B, nazwa: 'Firma B' }] });
    expect(wyslaneWersje()).toEqual([[A, 1], [B, 1]]);

    padaPowiadomienie.clear();
    const p = await podsumuj();
    expect(p).toMatchObject({ doWyslania: [], juzWyslane: 2, bezPowiadomienia: ['Firma B'] });
    wywolania.mockClear();
    expect(await wyslij(p.skrot)).toEqual({ success: true, wyslane: [], niewyslane: [], bezKonta: [], bezPowiadomienia: [], ponowione: 1 });
    expect(ileRazy('biuro_wyslij_kwoty')).toBe(0);
    expect(wpisy()).toEqual([[A, '2026-11:1'], [B, '2026-11:1']]);
    expect((await podsumuj()).bezPowiadomienia).toEqual([]);
  });

  it('firma bez nikogo spoza biura nie jest zaległa, a awaria odczytu odbiorców nie udaje braku zaległości (Z-109)', async () => {
    zatwierdz(A);
    zatwierdz(B);
    padaPowiadomienie = new Set([A, B]);
    await wyslij((await podsumuj()).skrot);
    bezOdbiorcy.add(A);
    expect(await podsumuj()).toMatchObject({ juzWyslane: 2, bezPowiadomienia: ['Firma B'] });
    padaRpc.add('biuro_firmy_z_odbiorca');
    expect(await podsumujWysylkeAction({ miesiac: MIESIAC })).toMatchObject({ success: false });
  });
});

describe('co idzie i czy ktoś to zobaczy (Z-145)', () => {
  it('trzy firmy, w dwóch klient nie ma konta: widać to przed wysłaniem, a wynik liczy je osobno; po założeniu konta czeka zaległe powiadomienie', async () => {
    for (const firma of [A, B, C]) zatwierdz(firma);
    bezOdbiorcy = new Set([B, C]);
    // Także nieudany zapis u firmy bez konta nie jest zaległością: nie ma komu go ponowić.
    padaPowiadomienie.add(C);
    const p = await podsumuj();
    expect(p.doWyslania.map((f) => [f.nazwa, f.maKonto])).toEqual([['Firma A', true], ['Firma B', false], ['Firma C', false]]);
    expect(await wyslij(p.skrot)).toMatchObject({
      success: true, wyslane: [{ tenantId: A }, { tenantId: B }, { tenantId: C }],
      bezKonta: [{ tenantId: B, nazwa: 'Firma B' }, { tenantId: C, nazwa: 'Firma C' }], bezPowiadomienia: [],
    });
    expect(wpisy()).toEqual([[A, '2026-11:1']]);
    expect(await podsumuj()).toMatchObject({ doWyslania: [], juzWyslane: 3, bezPowiadomienia: [] });

    bezOdbiorcy.delete(B);
    const zalegle = await podsumuj();
    expect(zalegle.bezPowiadomienia).toEqual(['Firma B']);
    expect(await wyslij(zalegle.skrot)).toMatchObject({ success: true, wyslane: [], bezKonta: [], ponowione: 1 });
    expect(wpisy()).toEqual([[A, '2026-11:1'], [B, '2026-11:1']]);
  });

  it('nieudane sprawdzenie kont: podsumowanie mówi, że się nie udało, i nic nie wychodzi', async () => {
    zatwierdz(A);
    const { skrot } = await podsumuj();
    padaRpc.add('biuro_firmy_z_odbiorca');
    expect(await podsumujWysylkeAction({ miesiac: MIESIAC })).toEqual({ success: false, error: 'Nie udało się przygotować podsumowania. Spróbuj ponownie za chwilę.' });
    expect(await wyslij(skrot)).toMatchObject({ success: false });
    expect([wyslaneWersje(), wpisy()]).toEqual([[], []]);
  });

  it('obie składki z terminem; „termin minął” dopiero dzień po nim, według dnia w Polsce', async () => {
    m.tenMiesiac.mockResolvedValue(wyliczenie([{ ...SKLADKI[0], kwotaGr: 120_000, spoleczneBezFpGr: 120_000 }, SKLADKI[1]]));
    zatwierdz(A, { spoleczne: 120_000 });
    const skladki = (poTerminie: boolean) => [
      { rodzaj: 'zus_spoleczne', kwotaGr: 120_000, termin: '2026-12-21', poTerminie },
      { rodzaj: 'zdrowotna', kwotaGr: 49_835, termin: '2026-12-21', poTerminie },
    ];
    const wDniu = async (chwila: string) => {
      vi.setSystemTime(new Date(chwila));
      return (await podsumuj()).doWyslania[0]!.skladki;
    };
    expect(await wDniu('2026-12-21T22:59:00Z')).toEqual(skladki(false)); // 23:59 w Warszawie
    expect(await wDniu('2026-12-21T23:00:00Z')).toEqual(skladki(true)); // 22 grudnia, 0:00
  });

  /** Wersje po kolei: zdrowotna w groszach i czy ją wysłano, zanim zatwierdzono następną. Ostatnia idzie teraz. */
  it.each<[string, [number, 'wysłana' | 'zatwierdzona'][], boolean]>([
    ['pierwsza wersja', [[49_835, 'zatwierdzona']], false],
    ['wersja 2, a pierwsza nigdy nie wyszła', [[60_000, 'zatwierdzona'], [49_835, 'zatwierdzona']], false],
    ['druga wysłana wersja', [[60_000, 'wysłana'], [49_835, 'zatwierdzona']], true],
    ['wersja 3 po wysłanej pierwszej', [[60_000, 'wysłana'], [70_000, 'zatwierdzona'], [49_835, 'zatwierdzona']], true],
    // Biuro zmieniło kwotę i wróciło do tej, którą klient już ma: dla niego nic się nie zmieniło.
    ['te same kwoty co wysłane wcześniej', [[49_835, 'wysłana'], [70_000, 'zatwierdzona'], [49_835, 'zatwierdzona']], false],
  ])('poprawka, %s: okno i dzwonek mówią to samo', async (_opis, wersje, poprawka) => {
    for (const [zdrowotna, stanWersji] of wersje) {
      zatwierdz(A, { zdrowotna });
      if (stanWersji === 'wysłana') wyslijWBazie([A]);
    }
    const p = await podsumuj();
    expect(p.doWyslania.map((f) => f.poprawka)).toEqual([poprawka]);
    // Także wtedy, gdy powiadomienie poszło dopiero za drugim razem.
    padaPowiadomienie.add(A);
    expect(await wyslij(p.skrot)).toMatchObject({ success: true, bezPowiadomienia: [{ tenantId: A }] });
    padaPowiadomienie.clear();
    expect(await wyslij((await podsumuj()).skrot)).toMatchObject({ success: true, ponowione: 1 });
    expect(tabele.app_notifications!.map((w) => w.title)).toEqual([`Biuro Wzorcowe: ${poprawka ? 'poprawione kwoty' : 'kwoty do zapłaty'} za listopad`]);
  });
});

describe('nie wiadomo, co klient dostał wcześniej (Z-145)', () => {
  beforeEach(() => {
    zatwierdz(A, { zdrowotna: 60_000 });
    wyslijWBazie([A]);
    zatwierdz(A);
  });

  it('przed wysłaniem: firma czeka z powodem i nic nie wychodzi', async () => {
    const { skrot } = await podsumuj();
    padaWczesniejsza = true;
    expect(await podsumuj()).toMatchObject({
      doWyslania: [], pominieci: expect.arrayContaining([{ powod: 'Nie udało się sprawdzić, jakie kwoty klient dostał wcześniej. Spróbuj ponownie za chwilę.', firmy: ['Firma A'] }]),
    });
    expect(await wyslij(skrot)).toMatchObject({ success: false });
    expect(wyslaneWersje()).toEqual([[A, 1]]);
  });

  it('po wysłaniu: wpisu nie ma, a następne kliknięcie dodaje go jako poprawkę', async () => {
    const { skrot } = await podsumuj();
    przedWyslaniem = () => void (padaWczesniejsza = true);
    expect(await wyslij(skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A }], bezPowiadomienia: [{ tenantId: A }] });
    expect(wpisy()).toEqual([]);
    padaWczesniejsza = false;
    expect(await wyslij((await podsumuj()).skrot)).toMatchObject({ success: true, ponowione: 1 });
    expect(tabele.app_notifications!.map((w) => w.title)).toEqual(['Biuro Wzorcowe: poprawione kwoty za listopad']);
  });
});

describe('kto nie dostanie kwot', () => {
  it('zaliczka cofnięta w tej samej chwili, w której miesiąc się zatwierdził: kwoty nie wychodzą, także z wcześniejszego podsumowania (Z-147)', async () => {
    // 30 000 zł przychodu i zamówienie za 40 000 zł: razem ponad progiem 60 000 zł, więc od zaliczki zależy kwota zdrowotnej.
    tabele.invoices = [{
      id: id(11), tenant_id: A, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', internal_number: 'ZAL/1', ksef_number: '1', issue_date: '2026-05-10', sale_date: '2026-05-10',
      net_total: 40_000, gross_total: 49_200, invoice_kind: 'advance', invoice_type: 'ZAL', advance_invoice_ids: null, parent_invoice_id: null, correction_cause: null, currency: 'PLN',
      buyer_data: { nip: '1234567890' }, origin: null, fa3_data: { advanceEnvelope: { totalContractAmount: 49_200 } }, created_at: '2026-05-10T10:00:00Z',
    }];
    klienci = [A];
    zatwierdz(A);
    const odczyt = await czytajMiesiacDoWysylki(A, MIESIAC);
    const [doSprawdzenia] = odczyt.ok ? sprzedazDoSprawdzenia(odczyt.dane) : [];
    expect(doSprawdzenia!.klucz).toMatch(/^zaliczka:/);
    const miesiac = tabele.biuro_miesiace![0]!;
    miesiac.sprawdzone_wyjatki = [doSprawdzenia!.klucz];
    const { skrot, doWyslania } = await podsumuj();
    expect(doWyslania).toHaveLength(1);

    miesiac.sprawdzone_wyjatki = [];
    expect(await podsumuj()).toMatchObject({ doWyslania: [], pominieci: [{ powod: expect.stringContaining('nie wiemy, czy zatwierdzone są nadal aktualne'), firmy: ['Firma A'] }] });
    expect((await wyslij(skrot)).success).toBe(false);
    expect(ileRazy('biuro_wyslij_kwoty')).toBe(0);
  });

  it('kwoty poprzedniego biura, zmienione dane, brak wyliczenia i awaria odczytu mają osobne powody', async () => {
    zatwierdz(A, { biuro: POPRZEDNIE_BIURO });
    zatwierdz(B, { zdrowotna: 1 });
    zatwierdz(C);
    m.tenMiesiac.mockImplementation(async (_klient: unknown, firma: string) => (firma === C ? { ok: false, braki: ['x'], rozliczenia: [], zaplatyReczne: [] } : wyliczenie()));
    expect(await podsumuj()).toMatchObject({
      doWyslania: [],
      pominieci: [
        { powod: 'Te kwoty zatwierdziło poprzednie biuro. Sprawdź je i zatwierdź ponownie.', firmy: ['Firma A'] },
        { powod: 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone. Sprawdź je i zatwierdź ponownie.', firmy: ['Firma B'] },
        { powod: 'Teraz nie mamy obu kwot, więc nie wiemy, czy zatwierdzone są nadal aktualne.', firmy: ['Firma C'] },
      ],
    });
  });

  it('nieudany odczyt danych do wyliczenia: obie kwoty biura wychodzą, bo od niego nie zależą, a kwota programu czeka i to nie jest „zmiana” (Z-133)', async () => {
    zatwierdz(A);
    zatwierdz(B);
    tabele.biuro_kwoty_wpisane = [['zus_spoleczne', 42_086], ['zdrowotna', 49_835]].map(([rodzaj, kwota_gr]): Row => ({
      id: `w-${rodzaj}`, biuro_id: BIURO, tenant_id: A, miesiac: '2026-11-01', rodzaj, kwota_gr, wpisal: null, wpisano_o: CZAS, wycofano_o: null,
    }));
    m.tenMiesiac.mockResolvedValue({ ok: false, braki: ['Nie udało się odczytać rozliczeń.'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true });
    const plan = await podsumuj();
    expect(nazwy(plan)).toEqual(['Firma A']);
    expect(plan.pominieci).toContainEqual({ powod: 'Teraz nie mamy obu kwot, więc nie wiemy, czy zatwierdzone są nadal aktualne.', firmy: ['Firma B'] });
  });

  it('moduł wyłączony po zatwierdzeniu: obie kwoty z programu biura wychodzą, a firma z kwotą programu czeka (Z-133)', async () => {
    zatwierdz(A);
    zatwierdz(B);
    const wpisana = (tenant_id: string, rodzaj: string, kwota_gr: number): Row => ({
      id: `w-${tenant_id}-${rodzaj}`, biuro_id: BIURO, tenant_id, miesiac: '2026-11-01', rodzaj, kwota_gr, wpisal: null, wpisano_o: CZAS, wycofano_o: null,
    });
    tabele.biuro_kwoty_wpisane = [wpisana(A, 'zus_spoleczne', 42_086), wpisana(A, 'zdrowotna', 49_835), wpisana(B, 'zdrowotna', 49_835)];
    m.modul = false;
    const plan = await podsumuj();
    expect(nazwy(plan)).toEqual(['Firma A']);
    expect(plan.pominieci).toContainEqual({ powod: 'Teraz nie mamy obu kwot, więc nie wiemy, czy zatwierdzone są nadal aktualne.', firmy: ['Firma B'] });
    expect(await wyslij(plan.skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A }] });
    expect(m.tenMiesiac).not.toHaveBeenCalled();
  });

  it('nieczytelny zapis kwot to „nie udało się sprawdzić”, a nie zgoda na wysłanie', async () => {
    zatwierdz(A);
    kwoty()[0]!.kwota_gr = 'zły';
    expect((await podsumuj()).pominieci[0]).toEqual({ powod: expect.stringContaining('Nie udało się sprawdzić'), firmy: ['Firma A'] });
  });

  it('wyłączony moduł, obie kwoty biura: korekta bez przyczyny i odrzucona faktura nie wstrzymują wysłania (Z-136)', async () => {
    m.modul = false;
    zatwierdz(A);
    const wspolne = { tenant_id: A, direction: 'outgoing', issue_date: '2026-11-12', sale_date: null, currency: 'PLN', advance_invoice_ids: [], fa3_data: {}, origin: 'manual', correction_cause: null, created_at: '2026-11-12T10:00:00Z' };
    tabele.invoices = [
      { ...wspolne, id: 'f-1', internal_number: 'KOR/1', ksef_status: 'accepted', ksef_environment: 'test', invoice_kind: 'correction', invoice_type: 'KOR', net_total: '-50.05' },
      { ...wspolne, id: 'f-2', internal_number: 'FV/2', ksef_status: 'rejected', ksef_environment: null, invoice_kind: 'regular', invoice_type: 'VAT', net_total: '100.00' },
    ];
    tabele.biuro_kwoty_wpisane = ([['zus_spoleczne', 42_086], ['zdrowotna', 49_835]] as const).map(([rodzaj, kwota_gr]) => ({
      id: `w-${rodzaj}`, tenant_id: A, biuro_id: BIURO, miesiac: '2026-11-01', rodzaj, kwota_gr, wpisal: null, wpisano_o: CZAS, wycofano_o: null,
    }));
    const plan = await podsumuj();
    expect(nazwy(plan)).toEqual(['Firma A']);
    expect(await wyslij(plan.skrot)).toMatchObject({ success: true });
    expect(wyslaneWersje()).toHaveLength(1);
  });

  it('faktura odrzucona po zatwierdzeniu nie wstrzymuje kwoty zdrowotnej z programu biura, a po jej wycofaniu znów wstrzymuje (Z-136)', async () => {
    zatwierdz(A);
    tabele.invoices = [{
      id: 'f-1', tenant_id: A, direction: 'outgoing', issue_date: '2026-11-12', sale_date: null, currency: 'PLN', advance_invoice_ids: [], fa3_data: {},
      internal_number: 'FV/1', origin: 'manual', correction_cause: null, ksef_status: 'rejected', ksef_environment: null, invoice_kind: 'regular', invoice_type: 'VAT', net_total: '100.00',
    }];
    const wpisana = { id: 'w-1', tenant_id: A, biuro_id: BIURO, miesiac: '2026-11-01', rodzaj: 'zdrowotna', kwota_gr: 49_835, wpisal: null, wpisano_o: CZAS, wycofano_o: null as string | null };
    tabele.biuro_kwoty_wpisane = [wpisana];
    expect(nazwy(await podsumuj())).toEqual(['Firma A']);
    wpisana.wycofano_o = CZAS;
    expect((await podsumuj()).pominieci).toContainEqual({ powod: expect.stringContaining('doszła faktura sprzedaży do sprawdzenia'), firmy: ['Firma A'] });
  });

  it.each([
    ['faktura odrzucona przez KSeF', { ksef_status: 'rejected', ksef_environment: null, invoice_kind: 'regular', invoice_type: 'VAT', net_total: '100.00' }, 'nieprzyjeta:f-1:10000'],
  ])('%s po zatwierdzeniu wstrzymuje wysłanie, choć kwoty są te same, aż biuro ją sprawdzi', async (_opis, pola, klucz) => {
    zatwierdz(A);
    const { skrot } = await podsumuj();
    tabele.invoices = [{
      id: 'f-1', tenant_id: A, direction: 'outgoing', issue_date: '2026-11-12', sale_date: null, currency: 'PLN', advance_invoice_ids: [], fa3_data: {},
      internal_number: 'FV/1', origin: 'manual', correction_cause: null, ...pola,
    }];
    expect((await podsumuj()).pominieci).toContainEqual({ powod: expect.stringContaining('doszła faktura sprzedaży do sprawdzenia'), firmy: ['Firma A'] });
    expect(await wyslij(skrot)).toMatchObject({ success: false });
    expect(wyslaneWersje()).toEqual([]);
    tabele.biuro_miesiace![0]!.sprawdzone_wyjatki = [klucz];
    expect(nazwy(await podsumuj())).toEqual(['Firma A']);
  });

  it('błąd kontroli JPK nie wstrzymuje wysłania kwot (Z-167)', async () => {
    zatwierdz(A);
    tabele.biuro_kontrole_jpk = [{ ...kontrola({ tryb: 'dopasowanie', zgodnych: 2, bledow: 1 }), tenant_id: A }];
    const p = await podsumuj();
    expect(nazwy(p)).toEqual(['Firma A']);
    await wyslij(p.skrot);
    expect(wyslaneWersje()).toEqual([[A, 1]]);
  });

  it('poprawka zatwierdzona w trakcie układania planu: nic nie wychodzi, bo biuro potwierdziło inną wersję', async () => {
    zatwierdz(A);
    zatwierdz(B);
    const { skrot } = await podsumuj();
    // Firma A jest już odczytana, gdy ktoś zatwierdza jej nową wersję.
    m.sesja.mockImplementationOnce(async () => {
      // Klient sesji czyta `biuro_kwoty` dopiero po planie; firmy w planie czyta klient z ich nagłówkiem.
      const klient = m.baza as { from: (tabela: string) => unknown };
      const from = (tabela: string) => {
        if (kwoty().length === 4) zatwierdz(A, { zdrowotna: 60_000 });
        return klient.from(tabela);
      };
      return { supabase: { ...klient, from }, user: { id: id(2), email: null } };
    });
    expect(await wyslij(skrot)).toEqual({ success: false, error: expect.stringContaining('ktoś właśnie zatwierdził nowe kwoty') });
    expect([wyslaneWersje(), wpisy()]).toEqual([[], []]);
  });

  it('klienci bez dostępu są policzeni, a nieznana liczba to „nie wiadomo”', async () => {
    bezDostepu = 2;
    expect((await podsumuj()).bezDostepu).toBe(2);
    padaRpc.add('biuro_klienci_bez_dostepu');
    expect((await podsumuj()).bezDostepu).toBeNull();
  });

  it('dostęp odebrany albo zatwierdzenie cofnięte tuż przed wysłaniem: firma jest w wyniku z powodem', async () => {
    zatwierdz(A);
    zatwierdz(B);
    zatwierdz(C);
    const { skrot } = await podsumuj();
    przedWyslaniem = () => {
      klienci = [A, C];
      kwoty().filter((k) => k.tenant_id === C).forEach((k) => (k.biuro_id = POPRZEDNIE_BIURO));
    };
    expect(await wyslij(skrot)).toMatchObject({
      success: true, wyslane: [{ tenantId: A }],
      niewyslane: [{ nazwa: 'Firma B', powod: 'Nie masz już dostępu do tej firmy.' }, { nazwa: 'Firma C', powod: 'Zatwierdzenie zmieniło się tuż przed wysłaniem. Sprawdź miesiąc na stronie klienta.' }],
    });
    expect(wpisy()).toEqual([[A, '2026-11:1']]);
  });
});

describe('jeden klient ze swojej strony (Z-144)', () => {
  const podsumujJednego = async (tenantId: string) => {
    const wynik = await podsumujWysylkeAction({ miesiac: MIESIAC, tenantId });
    if (!wynik.success) throw new Error(wynik.error);
    return wynik.podsumowanie;
  };
  const wyslijJednemu = (tenantId: string, skrot: string) => wyslijKwotyAction({ miesiac: MIESIAC, tenantId, skrot });

  it('okno ma tylko tę firmę, wersję i wpis dostaje tylko ona, a inne zatwierdzone dalej czekają', async () => {
    for (const firma of [A, B]) zatwierdz(firma);
    const p = await podsumujJednego(A);
    expect(p).toMatchObject({ doWyslania: [{ nazwa: 'Firma A' }], pominieci: [], juzWyslane: 0, bezDostepu: 0, spolki: 0 });
    expect(await wyslijJednemu(A, p.skrot)).toMatchObject({ success: true, wyslane: [{ tenantId: A }], niewyslane: [] });
    expect([wyslaneWersje(), wpisy()]).toEqual([[[A, 1]], [[A, '2026-11:1']]]);
    // Strona klienta pokazuje po tym dzień wysłania, a tablica nową kropkę.
    expect(m.revalidate.mock.calls.flat().sort()).toEqual(['/biuro/klienci', `/biuro/klient/${A}`]);
    expect(await podsumuj()).toMatchObject({ doWyslania: [{ nazwa: 'Firma B' }], juzWyslane: 1 });
    // Drugie kliknięcie z tym samym oknem.
    expect(await wyslijJednemu(A, p.skrot)).toMatchObject({ success: false, podsumowanie: { doWyslania: [], juzWyslane: 1 } });
    expect([wyslaneWersje(), wpisy()]).toEqual([[[A, 1]], [[A, '2026-11:1']]]);
  });

  it('zaległe powiadomienie innego klienta czeka na listę', async () => {
    zatwierdz(B);
    padaPowiadomienie.add(B);
    await wyslij((await podsumuj()).skrot);
    padaPowiadomienie.clear();
    zatwierdz(A);
    const p = await podsumujJednego(A);
    expect(p.bezPowiadomienia).toEqual([]);
    expect(await wyslijJednemu(A, p.skrot)).toMatchObject({ success: true, ponowione: 0 });
    expect(wpisy()).toEqual([[A, '2026-11:1']]);
  });

  it.each<[string, () => void, string]>([
    ['niezatwierdzony', () => {}, 'Miesiąc nie jest zatwierdzony.'],
    ['do ponownego zatwierdzenia', () => zatwierdz(A, { zdrowotna: 60_000 }), 'Dane się zmieniły'],
    ['zatwierdzony przez poprzednie biuro', () => zatwierdz(A, { biuro: POPRZEDNIE_BIURO }), 'Te kwoty zatwierdziło poprzednie biuro.'],
    ['klient innego biura', () => { zatwierdz(A); klienci = [B]; }, 'Nie masz już dostępu do tej firmy.'],
  ])('miesiąc %s: powód jak na liście i nic nie wychodzi', async (_opis, ustaw, powod) => {
    zatwierdz(B);
    ustaw();
    const p = await podsumujJednego(A);
    expect(p).toMatchObject({ doWyslania: [], pominieci: [{ powod: expect.stringContaining(powod) }] });
    expect(await wyslijJednemu(A, p.skrot)).toMatchObject({ success: true, wyslane: [] });
    expect([wyslaneWersje(), wpisy()]).toEqual([[], []]);
  });

  it('zmieniony między otwarciem okna a wysłaniem: nic nie wychodzi, a okno dostaje nowe kwoty', async () => {
    zatwierdz(A);
    const { skrot } = await podsumujJednego(A);
    zatwierdz(A);
    expect(await wyslijJednemu(A, skrot)).toMatchObject({
      success: false, error: 'Coś się zmieniło, więc niczego teraz nie wysłano. Sprawdź jeszcze raz.', podsumowanie: { doWyslania: [{ nazwa: 'Firma A' }] },
    });
    expect([wyslaneWersje(), wpisy()]).toEqual([[], []]);
  });

  it('potwierdzenie jednego klienta nie wysyła innemu, a spółce i złemu identyfikatorowi nikt nic nie wysyła', async () => {
    for (const firma of [A, B]) zatwierdz(firma);
    const { skrot } = await podsumujJednego(A);
    expect(await wyslijJednemu(B, skrot)).toMatchObject({ success: false });
    expect(await wyslij(skrot)).toMatchObject({ success: false });
    expect(await podsumujJednego(SPOLKA)).toMatchObject({ doWyslania: [], spolki: 1 });
    expect(await podsumujWysylkeAction({ miesiac: MIESIAC, tenantId: 'firma' })).toMatchObject({ success: false });
    expect([wyslaneWersje(), wpisy()]).toEqual([[], []]);
  });

  it('awaria wysłania każe odświeżyć stronę, bo na niej stoi dzień wysłania', async () => {
    zatwierdz(A);
    const { skrot } = await podsumujJednego(A);
    padaRpc.add('biuro_wyslij_kwoty');
    expect(await wyslijJednemu(A, skrot)).toEqual({ success: false, error: 'Nie udało się potwierdzić wysłania. Odśwież stronę: gdy kwoty poszły, stoi na niej „Kwoty wysłane klientowi” z dzisiejszym dniem. Drugi raz się nie wyślą.' });
  });
});

describe('widok „Moi” (Z-180)', () => {
  const MOI = { miesiac: MIESIAC, widok: 'moi' as const };

  it('kwoty idą do moich i do klienta bez osoby, a klient innej osoby nic nie dostaje i nikt o nim nie czyta', async () => {
    for (const firma of [A, B, C]) zatwierdz(firma);
    osoby = prowadza([A], [B]);
    const p = await podsumujWysylkeAction(MOI);
    if (!p.success) throw new Error(p.error);
    expect(p.podsumowanie).toMatchObject({ doWyslania: [{ nazwa: 'Firma A' }, { nazwa: 'Firma C' }], pominieci: [] });
    expect(await wyslijKwotyAction({ ...MOI, skrot: p.podsumowanie.skrot })).toMatchObject({ success: true });
    expect(wyslaneWersje()).toEqual([[A, 1], [C, 1]]);
    expect(wpisy().map(([firma]) => firma)).toEqual([A, C]);
    // W „Wszyscy” została jeszcze firma B.
    expect(nazwy(await podsumuj())).toEqual(['Firma B']);
  });

  it('klient, którego ktoś wziął po otwarciu okna, wypada, a okno dostaje nową listę', async () => {
    zatwierdz(A);
    zatwierdz(C);
    osoby = prowadza([A], []);
    const p = await podsumujWysylkeAction(MOI);
    if (!p.success) throw new Error(p.error);
    osoby = prowadza([A], [C]);
    expect(await wyslijKwotyAction({ ...MOI, skrot: p.podsumowanie.skrot })).toMatchObject({ success: false, podsumowanie: { doWyslania: [{ nazwa: 'Firma A' }] } });
    expect(wyslaneWersje()).toEqual([]);
  });

  it('klient wzięty przez kogoś w trakcie układania planu wstrzymuje wysłanie, zaległe powiadomienie też', async () => {
    zatwierdz(A);
    zatwierdz(C);
    osoby = prowadza([A], []);
    const p = await podsumujWysylkeAction(MOI);
    if (!p.success) throw new Error(p.error);
    // Plan czyta osoby pierwszy raz, a tuż przed wysłaniem drugi: między nimi klienta bierze ktoś inny.
    let odczyt = 0;
    wywolania.mockImplementation((nazwa: string) => {
      if (nazwa === 'biuro_osoby' && ++odczyt === 2) osoby = prowadza([A], [C]);
    });
    expect(await wyslijKwotyAction({ ...MOI, skrot: p.podsumowanie.skrot })).toEqual({ success: false, error: expect.stringContaining('zmieniło się, kto prowadzi któregoś klienta') });
    expect(wyslaneWersje()).toEqual([]);

    padaPowiadomienie.add(C);
    await wyslij((await podsumuj()).skrot);
    padaPowiadomienie.clear();
    const zalegle = async () => {
      osoby = prowadza([A], []);
      odczyt = 0;
      const plan = await podsumujWysylkeAction(MOI);
      if (!plan.success) throw new Error(plan.error);
      expect(plan.podsumowanie.bezPowiadomienia).toEqual(['Firma C']);
      osoby = prowadza([A], []);
      odczyt = 0;
      return wyslijKwotyAction({ ...MOI, skrot: plan.podsumowanie.skrot });
    };
    expect(await zalegle()).toMatchObject({ success: false });
    expect(wpisy().map(([firma]) => firma)).toEqual([A]);
  });

  it('gdy nie wiadomo, kto kogo prowadzi, nic nie wychodzi', async () => {
    zatwierdz(A);
    padaRpc.add('biuro_osoby');
    expect(await podsumujWysylkeAction(MOI)).toMatchObject({ success: false });
    expect(await wyslijKwotyAction({ ...MOI, skrot: '0'.repeat(64) })).toMatchObject({ success: false });
    expect(ileRazy('biuro_wyslij_kwoty')).toBe(0);
    // „Wszyscy” od osób nie zależy.
    expect(nazwy(await podsumuj())).toEqual(['Firma A']);
  });
});

describe('odmowy', () => {
  beforeEach(() => zatwierdz(A));
  const bezWysylki = () => expect([wyslaneWersje(), wpisy()]).toEqual([[], []]);

  it('firma podana w żądaniu nie ma wpływu na listę', async () => {
    klienci = [B];
    const p = await podsumuj();
    const zFirma = { miesiac: MIESIAC, skrot: p.skrot, firmy: [A], tenantIds: [A] } as Parameters<typeof wyslijKwotyAction>[0];
    expect(await wyslijKwotyAction(zFirma)).toMatchObject({ success: true, wyslane: [], niewyslane: [] });
    bezWysylki();
  });

  it.each([
    ['wyłączony panel', () => void (m.flaga = false), 'Panel biura jest niedostępny. Odśwież stronę.'],
    ['osoba spoza biura (klient)', () => void (biura = []), 'Panel biura jest niedostępny. Odśwież stronę.'],
    ['awaria sprawdzenia dostępu', () => void padaRpc.add('moje_biura'), 'Nie udało się'],
    ['sesja bez 2FA', () => void m.sesja.mockRejectedValue(new ActionAuthError('Potwierdź logowanie')), 'Potwierdź logowanie'],
  ])('%s: ani podsumowania, ani wysłania', async (_opis, zmien, komunikat) => {
    const { skrot } = await podsumuj();
    zmien();
    for (const wynik of [await podsumujWysylkeAction({ miesiac: MIESIAC }), await wyslij(skrot)]) {
      expect(wynik).toMatchObject({ success: false, error: expect.stringContaining(komunikat) });
    }
    bezWysylki();
  });

  it('miesiąc, który trwa: odmowa z powodem, także gdy w bazie jest już zatwierdzony', async () => {
    vi.setSystemTime(new Date('2026-11-30T22:59:00Z')); // 23:59 w Warszawie, ostatnia minuta listopada
    const powod = { success: false, error: 'Kwoty wysyła się po zakończeniu miesiąca.' };
    expect([await podsumujWysylkeAction({ miesiac: MIESIAC }), await wyslij('0'.repeat(64))]).toEqual([powod, powod]);
    vi.setSystemTime(new Date('2026-11-30T23:00:00Z'));
    expect(nazwy(await podsumuj())).toEqual(['Firma A']);
    bezWysylki();
  });

  it.each(['2027-01', '2026-13', ''])('miesiąc „%s” (przyszły albo zły) nie przechodzi', async (miesiac) => {
    const { skrot } = await podsumuj();
    expect(await wyslij(skrot, miesiac)).toMatchObject({ success: false });
    bezWysylki();
  });

  it('awaria wysłania: komunikat każe sprawdzić, co poszło, i nikt nie dostaje powiadomienia', async () => {
    const { skrot } = await podsumuj();
    padaRpc.add('biuro_wyslij_kwoty');
    expect(await wyslij(skrot)).toMatchObject({ success: false, error: expect.stringContaining('zobaczysz, które kwoty już poszły') });
    bezWysylki();
  });
});

/** Z-076: wyjątku „korekta bez przyczyny” już nie ma. Kwoty liczy tu prawdziwy moduł, więc widać, co zatrzymuje wysłanie zamiast niego. */
describe('korekta bez przyczyny przy prawdziwym wyliczeniu składek (Z-076)', () => {
  const z2026 = PARAMETRY[2026]!;
  beforeEach(async () => {
    const p = structuredClone(z2026);
    for (const sekcja of Object.values(p)) if (typeof sekcja === 'object') sekcja.sprawdzila = { kto: 'test', data: '2026-12-01' };
    (PARAMETRY as Record<number, unknown>)[2026] = p;
    const { czytajTenMiesiac } = await vi.importActual<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>('@/lib/ksiegowosc/ten-miesiac-dane');
    m.tenMiesiac.mockImplementation((_klient: unknown, ...reszta: [string, string, object]) => {
      const baza = fakePostgrest({ recurring_invoices: [], tax_settlements: [], ledger_manual_entries: [], expenses: [], zaliczki_wykonanie: [], sprzedaz_majatku: [], invoice_line_items: [], ...tabele } as never) as unknown as { from(t: string): { or(f: string): unknown; lte: unknown } };
      const from = (t: string) => {
        const q = baza.from(t);
        q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
        return q;
      };
      return czytajTenMiesiac({ from } as never, ...reszta);
    });
    tabele.tax_profiles = [{
      id: 'p1', tenant_id: A, valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 850, zus_etap: 'preferencyjny', zus_od: '2026-01-01', chorobowe: false, nrs_zus: null, najem: false,
      zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: 'bez_tytulow_i_zwolnien',
    }];
    // Kwoty składek moduł pokazuje tylko pracownikowi biura, które prowadzi firmę.
    tabele.biuro_pracownicy = [{ id: 'bp-1', biuro_id: BIURO, user_id: id(2) }];
    tabele.memberships = [{ id: 'mb-1', organization_id: A, user_id: id(2), status: 'active' }];
    tabele.odpowiedzi_ksiegowe = [];
    tabele.invoices = [FAKTURA];
  });
  afterEach(() => void ((PARAMETRY as Record<number, unknown>)[2026] = z2026));

  const FAKTURA: Row = {
    id: 'fv-1', tenant_id: A, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', internal_number: 'FV/1', ksef_number: 'N-1', issue_date: '2026-10-15', sale_date: '2026-10-15',
    net_total: 5000, vat_total: 1150, gross_total: 6150, invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: [], parent_invoice_id: null, correction_cause: null, currency: 'PLN',
    buyer_data: { nip: '5252241585', name: 'Nabywca' }, origin: null, fa3_data: {}, special_data: null, recurring_invoice_id: null, recurring_period: null, created_at: '2026-10-15T10:00:00Z',
  };
  const KOREKTA: Row = {
    ...FAKTURA, id: 'kor-1', internal_number: 'KOR/1', ksef_number: 'N-2', issue_date: '2026-11-10', sale_date: null, net_total: -1000, vat_total: -230, gross_total: -1230, invoice_kind: 'correction',
    invoice_type: 'KOR', parent_invoice_id: 'fv-1', special_data: { correctionData: { correctionType: 'amount_change' } }, created_at: '2026-11-10T10:00:00Z',
  };
  /** Zatwierdza kwoty, które moduł daje przed korektą. */
  const zatwierdzPoliczone = async () => {
    const dane = await m.tenMiesiac(null, A, MIESIAC, { odbiorca: { biuro: id(2) } });
    if (!dane.ok) throw new Error(dane.braki.join(' '));
    const kwota = (rodzaj: string) => (dane.pozycje as { rodzaj: string; kwotaGr: number }[]).find((p) => p.rodzaj === rodzaj)!.kwotaGr;
    const [spoleczne, zdrowotna] = [kwota('zus_spoleczne'), kwota('zdrowotna')];
    expect(Math.min(spoleczne, zdrowotna)).toBeGreaterThan(0);
    zatwierdz(A, { spoleczne, zdrowotna });
  };

  it('korekta po zatwierdzeniu wstrzymuje wysłanie, bo składki zdrowotnej już nie ma, a po odpowiedzi klienta kwoty idą', async () => {
    await zatwierdzPoliczone();
    const { skrot, doWyslania } = await podsumuj();
    expect(doWyslania.map((f) => f.nazwa)).toEqual(['Firma A']);
    tabele.invoices = [FAKTURA, KOREKTA];
    expect((await podsumuj()).pominieci).toContainEqual({ powod: expect.stringContaining('Teraz nie mamy obu kwot'), firmy: ['Firma A'] });
    expect(await wyslij(skrot)).toMatchObject({ success: false });
    expect(wyslaneWersje()).toEqual([]);
    tabele.odpowiedzi_ksiegowe = [{ id: 'o-1', tenant_id: A, rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: 'kor-1', odpowiedz: { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' } }];
    expect(nazwy(await podsumuj())).toEqual(['Firma A']);
  });

  it('wyłączona Księgowość: program nie ma żadnej kwoty, więc zatwierdzona wcześniej też nie wychodzi', async () => {
    await zatwierdzPoliczone();
    m.modul = false;
    for (const invoices of [[FAKTURA], [FAKTURA, KOREKTA]]) {
      tabele.invoices = invoices;
      expect((await podsumuj()).pominieci).toContainEqual({ powod: expect.stringContaining('Teraz nie mamy obu kwot'), firmy: ['Firma A'] });
    }
  });
});
