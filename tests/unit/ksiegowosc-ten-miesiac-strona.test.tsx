// @vitest-environment jsdom
import type { SupabaseClient } from '@supabase/supabase-js';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Strona „Ten miesiąc” i odczyt (plan księgowości JDG, K4): 404 poza
 * pilotażem, braki zamiast kwot, kafle, dane do przelewu, zatwierdzanie,
 * stany wersji i zapłaty; odczyt na prawdziwych (niesprawdzonych) parametrach
 * 2026. Przyciski akcji to atrapy, które pokazują, co dostają.
 */

const H = (z: string) => z.repeat(64);

const mocks = vi.hoisted(() => ({
  wlaczony: true,
  rola: 'owner',
  dane: null as unknown,
  miesiacOdczytu: '',
  opcjeOdczytu: undefined as unknown,
  firma: { data: { nip: '1234563218' }, error: null } as { data: unknown; error: unknown },
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({
    tenantId: 'firma-1',
    role: mocks.rola,
    supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => mocks.firma }) }) }) },
  }),
}));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/wylacznik')>()),
  czyKsiegowoscWlaczona: async () => ({ wlaczony: mocks.wlaczony }),
}));
// Z-065: ekran pyta o miesiąc biura przed dawną wersją; tu panel biura jest wyłączony, a firmę z biurem sprawdza `biuro-widok-kwot`.
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: async () => false,
}));
vi.mock('@/lib/format/warsaw-date', async (orig) => ({
  ...(await orig<typeof import('@/lib/format/warsaw-date')>()),
  todayInWarsaw: () => '2026-11-07',
}));
vi.mock('@/components/ksiegowosc/ten-miesiac-akcje', () => ({
  ZatwierdzMiesiac: (p: { etykieta: string; skroty?: Record<string, string>; nadwyzkaVat?: number | null }) => (
    <button data-skroty={JSON.stringify(p.skroty ?? null)} data-nadwyzka-vat={String(p.nadwyzkaVat ?? null)}>
      {p.etykieta}
    </button>
  ),
  ZaplaconeRozliczenie: (p: { id: string; nazwa: string; zaplacone: boolean }) => (
    <span data-zaplata={p.id}>{p.zaplacone ? `Cofnij zapłatę: ${p.nazwa}` : `Zapłacone: ${p.nazwa}`}</span>
  ),
  ZaplataReczna: (p: { domyslnyMiesiac: string; domyslnaData: string }) => <form data-zaplata-reczna={p.domyslnyMiesiac} data-data={p.domyslnaData} />,
}));
vi.mock('@/components/expenses/finora/month-selector', () => ({ default: (p: { month: string }) => <span data-miesiac={p.month} /> }));
vi.mock('@/components/ksiegowosc/vat-akcje', () => ({
  NadwyzkaPoprzednia: (p: { adres: string; poprzedni: string; wartosc: number | null }) => (
    <span data-pole-nadwyzki={p.adres} data-poprzedni={p.poprzedni} data-wartosc={String(p.wartosc)} />
  ),
}));
// Firma zwolniona z VAT: odczyt niżej sprawdza same braki parametrów. Stronę z VAT na prawdziwym odczycie (firma bez biura, z biurem
// i błąd odczytu VAT) sprawdza `biuro-widok-kwot.test.tsx`; strona z podstawionym VAT zostaje w testach K7.1 niżej.
vi.mock('@/lib/ksiegowosc/vat-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/vat-dane')>()),
  czytajVat: async () => ({ ok: false, komunikat: 'Firma korzysta ze zwolnienia z VAT.', zwolniona: true }),
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>()),
  czytajTenMiesiac: async (_c: unknown, _t: string, miesiac: string, opcje?: unknown) => {
    mocks.miesiacOdczytu = miesiac;
    mocks.opcjeOdczytu = opcje;
    return mocks.dane;
  },
}));

const { brakDlaKlienta } = await import('@/lib/biuro/widok-kwot');
const { default: TenMiesiacPage } = await import('@/app/(dashboard)/reports/ten-miesiac/page');
const prawdziwe = await vi.importActual<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>('@/lib/ksiegowosc/ten-miesiac-dane');

