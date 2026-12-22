import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Czeka, aż React podepnie element. Next robi to dopiero po zdarzeniu `load`
 * (w CI 110-180 ms), a `page.goto` kończy się właśnie na `load`: kliknięcie w tej
 * przerwie trafia w sam HTML i przepada bez śladu. React zapisuje wtedy na
 * elemencie pole `__reactProps$…`; strona nie ma na to innego, widocznego znaku.
 */
export async function czekajNaReact(element: Locator): Promise<void> {
  await expect
    .poll(() => element.evaluate((el) => Object.keys(el).some((pole) => pole.startsWith('__reactProps$'))), {
      message: 'React nie podpiął elementu',
    })
    .toBe(true);
}

/** Otwiera menu konta w pasku górnym jednym kliknięciem, gdy przycisk już działa. */
export async function otworzMenuKonta(page: Page): Promise<void> {
  const przycisk = page.getByRole('button', { name: 'Menu konta' });
  await czekajNaReact(przycisk);
  await przycisk.click();
  await expect(page.getByRole('menuitem', { name: 'Wyloguj' })).toBeVisible();
}
