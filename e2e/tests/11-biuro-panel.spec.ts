import { expect, test, type Locator, type Page } from '@playwright/test';

import { monthLabel, shiftMonth } from '../../lib/expenses/month';
import { omijajTurnstile } from '../helpers/auth';
import { biuroDemoE2E, zbierajBledy, type BiuroDemoE2E, type DaneBiuraDemo } from '../helpers/biuro-demo';
import { czekajNaReact } from '../helpers/hydratacja';
import { sprawdzListeZWaskimPrzyciskiem } from '../helpers/lista-wyboru';

/**
 * Panel biura w zestawie dymnym (Z-097): droga pracownika biura na jednej karcie.
 * Logowanie, „Dziś”, „Klienci” z menu, zmiana miesiąca i powrót na „Dziś”.
 *
 * Liczby są wpisane wprost i pochodzą z tabeli stanów w docs/runbooks/biuro-demo.md.
 * Dane, flagę i sprzątanie robi `helpers/biuro-demo.ts`.
 */
test.describe('Panel biura', { tag: '@dymny' }, () => {
  test.describe.configure({ mode: 'serial' });

  let demo: BiuroDemoE2E | undefined;
  let dane: DaneBiuraDemo;
  let page: Page;
  /** Firma, która na „Dziś” czeka na odpowiedź. */
  let czekajaca: string;
  const bledy: string[] = [];

  const tresc = () => page.locator('#tresc');
  const menu = () => page.getByRole('navigation', { name: 'Panel biura' });
  const wiersz = (firma: string) =>
    tresc().getByRole('row').filter({ has: page.getByRole('link', { name: firma, exact: true }) });

  async function kliknij(element: Locator): Promise<void> {
    await czekajNaReact(element);
    await element.click();
  }

  /** Lista wyboru: miesiąc albo filtr tablicy. */
  async function wybierz(lista: string, pozycja: string): Promise<void> {
    await kliknij(page.getByRole('combobox', { name: lista, exact: true }));
    await page.getByRole('option', { name: pozycja }).click();
  }

  test.beforeAll(async ({ browser, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'zestaw dymny biegnie tylko w Chromium');
    // Zwykle kilka sekund; zapas na czekanie, aż inny przebieg odda biuro demo.
    testInfo.setTimeout(600_000);
    demo = biuroDemoE2E();
    dane = await demo.gotowe;
    page = await browser.newPage({ baseURL });
    zbierajBledy(page, baseURL, bledy);
    // Podpowiedź biometrii na /login pyta serwer, a build produkcyjny pod http odpowiada 503
    // i Chromium pisze błąd w konsoli. Biometrię sprawdza `09-biometria.spec.ts`.
    await page.addInitScript(() => {
      if (window.PublicKeyCredential) window.PublicKeyCredential.isConditionalMediationAvailable = async () => false;
    });
    // Konto demo ma stały adres e-mail, a limit to 5 logowań na 15 minut z jednego IP: każdy przebieg ma własne.
    await page.setExtraHTTPHeaders({ 'x-real-ip': `198.51.100.${1 + Math.floor(Math.random() * 250)}` });
    await omijajTurnstile(page, baseURL);
  });

  test.afterEach(async () => {
    if (!page) return;
    // Komunikat panelu o nieudanym odczycie, także obok poprawnych danych.
    await expect(page.getByText(/nie udało się/i)).toHaveCount(0);
    expect(bledy, 'błędy w konsoli przeglądarki').toEqual([]);
  });

  test.afterAll(async ({}, testInfo) => {
    testInfo.setTimeout(120_000);
    try {
      await page?.close();
    } finally {
      await demo?.sprzatnij();
    }
  });

  test('logowanie formularzem prowadzi do panelu biura', async () => {
    test.setTimeout(150_000);
    await page.goto('/login');
    await czekajNaReact(page.locator('#email'));
    await page.locator('#email').fill(dane.email);
    const wpiszHaslo = (haslo: string) =>
      // `fill` wpisałby hasło do raportu i logu Playwrighta.
      page.locator('#password').evaluate((pole: HTMLInputElement, wartosc) => {
        pole.value = wartosc;
        pole.dispatchEvent(new Event('input', { bubbles: true }));
      }, haslo);
    await wpiszHaslo(dane.haslo);
    try {
      await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
      await page.waitForURL(/\/(biuro|dashboard)(\?|$)/);
    } catch (e) {
      // Po błędzie Playwright zapisuje w `test-results` treść strony razem z wartościami pól.
      if (new URL(page.url()).pathname === '/login') await wpiszHaslo('').catch(() => {});
      throw e;
    }

    // Pulpit zamiast panelu: serwer pamięta jeszcze wyłączoną flagę (do 60 s) albo sprawdzenie
    // biura trwało ponad 2 s. Link w menu pojawia się, gdy serwer przeczyta flagę od nowa.
    if (new URL(page.url()).pathname !== '/biuro') {
      const link = page.getByRole('link', { name: 'Panel biura', exact: true });
      await expect(async () => {
        await page.goto('/dashboard');
        await expect(page.getByRole('navigation', { name: 'Nawigacja główna' })).toBeVisible();
        expect(await link.count(), 'link do panelu biura w menu').toBeGreaterThan(0);
      }).toPass({ timeout: 90_000, intervals: [3_000] });
      await kliknij(link);
      await page.waitForURL(/\/biuro(\?|$)/);
    }
    await expect(page.getByRole('heading', { level: 1, name: 'Dziś' })).toBeVisible();
  });

  test('„Dziś” pokazuje miesiąc i podsumowanie z danych demo', async () => {
    await expect(tresc().getByText(`Sprawy klientów biura, ${monthLabel(dane.miesiac)}.`)).toBeVisible();
    await expect(tresc().locator('[data-podsumowanie] p')).toHaveText([
      '45 działalności: 31 gotowych, 9 czeka na odpowiedź, 5 do Twojej decyzji',
      '15 spółek: 12 ma komplet dokumentów',
    ]);

    const grupa = tresc().getByRole('region', { name: 'Czeka na klienta (9)' });
    czekajaca = await grupa.getByRole('link').first().innerText();
    expect(czekajaca).not.toBe('');
  });

  test('liczba gotowych, klient i „Następny gotowy klient”, a lista wraca z filtrem (Z-173)', async () => {
    test.setTimeout(120_000);
    await kliknij(tresc().getByRole('link', { name: '31 gotowych', exact: true }));
    await expect(tresc().getByText('Pokazano 31 z 60 klientów', { exact: true })).toBeVisible();
    // Na szerokim ekranie lista jest tabelą, a nazwa firmy stoi za polem do zaznaczania (Z-180).
    const gotowi = await tresc().locator('tbody tr td:nth-child(2) a').allInnerTexts();
    expect(gotowi).toHaveLength(31);

    await kliknij(tresc().getByRole('link', { name: gotowi[0]!, exact: true }));
    await expect(page.getByRole('heading', { level: 1, name: gotowi[0]!, exact: true })).toBeVisible();
    // Przewija się tylko treść, nie cała ramka: inaczej pod stopką zostaje puste miejsce (Z-169).
    await expect.poll(() => tresc().evaluate((ramka) => ramka.scrollHeight - ramka.clientHeight)).toBe(0);
    for (const nazwa of gotowi.slice(1, 4)) {
      const link = tresc().getByRole('link', { name: 'Następny gotowy klient', exact: true }).first();
      await czekajNaReact(link);
      const od = Date.now();
      await link.click();
      await expect(page.getByRole('heading', { level: 1, name: nazwa, exact: true })).toBeVisible({ timeout: 15_000 });
      // Sam pomiar do logu: maszyna CI bywa zajęta, więc limitu tu nie ma.
      console.info(`[Z-173] od kliknięcia do następnego klienta: ${Date.now() - od} ms`);
      expect(new URL(page.url()).pathname).toMatch(/^\/biuro\/klient\/[0-9a-f-]{36}$/);
    }

    await kliknij(tresc().getByRole('link', { name: 'Wszyscy klienci', exact: true }));
    await expect(tresc().getByText('Pokazano 31 z 60 klientów', { exact: true })).toBeVisible();
  });

  test('„Klienci” z menu: 60 klientów i ten sam stan firmy co na „Dziś”', async () => {
    await kliknij(menu().getByRole('link', { name: 'Klienci', exact: true }));
    await page.waitForURL(/\/biuro\/klienci(\?|$)/);
    await expect(page.getByRole('heading', { level: 1, name: 'Klienci' })).toBeVisible();
    await expect(tresc().getByText('Liczba klientów: 60', { exact: true })).toBeVisible();

    await sprawdzListeZWaskimPrzyciskiem(page, page.getByRole('combobox', { name: 'Stan', exact: true }));
    await wybierz('Stan', 'Czeka na klienta');
    await expect(tresc().getByText('Pokazano 9 z 60 klientów', { exact: true })).toBeVisible();
    await expect(wiersz(czekajaca).locator('[data-etap="pytania"]')).toHaveText('Pytania: do zrobienia');
    await expect(wiersz(czekajaca).locator('[data-etap="dokumenty"]')).toHaveText('Dokumenty: zrobione');
  });

  test('„Moi” zostaje po odświeżeniu i na „Dziś”, a „Wszyscy” przywraca całą listę (Z-180)', async () => {
    const widok = (nazwa: string) => tresc().getByRole('navigation', { name: 'Czyi klienci' }).getByRole('link', { name: nazwa, exact: true });
    await kliknij(widok('Moi'));
    await expect(tresc().getByText('Klienci bez osoby prowadzącej w widoku „Moi”: 5.', { exact: true })).toBeVisible();
    await expect(widok('Moi')).toHaveAttribute('aria-current', 'page');
    // Zapis przy koncie: adres z menu nie niesie widoku.
    await expect.poll(async () => {
      await page.goto('/biuro/klienci');
      return tresc().locator('tbody tr').count();
    }).toBe(25);
    await kliknij(menu().getByRole('link', { name: 'Dziś', exact: true }));
    await expect(tresc().getByText(/^Sprawy Twoich klientów/)).toBeVisible();
    await kliknij(menu().getByRole('link', { name: 'Klienci', exact: true }));
    // Przełącznik jest też na „Dziś”: bez czekania na nową stronę kliknięcie trafiłoby jeszcze w poprzednią.
    await expect(page.getByRole('heading', { level: 1, name: 'Klienci', exact: true })).toBeVisible();
    await kliknij(widok('Wszyscy'));
    await expect(tresc().getByText('Liczba klientów: 60', { exact: true })).toBeVisible();
  });

  test('zmiana miesiąca zmienia dane i zostaje po przejściu na „Dziś”', async () => {
    const poprzedni = shiftMonth(dane.miesiac, -1);
    await wybierz('Miesiąc rozliczenia', monthLabel(poprzedni));
    await page.waitForURL((url) => url.pathname === '/biuro/klienci' && url.searchParams.get('miesiac') === poprzedni);
    await expect(tresc().getByText(`Wszyscy klienci biura, ${monthLabel(poprzedni)}.`)).toBeVisible();
    // Pytanie należy do miesiąca swojego kosztu (00254), a koszty z pytań są tylko w miesiącu demo.
    await expect(wiersz(czekajaca).locator('[data-etap="zatwierdzenie"]')).toHaveText('Zatwierdzenie: do zrobienia');
    await expect(wiersz(czekajaca).locator('[data-etap="pytania"]')).toHaveText('Pytania: zrobione');

    await kliknij(menu().getByRole('link', { name: 'Dziś', exact: true }));
    await page.waitForURL((url) => url.pathname === '/biuro' && url.searchParams.get('miesiac') === poprzedni);
    await expect(tresc().getByText(`Sprawy klientów biura, ${monthLabel(poprzedni)}.`)).toBeVisible();
    await expect(tresc().locator('[data-podsumowanie] p')).toHaveText([
      // W ostatnim miesiącu historii demo każda działalność ma koszt od nowego dostawcy; kosztów spółek program nie ocenia (Z-037).
      '45 działalności: 0 gotowych, 0 czeka na odpowiedź, 45 do Twojej decyzji',
      '15 spółek: żadna nie ma jeszcze kompletu dokumentów',
    ]);
  });
});
