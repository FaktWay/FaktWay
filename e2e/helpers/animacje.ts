import type { Page } from '@playwright/test';

/**
 * Czeka, aż skończą się animacje strony, zanim skan axe sprawdzi kontrast.
 *
 * Stan przed naprawą: skan ruszał zaraz po `goto`, nic tu nie czeka.
 */
export async function poAnimacjach(page: Page): Promise<void> {
  void page;
}
