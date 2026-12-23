import { expect, test, type Page } from '@playwright/test';

import { cleanupUser, seedUserWithOrg, type SeededUser } from '../helpers/db-seed';
import { czekajNaReact } from '../helpers/hydratacja';
import { fictionalNip, uniqueEmail } from '../helpers/test-data';

/**
 * Z-056: przeglądarka pamięta firmę, do której ta osoba nie ma już dostępu
 * (odebrany dostęp albo wspólny komputer), a ma inną. Ma dostać swoją firmę
 * z treścią i menu. Test w przeglądarce, bo przy przejściu wewnątrz aplikacji
 * Next nie pobiera ponownie ramki panelu: samo przekierowanie zostawiało pustą
 * stronę, choć adres i ciasteczko były dobre.
 */
test.describe('Nieaktualna firma w przeglądarce', { tag: '@dymny' }, () => {
  test.describe.configure({ mode: 'serial' });

  const CUDZA = '99999999-9999-4999-8999-999999999999';
  let email: string | undefined;
  let user: SeededUser;
  let page: Page;

  const ustawCudza = (adres: string) =>
    page.context().addCookies([{ name: 'ksef.active_org', value: CUDZA, url: adres, httpOnly: true, sameSite: 'Lax' }]);
  const firma = async () => (await page.context().cookies()).find((c) => c.name === 'ksef.active_org')?.value;

  test.beforeAll(async ({ browser, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'jak zestaw dymny: tylko Chromium');
    email = uniqueEmail('e2e-nieaktualna-firma');
    user = await seedUserWithOrg({ email, nip: fictionalNip(), companyName: 'E2E Moja Firma Sp. z o.o.' });
    page = await browser.newPage({ baseURL });
    // Jak w `00-dymny.spec.ts`: build produkcyjny bez klucza Turnstile odmawia logowania.
    const origin = new URL(baseURL ?? 'http://localhost:3100').origin;
    await page.route(
      (url) => url.origin === origin,
      (route) => route.continue({ headers: { ...route.request().headers(), 'x-turnstile-bypass': '1' } }),
    );
  });

  test.afterAll(async () => {
    await page?.close();
    if (email) await cleanupUser(email);
  });

  test('logowanie pokazuje pulpit własnej firmy', async () => {
    await page.goto('/login');
    await ustawCudza(page.url());
    await czekajNaReact(page.locator('#email'));
    await page.locator('#email').fill(user.email);
    await page.locator('#password').fill(user.password);
    await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
    await page.waitForURL(/\/dashboard/);
    await expect(page.locator('#tresc').getByText('Faktury w KSeF').first()).toBeVisible();
    expect(await firma()).toBe(user.tenantId);
  });

  test('przejście z menu pokazuje stronę we własnej firmie', async () => {
    const link = page.locator('a[href="/contractors"]:visible').first();
    await czekajNaReact(link);
    await ustawCudza(page.url());
    await link.click();
    await page.waitForURL(/\/contractors/);
    await expect(page.locator('#tresc').getByRole('heading', { name: 'Kontrahenci' }).first()).toBeVisible();
    await expect.poll(firma).toBe(user.tenantId);
  });
});
