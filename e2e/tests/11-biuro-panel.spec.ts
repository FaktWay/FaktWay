import { expect, test, type Locator, type Page } from '@playwright/test';

import { monthLabel, shiftMonth } from '../../lib/expenses/month';
import { omijajTurnstile } from '../helpers/auth';
import { biuroDemoE2E, type BiuroDemoE2E, type DaneBiuraDemo } from '../helpers/biuro-demo';
import { czekajNaReact } from '../helpers/hydratacja';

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
    testInfo.setTimeout(300_000);
    demo = biuroDemoE2E();
    dane = await demo.gotowe;
    page = await browser.newPage({ baseURL });
    page.on('pageerror', (e) => bledy.push(`wyjątek: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') bledy.push(`konsola: ${m.text()} (${m.location().url})`);
    });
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
    await page?.close();
    await demo?.sprzatnij();
  });

  test('logowanie formularzem prowadzi do panelu biura', async () => {
    test.setTimeout(150_000);
    await page.goto('/login');
    await czekajNaReact(page.locator('#email'));
    await page.locator('#email').fill(dane.email);
    // `fill` wpisałby hasło do raportu i logu Playwrighta.
    await page.locator('#password').evaluate((pole: HTMLInputElement, haslo) => {
      pole.value = haslo;
      pole.dispatchEvent(new Event('input', { bubbles: true }));
    }, dane.haslo);
    await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
    await page.waitForURL(/\/(biuro|dashboard)(\?|$)/);

    // Pulpit zamiast panelu: serwer pamięta jeszcze wyłączoną flagę (do 60 s) albo sprawdzenie
    // biura trwało ponad 2 s. Link w menu pojawia się, gdy serwer przeczyta flagę od nowa.
    if (new URL(page.url()).pathname !== '/biuro') {
      const link = page.getByRole('link', { name: 'Panel biura', exact: true });
      await expect(async () => {
        await page.goto('/dashboard');
        await expect(page.getByRole('navigation', { name: 'Nawigacja główna' })).toBeVisible();
        expect(await link.count(), 'link do panelu biura w menu').toBeGreaterThan(0);
      }).toPass({ timeout: 90_000 });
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

    const grupa = tresc().getByRole('region', { name: 'Czeka na odpowiedź (9)' });
    czekajaca = await grupa.getByRole('link').first().innerText();
    expect(czekajaca).not.toBe('');
  });

  test('„Klienci” z menu: 60 klientów i ten sam stan firmy co na „Dziś”', async () => {
    await kliknij(menu().getByRole('link', { name: 'Klienci', exact: true }));
    await page.waitForURL(/\/biuro\/klienci(\?|$)/);
    await expect(page.getByRole('heading', { level: 1, name: 'Klienci' })).toBeVisible();
    await expect(tresc().getByText('Liczba klientów: 60', { exact: true })).toBeVisible();

    await wybierz('Stan', 'Czeka na odpowiedź');
    await expect(tresc().getByText('Pokazano 9 z 60 klientów', { exact: true })).toBeVisible();
    await expect(wiersz(czekajaca).locator('[data-etap="pytania"]')).toHaveText('Pytania: do zrobienia');
    await expect(wiersz(czekajaca).locator('[data-braki]')).toContainText('Brakuje: odpowiedzi na');
  });

  test('zmiana miesiąca zmienia dane i zostaje po przejściu na „Dziś”', async () => {
    const poprzedni = shiftMonth(dane.miesiac, -1);
    await wybierz('Miesiąc rozliczenia', monthLabel(poprzedni));
    await page.waitForURL((url) => url.pathname === '/biuro/klienci' && url.searchParams.get('miesiac') === poprzedni);
    await expect(tresc().getByText(`Wszyscy klienci biura, ${monthLabel(poprzedni)}.`)).toBeVisible();
    // Pytania demo dotyczą kosztów z miesiąca demo, więc w poprzednim ta sama firma na nic nie czeka.
    await expect(wiersz(czekajaca).locator('[data-braki]')).toHaveText('Niczego nie brakuje, miesiąc czeka na zatwierdzenie.');

    await kliknij(menu().getByRole('link', { name: 'Dziś', exact: true }));
    await page.waitForURL((url) => url.pathname === '/biuro' && url.searchParams.get('miesiac') === poprzedni);
    await expect(tresc().getByText(`Sprawy klientów biura, ${monthLabel(poprzedni)}.`)).toBeVisible();
    await expect(tresc().locator('[data-podsumowanie] p')).toHaveText([
      '45 działalności: 45 gotowych, 0 czeka na odpowiedź, 0 do Twojej decyzji',
      '15 spółek: żadna nie ma jeszcze kompletu dokumentów',
    ]);
  });
});