const termin = { rodzaj: 'ryczalt', nominalny: '2026-11-20', faktyczny: '2026-11-20', przesuniety: false };
const POZYCJE = [
  { ok: true, rodzaj: 'ryczalt', kwotaGr: 155_600, termin, wejscia: {}, wejsciaHash: H('a') },
  { ok: true, rodzaj: 'zus_spoleczne', kwotaGr: 192_676, termin, wejscia: {}, wejsciaHash: H('b') },
  { ok: true, rodzaj: 'zdrowotna', kwotaGr: 49_835, termin, wejscia: {}, wejsciaHash: H('c') },
];
const PROFIL = { id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false };
const WYNIK = {
  miesiac: '2026-10',
  profil: PROFIL,
  przychodGr: 1_500_000,
  skladki: { razemGr: 178_829, funduszPracyGr: 13_847 },
  zdrowotna: { przychodNarastajacoGr: 2_821_171, prog: 'do 60 tys.', skladkaGr: 49_835 },
  ryczalt: {
    ryczaltGr: 155_600,
    odliczenia: { odliczonoGr: 203_747, spoleczneZaplaconeGr: 178_829, zdrowotna50ProcGr: 24_918, nadwyzkaZPoprzednichGr: 0, nadwyzkaNaKolejneGr: 0 },
    ujemneNaKolejneGr: new Map(),
  },
};
const zatw = (rodzaj: string, hash: string, z: Record<string, unknown> = {}) => ({
  id: `id-${rodzaj}-${String(z.wersja ?? 1)}`,
  miesiac: '2026-10',
  rodzaj,
  wersja: 1,
  kwotaGr: 100_000,
  termin: '2026-11-20',
  status: 'zatwierdzone',
  wejsciaHash: hash,
  zatwierdzoneO: '2026-11-02T10:00:00Z',
  zaplaconeO: null,
  spoleczneBezFpGr: 0,
  ...z,
});
const dane = (rozliczenia: unknown[] = [], pozycje: unknown[] = POZYCJE) => ({ ok: true, wynik: { ...WYNIK, pozycje }, pozycje, parametryWersja: 'x', rozliczenia, wersje: [PROFIL], zaplatyReczne: [] });
const strona = async (sp: Record<string, string> = { month: '10', year: '2026' }) => renderToStaticMarkup(await TenMiesiacPage({ searchParams: Promise.resolve({ firma: 'firma-1', ...sp }) }));
/** Tekst strony bez znaczników (sprawdza zdania niezależnie od podziału na elementy). */
const tekst = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

beforeEach(() => {
  mocks.wlaczony = true;
  mocks.rola = 'owner';
  mocks.dane = dane();
  mocks.firma = { data: { nip: '1234563218' }, error: null };
});

