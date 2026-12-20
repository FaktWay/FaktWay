import AxeBuilder from '@axe-core/playwright';

import { expect, test } from '../fixtures';

/**
 * Co zostało z ekranu agenta (etap 0, B8).
 *
 * Od 30.08.2026 `/flo` nie ma własnego wątku: przekierowuje na `/dashboard`
 * (`app/(dashboard)/flo/page.tsx`), a pulpit FLO nie pokazuje. Testy wątku
 * (`flo-basic`, `flo-critical`, `flo-a11y`) sprawdzały ekran, którego nie ma,
 * więc zastępują je trzy rzeczy, które nadal działają u klienta:
 *
 *   - samo przekierowanie (stare zakładki, linki z powiadomień),
 *   - parametry zapytania przeżywają przekierowanie, bo `?paragon=` z trasy
 *     udostępniania zdjęcia pokazuje na pulpicie pasek odczytu,
 *   - ustawienia agenta (`/settings/flo`, zakładka „FLO”) bez naruszeń WCAG.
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
    // gdy nie przyjęła pliku; `undo` to parametr z linków powiadomień.
    await page.goto('/flo?paragon=blad&undo=e2e-test');

    await expect(page).toHaveURL(/\/dashboard\?/);
    const url = new URL(page.url());
    expect(url.searchParams.get('paragon')).toBe('blad');
    expect(url.searchParams.get('undo')).toBe('e2e-test');

    const baner = page.getByTestId('odczyt-zdjecia-baner');
    await expect(baner).toHaveAttribute('role', 'alert');
    await expect(baner).toContainText('Nie udało się przyjąć tego zdjęcia');
  });

  test('ustawienia agenta nie mają naruszeń WCAG A/AA', async ({
    authenticatedContext,
  }) => {
    const page = await authenticatedContext.newPage();
    await page.goto('/settings/flo');
    await expect(page.getByText('Cisza nocna')).toBeVisible();

    const results = await new AxeBuilder({ page })
      .withTags(WCAG_TAGS)
      .analyze();

    expect(results.violations).toEqual([]);
  });
});
