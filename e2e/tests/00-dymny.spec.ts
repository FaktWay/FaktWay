import { expect, test, type Page } from '@playwright/test';

import { cleanupUser, seedUserWithOrg, type SeededUser } from '../helpers/db-seed';
import { TEST_NIP_SELLER, uniqueEmail } from '../helpers/test-data';

/**
 * Zestaw dymny (etap 0, B8): job „E2E: zestaw dymny” w CI uruchamia na
 * każdym PR tylko testy z tagiem `@dymny` (`scripts/ci/e2e-dymny.sh`).
 *
 * Jedna ścieżka klienta po kolei, na jednej karcie: strona logowania,
 * logowanie hasłem, pulpit, lista faktur, wylogowanie. Konto i firma są
 * fikcyjne (NIP 1234567890) i znikają po przebiegu.
 *
 * Tylko Chromium: wszystkie projekty dzieliłyby jedną firmę o tym samym NIP,
 * a sprzątanie jednego projektu kasowałoby ją drugiemu.
 */
test.describe('Zestaw dymny', { tag: '@dymny' }, () => {
  test.describe.configure({ mode: 'serial' });

  let user: SeededUser;
  let page: Page;

  test.beforeAll(async ({ browser, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'zestaw dymny biegnie tylko w Chromium');
    user = await seedUserWithOrg({
      email: uniqueEmail('e2e-dymny'),
      nip: TEST_NIP_SELLER,
      companyName: 'E2E Dymny Sp. z o.o.',
    });
    page = await browser.newPage({ baseURL });
    // Build produkcyjny bez klucza Turnstile odmawia logowania; serwer CI ma
    // LOAD_TEST_MODE, więc nagłówek omija sprawdzenie (`lib/security/turnstile.ts`).
    // Tylko żądania do aplikacji, nie do Supabase.
    const origin = new URL(baseURL ?? 'http://localhost:3100').origin;
    await page.route(
      (url) => url.origin === origin,
      (route) => route.continue({ headers: { ...route.request().headers(), 'x-turnstile-bypass': '1' } }),
    );
  });

  test.afterAll(async () => {
    await page?.close();
    if (user) await cleanupUser(user.email);
  });

  test('strona logowania się wyświetla', async () => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: /zaloguj/i })).toBeVisible();
    await expect(page.locator('#email')).toBeVisible();
    await expect(page.locator('#password')).toBeVisible();
  });

  test('logowanie hasłem prowadzi na pulpit', async () => {
    await page.locator('#email').fill(user.email);
    await page.locator('#password').fill(user.password);
    await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
    await page.waitForURL(/\/dashboard/);
  });

  test('pulpit pokazuje karty bez błędów', async () => {
    await expect(page.getByRole('heading', { name: 'Pulpit' })).toBeAttached();
    await expect(page.getByText('Faktury w KSeF')).toBeVisible();
    // Karta, której loader padł, pokazuje odnośnik do Przepływów.
    await expect(page.getByRole('link', { name: 'Sprawdź w Przepływach' })).toHaveCount(0);
  });

  test('lista faktur się wyświetla', async () => {
    await page.goto('/invoices');
    await expect(page.getByRole('heading', { name: 'Faktury wystawione' })).toBeAttached();
    // Pusty stan pojawia się dopiero po udanym odczycie listy. W trakcie
    // przejścia trasy w drzewie bywają dwie kopie treści, stąd `first()`.
    await expect(page.locator('#tresc').getByText('Brak faktur wystawionych').first()).toBeVisible();
  });

  test('wylogowanie zamyka sesję', async () => {
    await page.getByRole('button', { name: 'Menu konta' }).click();
    await page.getByRole('menuitem', { name: 'Wyloguj' }).click();
    await page.waitForURL(/\/login/);

    await page.goto('/dashboard');
    await page.waitForURL(/\/login/);
  });
});