describe('strona „Ten miesiąc”', () => {
  it('D36: przy kwotach stoi zdanie o zaliczkach, które czekają na fakturę rozliczającą', async () => {
    const d = dane();
    mocks.dane = { ...d, wynik: { ...d.wynik, czekajaceZaliczki: 'Poza przychodem są zaliczki: ZAL/7.' } };
    expect(tekst(await strona())).toContain('Poza przychodem są zaliczki: ZAL/7.');
  });

  it.each([
    ['zasłonięta zasadą biura, także gdy najem włączono w połowie miesiąca', brakDlaKlienta('ryczalt'), 'Przychodu tutaj nie podajemy; powód jest w zakładce „Ewidencja”.', 'lista jest w zakładce'],
    ['bez podpisu sekcji, jak przed Z-018', 'Liczby na 2026 r. (ryczałt) czekają na sprawdzenie przez księgową.', 'Ewidencja ma w tym miesiącu braki; lista jest w zakładce „Ewidencja”.', 'nie podajemy'],
  ])('brak przychodu przy pozycji ryczałtu: %s', async (_n, brak, jest, nieMa) => {
    const pozycje = [{ ok: false, rodzaj: 'ryczalt', brak, termin }, ...POZYCJE.slice(1)];
    const d = dane([], pozycje);
    mocks.dane = { ...d, wynik: { ...d.wynik, przychodGr: null } };
    const t = tekst(await strona());
    expect(t).toContain(jest);
    expect(t).not.toContain(nieMa);
  });

  it('firma poza pilotażem dostaje 404; bez parametrów w adresie liczy poprzedni miesiąc', async () => {
    await strona({});
    expect(mocks.miesiacOdczytu).toBe('2026-10');
    mocks.wlaczony = false;
    await expect(strona()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('kafle Finory, terminy, mikrorachunek z NIP i „Zatwierdź miesiąc” ze skrótami, które widać na ekranie', async () => {
    const html = await strona();
    expect(html).toMatch(/1556,00 zł<\/h4><p[^>]*>Ryczałt/);
    expect(html).toMatch(/1926,76 zł<\/h4><p[^>]*>Składki społeczne/);
    expect(html).toContain('Termin: 20.11.2026');
    expect(html).toContain('symbol formularza PPE, okres 26M10, identyfikator NIP 1234563218');
    expect(html).toContain('Numer rachunku składkowego jest w PUE ZUS');
    expect(html).toContain('Niezatwierdzone.');
    expect(html).toContain('Zatwierdź miesiąc');
    expect(html).toContain(`data-skroty="${JSON.stringify({ ryczalt: H('a'), zus_spoleczne: H('b'), zdrowotna: H('c') }).replace(/"/g, '&quot;')}"`);
  });

  it('skala i liniowy (K7): zaliczka PIT zamiast ryczałtu, koszty, zdrowotna od dochodu, symbol PIT (skala) albo PPL (liniowy)', async () => {
    const pozycje = [
      { ok: true, rodzaj: 'pit', kwotaGr: 120_000, termin, wejscia: {}, wejsciaHash: H('d') },
      { ok: true, rodzaj: 'zus_spoleczne', kwotaGr: 192_676, termin, wejscia: {}, wejsciaHash: H('b') },
      { ok: true, rodzaj: 'zdrowotna', kwotaGr: 90_000, termin, wejscia: {}, wejsciaHash: H('c') },
    ];
    const pit = {
      miesiac: '2026-10',
      przychodNarastajacoGr: 15_000_000,
      kosztyNarastajacoGr: 3_000_000,
      dochodNarastajacoGr: 12_000_000,
      spoleczneNarastajacoGr: 1_788_290,
      zdrowotnaNarastajacoGr: 0,
      podstawaNarastajacoGr: 10_211_700,
      podatekNarastajacoGr: 865_404,
      zaliczkaGr: 120_000,
    };
    const skala = (forma: 'skala' | 'liniowy') => {
      const profil = { ...PROFIL, forma, stawkaDomyslna: null };
      const wynik = { ...WYNIK, profil, kosztyGr: 300_000, zdrowotna: null, ryczalt: null, pit, pozycje };
      return { ok: true, wynik: { ...wynik, zdrowotnaOdDochodu: { dochodGr: 1_000_000, podstawaGr: 1_000_000, skladkaGr: 90_000, minimalna: false } }, pozycje, parametryWersja: 'x', rozliczenia: [], wersje: [profil], zaplatyReczne: [] };
    };
    mocks.dane = skala('skala');
    const html = await strona();
    const t = tekst(html);
    expect(t).toContain('Zaliczka na podatek dochodowy, składki społeczne i składka zdrowotna z terminami i danymi do przelewu.');
    expect(html).toMatch(/3000,00 zł<\/h4><p[^>]*>Koszty w miesiącu/);
    expect(html).toMatch(/1200,00 zł<\/h4><p[^>]*>Zaliczka PIT/);
    expect(html).toContain('symbol formularza PIT, okres 26M10, identyfikator NIP 1234563218');
    expect(t).toContain('Zaliczka PIT od dochodu od początku roku 120 000,00 zł po odliczeniu zapłaconych składek społecznych 17 882,90 zł: podstawa 102 117,00 zł');
    expect(t).toContain('Składka zdrowotna od dochodu z poprzedniego miesiąca (10 000,00 zł po odliczeniu zapłaconych składek społecznych).');
    expect(t).not.toContain('Ryczałt, składki społeczne');
    expect(html).toContain(`data-skroty="${JSON.stringify({ pit: H('d'), zus_spoleczne: H('b'), zdrowotna: H('c') }).replace(/"/g, '&quot;')}"`);
    mocks.dane = skala('liniowy');
    expect(await strona()).toContain('symbol formularza PPL, okres 26M10');
  });

  it('VAT (K7.1): pozycja z symbolem JPK-V7M i terminem 25.; nadwyżka z adresu idzie do odczytu i do zatwierdzenia; nieznana: pole do wpisania', async () => {
    const vatTermin = { rodzaj: 'vatJpk', nominalny: '2026-11-25', faktyczny: '2026-11-25', przesuniety: false };
    const WYNIK_VAT = { naleznyGr: 690_000, nadwyzkaPoprzedniaGr: 120_000, naliczonyGr: 315_500, doZaplatyGr: 374_500, nadwyzkaNaNastepnyGr: 0, liczbaSprzedazy: 3, liczbaZakupow: 2 };
    const zVat = (pozycjaVat: unknown, vat: unknown) => {
      const pozycje = [...POZYCJE, pozycjaVat];
      return { ok: true, wynik: { ...WYNIK, pozycje, vat }, pozycje, parametryWersja: 'x', rozliczenia: [], wersje: [PROFIL], zaplatyReczne: [] };
    };
    mocks.dane = zVat(
      { ok: true, rodzaj: 'vat', kwotaGr: 374_500, termin: vatTermin, wejscia: {}, wejsciaHash: H('d') },
      { wynik: WYNIK_VAT, nadwyzka: { zl: 1200, zrodlo: 'klient' }, nadwyzkaNieznana: false },
    );
    const html = await strona({ month: '10', year: '2026', nadwyzka: '1200' });
    expect(mocks.opcjeOdczytu).toEqual({ nadwyzkaVat: 1200 });
    // Adres przeżywa przełączenie firmy: kwota wpisana w firmie A nie wchodzi do tej.
    await strona({ month: '10', year: '2026', nadwyzka: '5000', firma: 'firma-a' });
    expect(mocks.opcjeOdczytu).toEqual({ nadwyzkaVat: null });
    expect(html).toMatch(/3745,00 zł<\/h4><p[^>]*>VAT do zapłaty/);
    expect(html).toContain('Termin: 25.11.2026');
    expect(tekst(html)).toContain('Ryczałt, składki społeczne, składka zdrowotna i VAT z terminami i danymi do przelewu.');
    expect(html).toContain('symbol formularza JPK-V7M, okres 26M10, identyfikator NIP 1234563218');
    expect(html).toContain('data-nadwyzka-vat="1200"');
    // Wpisana kwota zostaje do poprawienia przy pozycji.
    expect(html).toContain('data-wartosc="1200"');
    expect(tekst(html)).toContain('VAT: należny 6900,00 zł, naliczony 3155,00 zł (w tym nadwyżka 1200,00 zł z deklaracji za wrzesień 2026).');

    mocks.dane = zVat(
      { ok: false, rodzaj: 'vat', termin: vatTermin, brak: 'Do wyliczenia VAT za październik 2026 potrzebna jest nadwyżka z deklaracji za wrzesień 2026.' },
      { wynik: null, nadwyzka: null, nadwyzkaNieznana: true },
    );
    const bez = await strona();
    expect(mocks.opcjeOdczytu).toEqual({ nadwyzkaVat: null });
    expect(bez).toContain('data-pole-nadwyzki="/reports/ten-miesiac?month=10&amp;year=2026"');
    expect(bez).toContain('data-poprzedni="wrzesień 2026"');
    expect(bez).toContain('data-nadwyzka-vat="null"');
  });

  it('VAT z nadwyżką z rozliczenia zatwierdzonego w FaktWay: informacja, skąd jest kwota, i pole do poprawienia', async () => {
    const vatTermin = { rodzaj: 'vatJpk', nominalny: '2026-11-25', faktyczny: '2026-11-25', przesuniety: false };
    const pozycje = [...POZYCJE, { ok: true, rodzaj: 'vat', kwotaGr: 0, termin: vatTermin, wejscia: {}, wejsciaHash: H('d') }];
    const vat = {
      wynik: { naleznyGr: 100_000, nadwyzkaPoprzedniaGr: 300_000, naliczonyGr: 350_000, doZaplatyGr: 0, nadwyzkaNaNastepnyGr: 250_000, liczbaSprzedazy: 1, liczbaZakupow: 1 },
      nadwyzka: { zl: 3000, zrodlo: 'zatwierdzone' },
      nadwyzkaNieznana: false,
    };
    mocks.dane = { ok: true, wynik: { ...WYNIK, pozycje, vat }, pozycje, parametryWersja: 'x', rozliczenia: [], wersje: [PROFIL], zaplatyReczne: [] };
    const html = await strona();
    expect(html).toContain('data-wartosc="3000"');
    const t = tekst(html);
    expect(t).toContain('z rozliczenia VAT za wrzesień 2026 zatwierdzonego w „Ten miesiąc”');
    expect(t).toContain('nadwyżka na następny miesiąc 2500,00 zł');
    // Zatwierdzony miesiąc bez zatwierdzonego poprzedniego: kwota z jego własnej migawki.
    mocks.dane = { ok: true, wynik: { ...WYNIK, pozycje, vat: { ...vat, nadwyzka: { zl: 3000, zrodlo: 'ten_miesiac' } } }, pozycje, parametryWersja: 'x', rozliczenia: [], wersje: [PROFIL], zaplatyReczne: [] };
    expect(tekst(await strona())).toContain('Nadwyżka z deklaracji za wrzesień 2026 (P_39): 3000,00 zł, z zatwierdzonego rozliczenia VAT za październik 2026.');
  });

  it('zapłaty spoza wyliczenia (K7.2): lista z kwotą i stanem, formularz dla właściciela, także przy brakach miesiąca; członek bez formularza', async () => {
    const reczna = {
      ...zatw('zus_spoleczne', H('e')),
      id: 'r1',
      miesiac: '2025-12',
      kwotaGr: 192_676,
      spoleczneBezFpGr: 178_829,
      status: 'zaplacone',
      zaplaconeO: '2026-10-15',
      reczna: true,
    };
    const bezDaty = { ...reczna, id: 'r2', rodzaj: 'zdrowotna', miesiac: '2026-09', kwotaGr: 43_254, spoleczneBezFpGr: 0, status: 'zatwierdzone', zaplaconeO: null };
    mocks.dane = { ...dane(), zaplatyReczne: [reczna, bezDaty] };
    const html = await strona();
    const t = tekst(html);
    expect(t).toContain('Zapłaty spoza wyliczenia');
    expect(t).toContain('Składki społeczne za grudzień 2025: 1926,76 zł, w tym bez Funduszu Pracy i FS 1788,29 zł. Zapłacone 15.10.2026.');
    expect(t).toContain('Składka zdrowotna za wrzesień 2026: 432,54 zł. Bez daty zapłaty.');
    expect(html).toContain('data-zaplata="r1"');
    expect(html).toContain('data-zaplata="r2"');
    // Domyślnie składki za poprzedni miesiąc, zapłacone w ostatnim dniu miesiąca strony.
    expect(html).toContain('data-zaplata-reczna="2026-09"');
    expect(html).toContain('data-data="2026-10-31"');

    mocks.dane = { ok: false, braki: ['Parametry na 2026 r. czekają na sprawdzenie.'], rozliczenia: [], zaplatyReczne: [reczna] };
    expect(tekst(await strona())).toContain('Składki społeczne za grudzień 2025: 1926,76 zł');

    mocks.rola = 'member';
    mocks.dane = { ...dane(), zaplatyReczne: [reczna] };
    const czlonek = await strona();
    expect(tekst(czlonek)).toContain('Zapłaty zapisuje właściciel albo administrator firmy.');
    expect(czlonek).not.toContain('data-zaplata-reczna');
    expect(czlonek).not.toContain('data-zaplata="r1"');
  });

  it('każda kwota ma podpis z rokiem stawek; w styczniu zdrowotna według roku składkowego', async () => {
    const t = tekst(await strona());
    expect(t).toContain('Według Twoich danych i stawek na 2026 r.');
    expect(t).not.toContain('r..');
    // Z-021: rok składkowy od lutego do stycznia mają skala i liniowy; ryczałt za styczeń liczy się z kwot nowego roku.
    for (const forma of ['skala', 'liniowy']) {
      const d = dane();
      mocks.dane = { ...d, wynik: { ...d.wynik, profil: { ...PROFIL, forma }, ryczalt: null } };
      const styczen = tekst(await strona({ month: '1', year: '2026' }));
      expect(styczen).toContain('składka zdrowotna według stawek roku składkowego od lutego 2025 r. do stycznia 2026 r.');
    }
    mocks.dane = dane();
    const ryczalt = tekst(await strona({ month: '1', year: '2026' }));
    expect(ryczalt).toContain('Według Twoich danych i stawek na 2026 r.');
    expect(ryczalt).not.toContain('roku składkowego');
  });

  it('zatwierdzone bez zmian: „Zapłacone” przy rozliczeniu i informacja, że dane się nie zmieniły', async () => {
    mocks.dane = dane([zatw('ryczalt', H('a')), zatw('zus_spoleczne', H('b')), zatw('zdrowotna', H('c'))]);
    const html = await strona();
    expect(html).toContain('Zatwierdzone (wersja 1).');
    expect(html).toContain('Zapłacone: Ryczałt od przychodów ewidencjonowanych');
    expect(html).toContain('Policzone kwoty są zatwierdzone i dane się od tego czasu nie zmieniły.');
    expect(html).not.toContain('Zatwierdź');
  });

  it('dane zmieniły się po zapłaconej wersji: dopłata od zapłaconej kwoty, a „Cofnij” tej wersji zostaje', async () => {
    mocks.dane = dane([zatw('ryczalt', H('9'), { kwotaGr: 150_000, status: 'zaplacone', zaplaconeO: '2026-11-05' }), zatw('zus_spoleczne', H('b')), zatw('zdrowotna', H('c'))]);
    const t = tekst(await strona());
    expect(t).toContain('Zapłacono 05.11.2026 (wersja 1: 1500,00 zł).');
    expect(t).toContain('Dane zmieniły się po zatwierdzeniu: nowa kwota 1556,00 zł czeka na zatwierdzenie; po zatwierdzeniu do dopłaty zostanie 56,00 zł.');
    expect(t).toContain('Cofnij zapłatę: Ryczałt od przychodów ewidencjonowanych');
    expect(t).toContain('Zatwierdź nową wersję');
  });

  it('dane zmieniły się przed oznaczeniem zapłaty: zapłatę zatwierdzonej wersji wciąż da się zapisać', async () => {
    mocks.dane = dane([zatw('ryczalt', H('9')), zatw('zus_spoleczne', H('b')), zatw('zdrowotna', H('c'))]);
    const t = tekst(await strona());
    expect(t).toContain('Dane zmieniły się po zatwierdzeniu: nowa kwota 1556,00 zł czeka na zatwierdzenie.');
    expect(t).toContain('Zapłacone: Ryczałt od przychodów ewidencjonowanych');
  });

  it('nowa wersja zatwierdzona po zapłacie poprzedniej: do zapłaty zostaje tylko dopłata, a starszą wersję da się poprawić w historii', async () => {
    mocks.dane = dane([
      zatw('ryczalt', H('9'), { kwotaGr: 150_000, status: 'zaplacone', zaplaconeO: '2026-11-05' }),
      zatw('ryczalt', H('a'), { wersja: 2, kwotaGr: 155_600 }),
      zatw('zus_spoleczne', H('b')),
      zatw('zdrowotna', H('c')),
    ]);
    const t = tekst(await strona());
    expect(t).toContain('Zatwierdzone (wersja 2: 1556,00 zł); wcześniejsza wersja jest zapłacona (1500,00 zł), więc do dopłaty zostaje 56,00 zł.');
    expect(t).toContain('Cofnij zapłatę: Ryczałt od przychodów ewidencjonowanych, wersja 1');
  });

  it('FZ-030: pozycja z brakiem po zapłaconej wcześniejszej wersji: bez „do dopłaty zostaje” z kwoty zatwierdzonej wersji', async () => {
    const pozycje = [{ ok: false, rodzaj: 'ryczalt', termin, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' }, POZYCJE[1], POZYCJE[2]];
    mocks.dane = dane([
      zatw('ryczalt', H('9'), { kwotaGr: 150_000, status: 'zaplacone', zaplaconeO: '2026-11-05' }),
      zatw('ryczalt', H('a'), { wersja: 2, kwotaGr: 155_600 }),
    ], pozycje);
    const t = tekst(await strona());
    expect(t).not.toContain('do dopłaty zostaje 56,00 zł');
    expect(t).toContain('Zatwierdzone (wersja 2: 1556,00 zł); wcześniejsza wersja jest zapłacona (1500,00 zł). Według bieżących danych tej pozycji nie liczymy (powód wyżej), więc dopłaty też nie.');
  });

  it('Z-148: brak w ewidencji z miesiącem ma u klienta ten sam tekst co bez niego i żadnego przycisku', async () => {
    const brak = 'Ewidencja przychodów ma braki w miesiącach: marzec 2026. Dopóki są, ryczałtu i progu zdrowotnej nie liczymy; lista jest w zakładce „Ewidencja”.';
    const zBrakiem = (reszta: object) => dane([], [{ ok: false, rodzaj: 'ryczalt', termin, brak, ...reszta }, POZYCJE[1], POZYCJE[2]]);
    mocks.dane = zBrakiem({});
    const przed = await strona();
    mocks.dane = zBrakiem({ miesiacBraku: '2026-03' });
    expect(await strona()).toBe(przed);
    expect(tekst(przed)).toContain(brak);
    expect(przed).not.toContain('Otwórz Ewidencję');
  });

  it('brak jednej pozycji: komunikat zamiast kwoty, kafel z wyjaśnieniem, reszta do zatwierdzenia', async () => {
    const pozycje = [POZYCJE[0], { ok: false, rodzaj: 'zus_spoleczne', termin, brak: 'Etap „Ulga na start” kończy się w trakcie miesiąca (wrzesień 2026).' }, POZYCJE[2]];
    mocks.dane = dane([], pozycje);
    const html = await strona();
    const t = tekst(html);
    expect(t).toContain('Etap „Ulga na start” kończy się w trakcie miesiąca (wrzesień 2026).');
    expect(t).toContain('Składki społeczne Kwoty nie liczymy; powód jest niżej, w „Do zapłaty”.');
    expect(html).toContain(`data-skroty="${JSON.stringify({ ryczalt: H('a'), zdrowotna: H('c') }).replace(/"/g, '&quot;')}"`);
  });

  it('błąd odczytu NIP: komunikat o odczycie, a nie odesłanie do ustawień', async () => {
    mocks.firma = { data: null, error: { message: 'timeout', code: '57014' } };
    const t = tekst(await strona());
    expect(t).toContain('Nie udało się odczytać NIP firmy');
    expect(t).not.toContain('a NIP jest w Ustawieniach');
  });

  it('miesiąc w trakcie i członek firmy: bez przycisków, z informacją dlaczego', async () => {
    expect(await strona({ month: '11', year: '2026' })).toContain('Miesiąc zatwierdza się po jego zakończeniu');
    mocks.rola = 'member';
    const html = await strona();
    expect(html).not.toContain('Zatwierdź miesiąc');
    expect(html).toContain('Miesiąc zatwierdza i zapłaty oznacza właściciel albo administrator firmy.');
  });

  it('braki całego miesiąca: lista zamiast kwot; teksty bez długich myślników', async () => {
    mocks.dane = { ok: false, braki: ['Parametry na 2026 r. czekają na sprawdzenie.'], rozliczenia: [], zaplatyReczne: [] };
    const html = await strona();
    expect(html).toContain('Kwot za październik 2026 nie liczymy');
    expect(html).not.toContain('Do zapłaty');
    mocks.dane = dane();
    expect(await strona()).not.toMatch(/[—–]/);
  });
});

describe('odczyt „Ten miesiąc”', () => {
  const klient = (blad: { code: string; message: string } | null = null) => {
    const l: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'gte', 'lte', 'or', 'order', 'range']) l[m] = () => l;
    l.then = (ok: (v: unknown) => unknown) => Promise.resolve(blad ? { data: null, count: null, error: blad } : { data: [], count: 0, error: null }).then(ok);
    return { from: () => l } as unknown as SupabaseClient;
  };

  it('klient, parametry 2026 z pliku: ryczałt i ZUS bez podpisu, zdrowotna z podpisem tylko dla biura, więc braki zamiast kwot (D7, Z-018)', async () => {
    const w = await prawdziwe.czytajTenMiesiac(klient({ code: 'PGRST205', message: 'brak tabeli' }), 'firma-1', '2026-10');
    expect(w).toMatchObject({ ok: false, rozliczenia: [] });
    expect(!w.ok && w.braki).toEqual([
      expect.stringContaining('(ryczałt) czekają na sprawdzenie przez księgową'),
      expect.stringContaining('(składki ZUS) czekają na sprawdzenie przez księgową'),
      expect.stringMatching(/\(składka zdrowotna\) pokazujemy tylko biuru rachunkowemu/),
    ]);
  });

  it('skrót wejść nie zależy od kolejności kluczy; aktualna wersja to najwyższa', () => {
    expect(prawdziwe.stabilnyJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(prawdziwe.stabilnyJson({ a: [2, { c: 4, d: 3 }], b: 1 }));
    const r = (wersja: number) => ({ ...zatw('ryczalt', H('a')), wersja }) as never;
    expect(prawdziwe.aktualne([r(1), r(3), r(2)]).get('ryczalt')).toMatchObject({ wersja: 3 });
  });
});

describe('FZ-034: „Cofnij” najnowszej wersji, gdy wyżej nie ma jej pozycji', () => {
  it('miesiąc się nie liczy: „Cofnij” najnowszej zapłaconej wersji jest w historii wersji', async () => {
    mocks.dane = {
      ok: false,
      braki: ['Na październik 2026 nie ma ustawień podatkowych, więc nic nie liczymy.'],
      rozliczenia: [zatw('zus_spoleczne', H('b'), { status: 'zaplacone', zaplaconeO: '2026-11-05' })],
      zaplatyReczne: [],
    };
    const t = tekst(await strona());
    expect(t).toContain('Cofnij zapłatę: Składki społeczne, wersja 1');
  });

  it('miesiąc się liczy, ale pozycji tego rozliczenia już nie ma (np. VAT po zwolnieniu): „Cofnij” w historii', async () => {
    mocks.dane = dane([zatw('vat', H('d'), { status: 'zaplacone', zaplaconeO: '2026-11-05' })]);
    const t = tekst(await strona());
    expect(t).toContain('Cofnij zapłatę: Podatek VAT, wersja 1');
  });

  it('każda wersja ma u właściciela dokładnie jedną kontrolkę zapłaty, a u członka firmy żadnej', async () => {
    const reczna = zatw('zus_spoleczne', H('e'), { id: 'reczna-1', wersja: 3, reczna: true, status: 'zatwierdzone', zaplaconeO: null });
    const brakRyczaltu = { ok: false, rodzaj: 'ryczalt', termin, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' };
    const scenariusze: Array<[string, unknown]> = [
      ['miesiąc się nie liczy', { ok: false, braki: ['Stawki czekają na sprawdzenie.'], rozliczenia: [zatw('ryczalt', H('a')), zatw('zus_spoleczne', H('b'), { status: 'zaplacone', zaplaconeO: '2026-11-05' })], zaplatyReczne: [] }],
      ['pozycja policzona ze starszą wersją', dane([zatw('ryczalt', H('9'), { status: 'zaplacone', zaplaconeO: '2026-11-05' }), zatw('ryczalt', H('a'), { wersja: 2 })])],
      ['pozycja z brakiem', dane([zatw('ryczalt', H('a'))], [brakRyczaltu, POZYCJE[1], POZYCJE[2]])],
      ['wersja bez pozycji (VAT)', dane([zatw('vat', H('d'))])],
      ['miesiąc się nie liczy i zapłata spoza wyliczenia bez daty', { ok: false, braki: ['Stawki czekają na sprawdzenie.'], rozliczenia: [reczna], zaplatyReczne: [reczna] }],
    ];
    for (const [opis, d] of scenariusze) {
      for (const rola of ['owner', 'member'] as const) {
        mocks.rola = rola;
        mocks.dane = d;
        const html = await strona();
        const ids = (d as { rozliczenia: { id: string }[] }).rozliczenia.map((r) => r.id);
        for (const id of ids) {
          expect(html.split(`data-zaplata="${id}"`).length - 1, `${opis}, ${rola}, ${id}`).toBe(rola === 'owner' ? 1 : 0);
        }
      }
    }
  });

  it('pozycja jest wyżej: „Cofnij” najnowszej wersji tylko przy pozycji, nie drugi raz w historii', async () => {
    mocks.dane = dane([zatw('ryczalt', H('a'), { status: 'zaplacone', zaplaconeO: '2026-11-05' })]);
    const t = tekst(await strona());
    expect(t.match(/Cofnij zapłatę: Ryczałt od przychodów ewidencjonowanych/g)).toHaveLength(1);
  });
});
