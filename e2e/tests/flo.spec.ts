import AxeBuilder from '@axe-core/playwright';

import { expect, test } from '../fixtures';
import { poAnimacjach } from '../helpers/animacje';
import { readMutedUntil, seedSilencedKind } from '../helpers/flo-seed';

/**
 * Co zostało z ekranu agenta (etap 0, B8).
 *
 * Od 30.08.2026 `/flo` nie ma własnego wątku: przekierowuje na `/dashboard`
 * (`app/(dashboard)/flo/page.tsx`), a pulpit FLO nie pokazuje. Testy wątku
 * (`flo-basic`, `flo-critical`, `flo-a11y`) sprawdzały ekran, którego nie ma,
 * więc zastępują je rzeczy, które nadal działają u klienta:
 *
 *   - samo przekierowanie (stare zakładki, linki z powiadomień),
 *   - parametry zapytania przeżywają przekierowanie, bo `?paragon=` z trasy
 *     udostępniania zdjęcia pokazuje na pulpicie pasek odczytu,
 *   - lista wyciszonych rodzajów w `/settings/flo` i „Przywróć”,
 *   - ustawienia agenta (`/settings/flo`, zakładka „FLO”) bez naruszeń WCAG.
 *
 * `?undo=` przekierowanie też zachowuje, ale dziś nic go nie czyta: jedyny
 * odbiorca to nierysowany wątek (`components/flo/thread-client.tsx`).
 */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

test.describe('FLO: przekierowanie i ustawienia', () => {
  test('/flo prowadzi na pulpit', async ({ authenticatedContext }) => {
    const page = await authenticatedContext.newPage();
    await page.goto('/flo');

    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByRole('heading', { name: 'Pulpit' })).toBeAttached();
  });

  test('parametry zapytania przeżywają przekierowanie', async ({
    authenticatedContext,
  }) => {
    const page = await authenticatedContext.newPage();
    // `paragon=blad` wysyła trasa udostępniania zdjęcia (`app/share-target`),
    // gdy nie przyjęła pliku. `undo` przychodzi z linków powiadomień: adres
    // go zachowuje, choć na pulpicie nikt go już nie obsługuje.
    await page.goto('/flo?paragon=blad&undo=e2e-test');

    await expect(page).toHaveURL(/\/dashboard\?/);
    const url = new URL(page.url());
    expect(url.searchParams.get('paragon')).toBe('blad');
    expect(url.searchParams.get('undo')).toBe('e2e-test');

    await expect(page.locator('#tresc').getByTestId('odczyt-zdjecia-baner')).toBeVisible();
    await expect(page.getByTestId('odczyt-zdjecia-baner')).toHaveCount(1);
    const baner = page.getByTestId('odczyt-zdjecia-baner');
    await expect(baner).toHaveAttribute('role', 'alert');
    await expect(baner).toContainText('Nie udało się przyjąć tego zdjęcia');
  });

  test('wyciszony rodzaj spraw jest na liście i da się go przywrócić', async ({
    seededUser,
    authenticatedContext,
  }) => {
    await seedSilencedKind(seededUser.tenantId, 'payment.score');

    const page = await authenticatedContext.newPage();
    await page.goto('/settings/flo');

    const entry = page.getByRole('listitem').filter({ hasText: 'Oceny rzetelności kontrahentów' });
    await expect(entry).toBeVisible();
    await expect(entry).toContainText('Cały rodzaj');

    await entry.getByRole('button', { name: 'Przywróć' }).click();
    await expect(entry).toHaveCount(0);
    // Na buildzie produkcyjnym napis bywa przez chwilę dwa razy (także zaraz
    // po przeładowaniu), choć gotowa strona ma go raz. `toHaveCount(1)` czeka
    // na gotową stronę, a stałe zdublowanie dalej wykryje.
    await expect(page.getByText(/nic nie jest wyciszone/i)).toHaveCount(1);
    await expect.poll(() => readMutedUntil(seededUser.tenantId, 'payment.score')).toBeNull();

    // Po odświeżeniu lista dalej jest pusta: przywrócenie trafiło do bazy.
    await page.reload();
    await expect(page.getByText(/nic nie jest wyciszone/i)).toHaveCount(1);
    await expect(entry).toHaveCount(0);
  });

  test('ustawienia agenta nie mają naruszeń WCAG A/AA', async ({
    authenticatedContext,
  }) => {
    const page = await authenticatedContext.newPage();
    await page.goto('/settings/flo');
    await expect(page.locator('#tresc').getByText('Cisza nocna')).toBeVisible();
    await expect(page.getByText('Cisza nocna')).toHaveCount(1);
    await poAnimacjach(page);

    const results = await new AxeBuilder({ page })
      .withTags(WCAG_TAGS)
      .analyze();

    expect(results.violations).toEqual([]);
  });
});
