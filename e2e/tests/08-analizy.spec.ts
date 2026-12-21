import AxeBuilder from '@axe-core/playwright';

import { test, expect } from '../fixtures';

/**
 * Plan Finora E7: `/analizy/sprzedaz` i `/analizy/koszty` (P10, P11) na
 * świeżym koncie — nagłówek, wybór miesiąca, puste stany z §7.3 zamiast
 * pustych wykresów, przełącznik „Sprzedaż | Koszty” (od 21.10.2026 jedna
 * pozycja menu „Analizy”) i audyt WCAG 2.1 AA (jak 06).
 */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * Świeża firma testu nie ma weryfikacji KSeF, więc Analizy pokazują dane
 * przykładowe z plakietką (`lib/demo/tryb-danych.ts`, decyzja z 21.10.2026),
 * a nie puste stany. Puste stany po weryfikacji wymagają zasiania firmy po
 * weryfikacji KSeF: osobne zadanie (C1, `docs/runbooks/e2e-noc.md`).
 */
const PLAKIETKA = 'Dane przykładowe';

test.describe('Analizy (plan Finora E7)', () => {
  test('/analizy/sprzedaz przed weryfikacją KSeF: dane przykładowe z plakietką', async ({ authenticatedContext }) => {
    const page = await authenticatedContext.newPage();
    await page.goto('/analizy/sprzedaz');
    await expect(page.getByRole('heading', { level: 1, name: 'Analiza sprzedaży' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Wybierz miesiąc' })).toBeVisible();
    await expect(page.getByText(PLAKIETKA, { exact: true }).first()).toBeVisible();
    // Świadoma zmiana: Analizy 1:1 z Finory (21.10.2026) — dodatkowy wiersz
    // („Klienci: rośnie” / „Klienci: spada”) nie jest renderowany; siatka to
    // 9 kart Monthly Analytics.
    await expect(page.getByText('Klienci: rośnie')).toHaveCount(0);
    await page.close();
  });

  // Świadoma zmiana: Analizy 1:1 z Finory (21.10.2026) — jedna pozycja menu
  // „Analizy”, a analizę kosztów otwiera przełącznik „Sprzedaż | Koszty”.
  test('przełącznik „Sprzedaż | Koszty” prowadzi do analizy kosztów', async ({ authenticatedContext }) => {
    const page = await authenticatedContext.newPage();
    await page.goto('/analizy/sprzedaz');
    const tryb = page.getByRole('navigation', { name: 'Rodzaj analizy' });
    await expect(tryb.getByRole('link', { name: 'Sprzedaż' })).toHaveAttribute('aria-current', 'page');
    await tryb.getByRole('link', { name: 'Koszty' }).click();
    await expect(page).toHaveURL(/\/analizy\/koszty$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Analiza kosztów' })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Rodzaj analizy' }).getByRole('link', { name: 'Koszty' }),
    ).toHaveAttribute('aria-current', 'page');
    await page.close();
  });

  test('/analizy/koszty przed weryfikacją KSeF: dane przykładowe, miesiąc z adresu', async ({ authenticatedContext }) => {
    const page = await authenticatedContext.newPage();
    await page.goto('/analizy/koszty?miesiac=1999-01');
    await expect(page.getByRole('heading', { level: 1, name: 'Analiza kosztów' })).toBeVisible();
    // Miesiąc spoza wyboru → bieżący, bez błędu strony.
    await expect(page.getByText('Trend wydatków')).toBeVisible();
    await expect(page.getByText(PLAKIETKA, { exact: true }).first()).toBeVisible();
    await page.close();
  });

  for (const path of ['/analizy/sprzedaz', '/analizy/koszty']) {
    test(`a11y zalogowana: ${path}`, async ({ authenticatedContext }) => {
      const page = await authenticatedContext.newPage();
      await page.goto(path);
      const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
      expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
      await page.close();
    });
  }
});
