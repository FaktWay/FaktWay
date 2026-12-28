import { expect, test, type Locator, type Page } from '@playwright/test';

import { omijajTurnstile } from '../helpers/auth';
import { cleanupUser, seedExpense, seedUserWithOrg, type SeededUser } from '../helpers/db-seed';
import { czekajNaReact, otworzMenuKonta } from '../helpers/hydratacja';
import { fictionalNip, uniqueEmail } from '../helpers/test-data';

/**
 * Zestaw dymny (etap 0, B8): job „E2E: zestaw dymny” w CI uruchamia na
 * każdym PR tylko testy z tagiem `@dymny` (`scripts/ci/e2e-dymny.sh`).
 *
 * Jedna ścieżka klienta po kolei, na jednej karcie: strona logowania,
 * logowanie hasłem, pulpit, lista faktur, pola kwot (Z-179), wylogowanie. Konto i firma są
 * fikcyjne i znikają po przebiegu. NIP losowy z sumą kontrolną, której urząd
 * nie nadaje (`fictionalNip`), nigdy 1234567890: pod nim stoi lokalna firma
 * dev, a `cleanupUser` usuwa wszystkie firmy konta, także firmę przejętą
 * przez `seedUserWithOrg` po tym samym NIP-ie.
 *
 * Tylko Chromium: zestaw sprawdza ścieżkę, nie przeglądarki.
 */
test.describe('Zestaw dymny', { tag: '@dymny' }, () => {
  test.describe.configure({ mode: 'serial' });

  // Adres znany przed sianiem: gdy sianie padnie po założeniu konta,
  // `afterAll` i tak znajdzie i usunie to konto.
  let email: string | undefined;
  let user: SeededUser;
  let page: Page;

  test.beforeAll(async ({ browser, baseURL }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'zestaw dymny biegnie tylko w Chromium');
    email = uniqueEmail('e2e-dymny');
    user = await seedUserWithOrg({
      email,
      nip: fictionalNip(),
      companyName: 'E2E Dymny Sp. z o.o.',
    });
    page = await browser.newPage({ baseURL });
    await omijajTurnstile(page, baseURL);
  });

  test.afterAll(async () => {
    await page?.close();
    if (email) await cleanupUser(email);
  });

  test('strona logowania się wyświetla', async () => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: /zaloguj/i })).toBeVisible();
    await expect(page.locator('#email')).toBeVisible();
    await expect(page.locator('#password')).toBeVisible();
  });

  test('logowanie hasłem prowadzi na pulpit', async () => {
    await czekajNaReact(page.locator('#email'));
    await page.locator('#email').fill(user.email);
    await page.locator('#password').fill(user.password);
    await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
    await page.waitForURL(/\/dashboard/);
  });

  test('pulpit pokazuje karty bez błędów', async () => {
    await expect(page.getByRole('heading', { name: 'Pulpit' })).toBeAttached();
    // Tuż po wejściu na pulpit w drzewie bywają dwie kopie treści (jedna w `#tresc`,
    // druga z przejścia trasy), więc goły `getByText` łamie tryb ścisły (przebieg
    // 50888188526): tytuł karty w `#tresc`, pierwszy, jak w teście listy faktur niżej.
    await expect(page.locator('#tresc').getByText('Faktury w KSeF').first()).toBeVisible();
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

  // Z-179: kliknięcie w pole z zerem stawiało kursor przed zerem i wpisane 150 dawało 1500.
  // Liczby wpisuje klawiatura: `fill` podmienia całą wartość i tego błędu nie pokazuje.
  const pole = async (selektor: string, naStart: string) => {
    const el = page.locator('#tresc').locator(selektor).first();
    await expect(el).toHaveValue(naStart);
    await czekajNaReact(el);
    return el;
  };
  const kliknijIWpisz = async (el: Locator, liczba: string) => {
    await el.click();
    await page.keyboard.type(liczba);
    await expect(el).toHaveValue(liczba);
  };

  test('nowa faktura: wpisana cena i ilość zastępują liczbę wstawioną przez program', async () => {
    await page.goto('/invoices/new/regular');
    const cena = await pole('input[name="lines.0.unitPriceNet"]', '0');
    const ilosc = await pole('input[name="lines.0.quantity"]', '1');

    await kliknijIWpisz(cena, '150');
    const doZaplaty = page.locator('#tresc').getByText('Do zapłaty', { exact: true }).first().locator('..');
    await expect(doZaplaty).toContainText('184,50');

    // Drugie kliknięcie w to samo pole stawia kursor, więc cyfra dochodzi do kwoty, a nie zastępuje jej.
    await cena.click();
    await page.keyboard.type('7');
    await expect(cena).toHaveValue(/^(7150|1750|1570|1507)$/);
    // I da się poprawić jedną cyfrę: 150 → 250.
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Home');
    await page.keyboard.press('Delete');
    await page.keyboard.type('2');
    await expect(cena).toHaveValue('250');

    await kliknijIWpisz(ilosc, '5');

    // Tab zaznacza całą liczbę jak dotąd.
    await cena.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(cena).toBeFocused();
    await page.keyboard.type('99');
    await expect(cena).toHaveValue('99');
  });

  test('koszt ręczny i zapisany: wpisany VAT to 23, a nie 230', async () => {
    await page.goto('/expenses/new');
    const vat = await pole('#manual-expense-vat', '0');
    await kliknijIWpisz(vat, '23');
    // Wejście przez etykietę pola działa tak samo.
    await page.locator('#tresc').locator('label[for="manual-expense-vat"]').first().click();
    await page.keyboard.type('46');
    await expect(vat).toHaveValue('46');

    const koszt = await seedExpense(user.tenantId, { net: 100, vat: 0, gross: 100, issueDate: '2026-11-12' });
    await page.goto(`/expenses/${koszt}`);
    await kliknijIWpisz(await pole('#expense-vat', '0'), '23');
    // Brutto liczy się samo (punkt 2 zadania).
    await expect(page.locator('#tresc').locator('#expense-gross').first()).toHaveValue('123');
  });

  test('wylogowanie zamyka sesję', async () => {
    await otworzMenuKonta(page);
    await page.getByRole('menuitem', { name: 'Wyloguj' }).click();
    await page.waitForURL(/\/login/);

    await page.goto('/dashboard');
    await page.waitForURL(/\/login/);
  });
});
