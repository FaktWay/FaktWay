import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect as szybkie, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

import type { LogowanieOdpowiedz } from '../../lib/api/mobile/kontrakt';
import type { KwotyBiuraOdpowiedz } from '../../lib/api/mobile/kontrakt-kwoty-biura';
import { ID_ODPOWIEDZI, type PytaniaOdpowiedz } from '../../lib/api/mobile/kontrakt-pytania';
// eslint-disable-next-line no-restricted-imports -- reguła pilnuje danych przykładowych na ekranach; to test biura demo
import { FIRMY_DEMO, KONTO_ID, NR_KLIENTA, NR_SPOLKI_JPK } from '../../lib/demo/biuro/dane';
import { monthLabel } from '../../lib/expenses/month';
import { brakujace } from '../../lib/ksiegowosc/parametry';
import { injectSupabaseSession } from '../helpers/auth';
import { biuroDemoE2E, zbierajBledy, type BiuroDemoE2E, type DaneBiuraDemo } from '../helpers/biuro-demo';
import { czekajNaReact } from '../helpers/hydratacja';

/**
 * Scenariusz demo od początku do końca (Z-042): panel biura klika się w przeglądarce, a klient
 * idzie przez trasy `app/api/mobile/v1`, z których korzysta aplikacja na telefon. Kolejność
 * kroków jest ta sama co w docs/runbooks/biuro-demo.md, „Pokaz w panelu krok po kroku”.
 *
 * Formularz logowania i zmianę miesiąca sprawdza `11-biuro-panel.spec.ts`. Bez znacznika
 * `@dymny`: reset idzie przez workera i Redisa (limit logowań z telefonu), a te ma tylko nocny zestaw.
 */

/**
 * Stały miesiąc, a nie ostatni zakończony: kwoty i termin niżej są wpisane wprost.
 * Reset ma domyślnie ostatni zakończony, więc test wybiera ten z listy.
 */
const MIESIAC = '2026-11';
const TERMIN = '2026-12-21';
/** Zdrowotna z ryczałtu przy przychodzie od stycznia do 60 000 zł. */
const ZDROWOTNA_KLIENTA_GR = 49_835;
/** Składki preferencyjne bez chorobowego; biuro przepisuje je ze swojego programu. */
const SPOLECZNE_GR = 42_086;

const KLIENT = FIRMY_DEMO[NR_KLIENTA]!;
const SPOLKA = FIRMY_DEMO[NR_SPOLKI_JPK]!;
/** Działalność na skali, której biuro wpisało zdrowotną z własnego programu (Z-103). */
const DRUGA = 'Auto Serwis Gaźnikowo';

/** „Dziś”, „Klienci” i wysyłka liczą stan wielu firm. Build produkcyjny robi to w sekundy, a `next dev` nawet w minutę. */
const expect = szybkie.configure({ timeout: 60_000 });

