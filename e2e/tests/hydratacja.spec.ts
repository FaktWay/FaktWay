import { expect, test } from '../fixtures';
import { czyReactPodpial, otworzMenuKonta } from '../helpers/hydratacja';

/**
 * Regresja testu dymnego „wylogowanie zamyka sesję” (20 i 22.12.2026): strona była
 * już widoczna, ale React jeszcze jej nie podpiął, więc kliknięcie przepadało.
 * Skrypty przychodzą tu 2 s później, żeby ta przerwa była zawsze, nie czasem.
 */
test('menu konta otwiera się jednym kliknięciem, gdy skrypty przychodzą po treści', async ({ authenticatedContext }) => {
  const page = await authenticatedContext.newPage();
  await page.route(/\/_next\/static\/.*\.js/, async (route) => {
    await new Promise((dalej) => setTimeout(dalej, 2_000));
    await route.continue();
  });
  await page.goto('/invoices', { waitUntil: 'commit' });

  // Kontrola: przycisk widać, a kliknięcie przepada, bo React go jeszcze nie podpiął.
  const przycisk = page.getByRole('button', { name: 'Menu konta' });
  const wyloguj = page.getByRole('menuitem', { name: 'Wyloguj' });
  await expect(przycisk).toBeVisible();
  await przycisk.click();
  expect(await czyReactPodpial(przycisk)).toBe(false);
  await expect(wyloguj).toHaveCount(0);

  await otworzMenuKonta(page);
  await expect(wyloguj).toBeVisible();
});