test.describe('Scenariusz demo', () => {
  test.describe.configure({ mode: 'serial', timeout: 300_000 });

  let katalog = '';
  const plikJpk = () => path.join(katalog, 'spolka.xml');
  let demo: BiuroDemoE2E | undefined;
  let dane: DaneBiuraDemo;
  let page: Page;
  let telefon: APIRequestContext | undefined;
  let token = '';
  /** Etykiety odpowiedzi, które klient wybrał w telefonie. */
  const wybrane: string[] = [];
  const bledy: string[] = [];

  const tresc = () => page.locator('#tresc');
  const sekcja = (nazwa: string) => tresc().getByRole('region', { name: nazwa });

  async function kliknij(element: Locator): Promise<void> {
    await expect(element).toBeVisible();
    await czekajNaReact(element);
    await element.click();
  }

  async function zMenu(pozycja: string, adres: string): Promise<void> {
    await kliknij(page.getByRole('navigation', { name: 'Panel biura' }).getByRole('link', { name: pozycja, exact: true }));
    await page.waitForURL((url) => url.pathname === adres && url.searchParams.get('miesiac') === MIESIAC);
    await expect(page.getByRole('heading', { level: 1, name: pozycja })).toBeVisible();
  }

  /** „Miesiąc klienta” z listy klientów. */
  async function otworzKlienta({ id, nazwa }: { id: string; nazwa: string }): Promise<void> {
    await zMenu('Klienci', '/biuro/klienci');
    await kliknij(tresc().getByRole('link', { name: nazwa, exact: true }));
    await page.waitForURL((url) => url.pathname === `/biuro/klient/${id}`);
    await expect(page.getByRole('heading', { level: 1, name: nazwa })).toBeVisible();
  }

  async function sprawdzWyjatek(rodzaj: string): Promise<void> {
    const przycisk = sekcja('Do obejrzenia').getByRole('button', { name: new RegExp(`^Sprawdzone: ${rodzaj}`) });
    await expect(przycisk).toHaveCount(1);
    await czekajNaReact(przycisk);
    // Zaraz po zniknięciu poprzedniego wyjątku ekran pomija kliknięcie (ochrona przed dwuklikiem), więc wtedy klikamy jeszcze raz.
    await expect(async () => {
      if (await przycisk.isEnabled({ timeout: 1_000 }).catch(() => false)) await przycisk.click({ timeout: 1_000 });
      await expect(przycisk).toHaveCount(0, { timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
  }

  const zatwierdzenie = () => sekcja('Zatwierdzenie miesiąca');
  const przyciskZatwierdz = () => zatwierdzenie().getByRole('button', { name: 'Zatwierdź miesiąc', exact: true });

  /** „Nie” na każde pytanie programu. Bez tego przycisk jest nieaktywny z samego braku odpowiedzi. */
  async function odpowiedzNie(): Promise<void> {
    await expect(przyciskZatwierdz()).toBeVisible();
    for (const nie of await zatwierdzenie().getByRole('radio', { name: 'Nie', exact: true }).all()) {
      await kliknij(nie);
      await expect(nie).toBeChecked();
    }
  }

  async function zatwierdz(): Promise<void> {
    await odpowiedzNie();
    await expect(przyciskZatwierdz()).toBeEnabled();
    await przyciskZatwierdz().click();
    await expect(zatwierdzenie().getByText('Miesiąc zatwierdzony')).toBeVisible();
  }

  const skladka = (nazwa: string) => sekcja('Kwoty').getByRole('listitem').filter({ hasText: nazwa });

  /** Żądanie klienta tak, jak wysyła je aplikacja: token i firma w nagłówkach. */
  async function klient<T>(metoda: 'GET' | 'POST', sciezka: string, data?: object): Promise<T> {
    const odpowiedz = await telefon!.fetch(`/api/mobile/v1${sciezka}`, {
      method: metoda,
      headers: { Authorization: `Bearer ${token}`, 'X-Active-Org': KLIENT.id },
      data,
    });
    expect(odpowiedz.status(), `${metoda} ${sciezka}: ${await odpowiedz.text()}`).toBe(200);
    return (await odpowiedz.json()) as T;
  }
  const kwotyKlienta = () => klient<KwotyBiuraOdpowiedz>('GET', `/biuro/kwoty?miesiac=${MIESIAC}`);

  /** Dwa pytania z danych demo; tak samo na początku i po resecie. */
  async function dwaPytania(): Promise<PytaniaOdpowiedz['pytania']> {
    const lista = await klient<PytaniaOdpowiedz>('GET', '/biuro/pytania');
    expect(lista).toMatchObject({ wlaczone: true, mozeOdpowiadac: true });
    expect(lista.pytania.map((p) => [p.rodzaj, p.kwotaGr, p.waluta]).sort()).toEqual([
      ['expense.vehicle', 28_460, 'PLN'],
      ['payment.unknown', 230_000, 'PLN'],
    ]);
    return lista.pytania;
  }

  test.beforeAll(async ({ browser, playwright, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'panel biura jest na komputer, wystarczy Chromium');
    // Zwykle kilka sekund; zapas na czekanie, aż inne przebiegi oddadzą biuro demo.
    testInfo.setTimeout(600_000);
    katalog = mkdtempSync(path.join(tmpdir(), 'e2e-biuro-demo-'));
    demo = biuroDemoE2E({ flagi: ['biuroEnabled', 'pytaniaKlientaEnabled'], miesiac: MIESIAC, plikJpk: plikJpk() });
    dane = await demo.gotowe;
    page = await browser.newPage({ baseURL });
    zbierajBledy(page, baseURL, bledy);
    // Limit logowań liczy się też na adres IP: każdy przebieg ma własny.
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    telefon = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { 'x-real-ip': ip } });
    await injectSupabaseSession(page.context(), KONTO_ID, baseURL);
  });

  test.afterEach(async () => {
    if (!page) return;
    await expect(page.getByText(/nie udało się/i)).toHaveCount(0);
    expect(bledy, 'błędy w konsoli przeglądarki').toEqual([]);
  });

  test.afterAll(async ({}, testInfo) => {
    testInfo.setTimeout(180_000);
    if (katalog) rmSync(katalog, { recursive: true, force: true });
    try {
      await telefon?.dispose();
      await page?.close();
    } finally {
      await demo?.sprzatnij();
    }
  });

  test('klient loguje się w telefonie i odpowiada na dwa pytania', async () => {
    const logowanie = await telefon!.post('/api/mobile/v1/logowanie', { data: dane.klient });
    // Bez treści odpowiedzi w komunikacie: ma token.
    expect(logowanie.status(), 'logowanie klienta (503: serwer testu nie ma Redisa)').toBe(200);
    token = ((await logowanie.json()) as LogowanieOdpowiedz).sesja.accessToken;

    for (const p of await dwaPytania()) {
      const odpowiedz = p.odpowiedzi.find((o) => o.id !== ID_ODPOWIEDZI.nieWiem)!;
      expect(await klient('POST', `/biuro/pytania/${p.id}/odpowiedz`, { wersja: p.wersja, odpowiedz: odpowiedz.id })).toEqual({ zapisana: true, juzBylo: false });
      wybrane.push(odpowiedz.etykieta);
    }
    expect((await klient<PytaniaOdpowiedz>('GET', '/biuro/pytania')).pytania).toEqual([]);
    expect(await kwotyKlienta(), 'przed wysłaniem klient nie ma żadnej kwoty').toMatchObject({ stan: 'czeka' });
  });

  test('„Dziś” liczy firmę klienta już do decyzji, a nie jako czekającą', async () => {
    // Link w menu pojawia się, gdy serwer przeczyta flagę od nowa (pamięta ją do 60 s).
    const link = page.getByRole('link', { name: 'Panel biura', exact: true });
    await expect(async () => {
      await page.goto('/dashboard');
      await expect(page.getByRole('navigation', { name: 'Nawigacja główna' })).toBeVisible();
      expect(await link.count(), 'link do panelu biura w menu').toBeGreaterThan(0);
    }).toPass({ timeout: 90_000, intervals: [3_000] });
    // `commit`: strona dosyła stany firm po kolei, a na nie czekają asercje niżej.
    await page.goto(`/biuro?miesiac=${MIESIAC}`, { waitUntil: 'commit' });

    await expect(tresc().getByText(`Sprawy klientów biura, ${monthLabel(MIESIAC)}.`)).toBeVisible();
    // Zestaw demo ma 31, 9 i 5; po odpowiedziach jedna firma przechodzi z „czeka” do „decyzji”.
    await expect(tresc().locator('[data-podsumowanie] p')).toHaveText([
      '45 działalności: 31 gotowych, 8 czeka na odpowiedź, 6 do Twojej decyzji',
      '15 spółek: 12 ma komplet dokumentów',
    ]);
  });

  test('biuro widzi obie odpowiedzi, sprawdza wyjątki i zatwierdza miesiąc klienta', async () => {
    await otworzKlienta(KLIENT);
    const odpowiedzi = sekcja('Odpowiedzi klienta');
    await expect(odpowiedzi.locator('[data-odpowiedz]')).toHaveCount(2);
    for (const etykieta of wybrane) await expect(odpowiedzi.locator('[data-odpowiedz]').filter({ hasText: etykieta })).toHaveCount(1);
    await expect(odpowiedzi.getByText('Żadne pytanie nie czeka na odpowiedź.')).toBeVisible();

    await odpowiedzNie();
    await expect(zatwierdzenie().getByText('3 pozycje z listy „Do obejrzenia” czekają na sprawdzenie.')).toBeVisible();
    await expect(przyciskZatwierdz()).toBeDisabled();
    await sprawdzWyjatek('Nowy dostawca');
    await sprawdzWyjatek('Nietypowa kwota');
    // Klient odpowiedział „Podwykonawca, mam rachunek”, a rachunku nie dodał (Z-165).
    await sprawdzWyjatek('Klient ma rachunek na 2 300,00 zł');
    await expect(sekcja('Do obejrzenia').getByText('Nie ma nic do obejrzenia w tym miesiącu.')).toBeVisible();

    const spoleczne = skladka('Składki społeczne ZUS');
    // Dopóki stawki ZUS na ten rok nie mają podpisu księgowej, program nie poda kwoty i nie pozwoli zatwierdzić.
    // Ten sam warunek mają dane demo (`kwotyBiuraDemo`); po podpisie program ma swoją kwotę i tej blokady już nie ma.
    if (brakujace(Number(MIESIAC.slice(0, 4)), ['zus']).some((b) => b.powod !== 'brak_liczby')) {
      await expect(spoleczne.getByText(/^Brak kwoty\./)).toBeVisible();
      await expect(zatwierdzenie().getByText('Wpisz kwotę: składki społeczne ZUS.', { exact: true })).toBeVisible();
      // Została już tylko brakująca kwota: wyjątki są sprawdzone, a na pytania jest „Nie”.
      await expect(zatwierdzenie().getByText(/do obejrzenia/i)).toHaveCount(0);
      await expect(zatwierdzenie().getByRole('radio', { name: 'Nie', exact: true, checked: false })).toHaveCount(0);
      await expect(przyciskZatwierdz()).toBeDisabled();
    }
    const pole = spoleczne.getByRole('textbox', { name: 'Kwota z programu biura, w złotych' });
    await czekajNaReact(pole);
    await pole.fill('420,86');
    await spoleczne.getByRole('button', { name: 'Zapisz kwotę składek społecznych' }).click();
    // Ten przycisk jest dopiero po zapisie; samą kwotę po podpisie stawek pokazywałby też program.
    await expect(spoleczne.getByRole('button', { name: 'Wycofaj kwotę składek społecznych' })).toBeVisible();
    await expect(spoleczne.getByText('420,86 zł, termin 21.12.2026')).toBeVisible();
    await expect(skladka('Składka zdrowotna').getByText('498,35 zł, termin 21.12.2026')).toBeVisible();
    await zatwierdz();
  });

  test('druga działalność z kwotami z programu biura: nic do obejrzenia, zatwierdzenie', async () => {
    const id = FIRMY_DEMO.find((f) => f.nazwa === DRUGA)!.id;
    await otworzKlienta({ id, nazwa: DRUGA });
    await expect(sekcja('Do obejrzenia').getByText('Nie ma nic do obejrzenia w tym miesiącu.')).toBeVisible();
    await expect(skladka('Składki społeczne ZUS').getByText('420,86 zł, termin 21.12.2026')).toBeVisible();
    await expect(skladka('Składka zdrowotna').getByText('858,94 zł, termin 21.12.2026')).toBeVisible();
    await zatwierdz();
  });

  test('kontrola JPK spółki: 86 z 87 zgodne, wynik trafia na listę kontrolną', async () => {
    await otworzKlienta(SPOLKA);
    await kliknij(tresc().getByRole('link', { name: 'Porównaj plik JPK_V7M z fakturami z KSeF' }));
    await page.waitForURL((url) => url.pathname === `/biuro/klient/${SPOLKA.id}/kontrola-jpk`);
    await expect(page.getByRole('heading', { level: 1, name: 'Kontrola JPK' })).toBeVisible();
    const plik = page.getByLabel('Plik JPK_V7M z programu biura');
    await czekajNaReact(plik);
    await plik.setInputFiles(plikJpk());
    await expect(tresc().getByText('Wynik dla pliku spolka.xml')).toBeVisible();

    const potwierdzenia = sekcja('Potwierdzenia biura').getByRole('checkbox');
    await expect(potwierdzenia).toHaveCount(3);
    for (const pole of await potwierdzenia.all()) await kliknij(pole);
    await expect(tresc().locator('[data-podsumowanie]')).toHaveText('86 z 87 zgodne; jednej faktury z KSeF nie ma w pliku');

    await tresc().getByRole('button', { name: 'Zapisz wynik' }).click();
    await expect(tresc().getByText('Wynik jest zapisany na liście kontrolnej klienta.')).toBeVisible();
    await kliknij(tresc().getByRole('link', { name: 'Miesiąc klienta', exact: true }));
    await expect(tresc().locator('[data-wiersz="kontrola_jpk"]')).toContainText('86 z 87 zgodne');
  });

  test('„Wyślij klientom” wysyła kwoty obu działalności', async () => {
    await zMenu('Klienci', '/biuro/klienci');
    await kliknij(tresc().getByRole('button', { name: 'Wyślij klientom', exact: true }));
    const okno = page.getByRole('dialog', { name: `Kwoty za ${monthLabel(MIESIAC)}` });
    await expect(okno.getByText('Sprawdzam, które kwoty można wysłać…')).toBeHidden();
    // `toContainText`, bo po 21 grudnia 2026 r. okno dopisuje „termin minął”.
    const firma = (nazwa: string) => okno.locator('[data-firma]').filter({ hasText: nazwa });
    await expect(okno.locator('[data-firma]')).toHaveCount(2);
    await expect(firma(KLIENT.nazwa)).toContainText('społeczne 420,86 zł, zdrowotna 498,35 zł, termin 21.12.2026');
    await expect(firma(DRUGA)).toContainText('społeczne 420,86 zł, zdrowotna 858,94 zł, termin 21.12.2026');
    await okno.getByRole('button', { name: 'Wyślij kwoty', exact: true }).click();
    await expect(okno.getByText('Kwoty wysłane, klient dostał powiadomienie: 1')).toBeVisible();
    await expect(okno.getByText('Kwoty wysłane, ale nikt ich jeszcze nie zobaczy: 1')).toBeVisible();
    await okno.getByRole('button', { name: 'Zamknij', exact: true }).first().click();
    await expect(okno).toBeHidden();
  });

  test('klient widzi kwoty z terminami i oznacza je jako zapłacone', async () => {
    const wyslane = await kwotyKlienta();
    if (wyslane.biuro === null || wyslane.stan !== 'wyslane') throw new Error(`Klient nie ma wysłanych kwot: ${JSON.stringify(wyslane)}`);
    expect(wyslane.mozeOznaczycZaplate).toBe(true);
    const skladki = wyslane.pozycje.flatMap((p) => (p.stan === 'kwota' ? [p] : []));
    expect(skladki.map(({ rodzaj, kwotaGr, termin, zaplaconoO }) => ({ rodzaj, kwotaGr, termin, zaplaconoO }))).toEqual([
      { rodzaj: 'zus_spoleczne', kwotaGr: SPOLECZNE_GR, termin: TERMIN, zaplaconoO: null },
      { rodzaj: 'zdrowotna', kwotaGr: ZDROWOTNA_KLIENTA_GR, termin: TERMIN, zaplaconoO: null },
    ]);

    for (const { id } of skladki) expect(await klient('POST', `/biuro/kwoty/${id}/zaplata`, { zaplacone: true })).toEqual({ zaplacone: true });
    const po = await kwotyKlienta();
    const zaplacone = 'pozycje' in po ? po.pozycje.flatMap((p) => (p.stan === 'kwota' && p.zaplaconoO !== null ? [p.id] : [])) : [];
    expect(zaplacone).toEqual(skladki.map((p) => p.id));
  });

  test('statystyki mówią, że to liczby przykładowe', async () => {
    await zMenu('Statystyki', '/biuro/statystyki');
    await expect(tresc().getByText('Liczby przykładowe', { exact: true })).toBeVisible();
  });

  test('reset z ekranu „Dane demo” oddaje klientowi oba pytania i zabiera kwoty', async () => {
    await zMenu('Dane demo', '/biuro/dane-demo');
    const reset = sekcja('Reset danych demo');
    const lista = reset.getByRole('combobox', { name: 'Miesiąc demo' });
    await kliknij(lista);
    await page.getByRole('option', { name: monthLabel(MIESIAC), exact: true }).click();
    await expect(lista).toContainText(monthLabel(MIESIAC));
    await kliknij(reset.getByRole('button', { name: 'Zresetuj dane demo', exact: true }));
    await page.getByRole('alertdialog').getByRole('button', { name: 'Zresetuj', exact: true }).click();
    // Najpierw „trwa”: „Dane przywrócone” mogło zostać na ekranie po resecie z poprzedniego przebiegu.
    await expect(reset.getByText(/^Reset trwa od /)).toBeVisible();
    await expect(reset.getByText(/^Dane przywrócone /), 'reset robi worker (`pnpm worker:dev`)').toBeVisible({ timeout: 180_000 });

    await dwaPytania();
    expect(await kwotyKlienta()).toMatchObject({ stan: 'czeka' });
  });
});
