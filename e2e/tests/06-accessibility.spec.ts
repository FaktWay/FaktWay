import AxeBuilder from '@axe-core/playwright';

import { test, expect } from '../fixtures';
import { poAnimacjach } from '../helpers/animacje';

/**
 * Automatyczny audit a11y (Faza 32 Krok 1).
 *
 * Skanuje kluczowe strony regułami WCAG 2.0/2.1 poziom A + AA — łapie
 * regresje dostępności przy każdym CI run.
 *
 * Reguły WCAG 2.x A/AA — pełen zakres jaki axe-core potrafi sprawdzić
 * automatycznie (~30-40% kryteriów WCAG; reszta wymaga testu ręcznego
 * screen readerem — patrz instrukcja w raporcie Fazy 32).
 */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/** Strony publiczne — bez logowania. */
const PUBLIC_PAGES = [
  '/',
  '/login',
  '/register',
  '/forgot-password',
  '/pricing',
  '/pomoc',
  // Od 23.10.2026 wszystkie strony przed logowaniem w jednym stylu.
  '/blog',
  '/kontakt',
  '/about',
  '/legal/regulamin',
  '/kalkulator-oszczednosci',
];

/** Strony za loginem — wymagają `authenticatedContext`. */
const AUTHENTICATED_PAGES = [
  '/dashboard',
  '/invoices',
  // Plan Finora E9 (P6).
  '/invoices/recurring',
  '/contractors',
  '/settings',
  '/settings/security',
];

/**
 * C1 (pełny zestaw w nocy): znane błędy produktu, każdy do osobnej naprawy.
 * Skan pomija tylko wskazany element, reszta strony jest sprawdzana dalej.
 * Znacznik „expected fail” na całą stronę ukryłby każde nowe naruszenie,
 * a wynik zależał od chwili skanu i od daty. Po naprawie usuń wpis tutaj
 * i w `docs/runbooks/e2e-noc.md`.
 */
const ZNANE_BLEDY: Record<string, { pomin: string; powod: string }> = {
  '/': {
    // Ozdobny podgląd faktur (`aria-hidden`) w `app/(home)/_components/hero-preview.tsx`.
    // `max-w-5xl`: sam podgląd, nie makieta telefonu niżej (też `aria-hidden` i `isolate`).
    pomin: '[aria-hidden="true"].isolate.max-w-5xl',
    powod: 'data nowej faktury w podglądzie strony głównej ma kontrast 3,74 zamiast 4,5 (podgląd jest ozdobny i animowany)',
  },
  '/dashboard': {
    pomin: '[data-testid="zmiany-2027-baner"] a[target="_blank"]',
    powod: 'link „Źródło: Ministerstwo Finansów” w banerze zmian 2027 (components/dashboard/zmiany-2027-baner.tsx) ma kontrast 4,45 zamiast 4,5',
  },
  '/invoices': {
    pomin: '.ff-section-tabs > a:not([aria-current="page"])',
    powod: 'nieaktywne zakładki list (components/lists/section-tabs.tsx, text-foreground/60) mają kontrast 3,74 zamiast 4,5',
  },
  '/invoices/recurring': {
    pomin: '.ff-section-tabs > a:not([aria-current="page"])',
    powod: 'jak /invoices: nieaktywne zakładki list mają kontrast 3,74',
  },
  '/settings': {
    // Tylko te dwa przełączniki (po etykiecie pola), nie każdy na stronie.
    pomin: '[data-slot="field"]:is(:has(label[for="cash-method"]), :has(label[for="vat-exempt"])) [data-slot="switch"]',
    powod: 'przełączniki metody kasowej i zwolnienia z VAT (components/settings/cash-method-form.tsx, vat-exemption-form.tsx) nie mają nazwy dostępnej',
  },
};

/** Skaner axe dla strony, bez elementu ze znanym błędem (`ZNANE_BLEDY`). */
function skaner(page: import('@playwright/test').Page, path: string): AxeBuilder {
  const builder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  const znany = ZNANE_BLEDY[path];
  return znany ? builder.exclude(znany.pomin) : builder;
}

/**
 * Strony publiczne mają animacje wejścia i odsłaniania przy przewijaniu
 * (`components/site/motion.tsx`). W trakcie animacji tekst jest
 * półprzezroczysty i axe zgłasza fałszywe braki kontrastu, więc przed
 * skanem przewijamy stronę do końca i czekamy, aż wszystko się odsłoni.
 */
async function settleAnimations(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    document.documentElement.style.scrollBehavior = 'auto';
    for (let y = 0; y < document.body.scrollHeight; y += 300) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(1500);
}

test.describe('Accessibility — axe-core WCAG 2.1 AA', () => {
  for (const path of PUBLIC_PAGES) {
    test(`a11y publiczna: ${path}`, async ({ page }) => {
      await page.goto(path);
      await settleAnimations(page);
      const results = await skaner(page, path).analyze();

      // Komunikat z listą naruszeń trafia do raportu testu — łatwiej
      // zdiagnozować niż samo "expected []".
      expect(
        results.violations,
        formatViolations(path, results.violations),
      ).toEqual([]);
    });
  }

  for (const path of AUTHENTICATED_PAGES) {
    test(`a11y zalogowana: ${path}`, async ({ authenticatedContext }) => {
      const page = await authenticatedContext.newPage();
      await page.goto(path);
      // Skan po hydratacji: przed nią część kontrolek ma inne atrybuty
      // (np. przełączniki na /settings), a wynik zależał od chwili skanu.
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
      // Panel wchodzi z animacją (`ff-route-enter`); w jej trakcie tekst jest
      // półprzezroczysty i axe zgłasza fałszywy brak kontrastu.
      await poAnimacjach(page);
      const results = await skaner(page, path).analyze();

      expect(
        results.violations,
        formatViolations(path, results.violations),
      ).toEqual([]);
      await page.close();
    });
  }
});

/** Czytelne podsumowanie naruszeń do komunikatu asercji. */
function formatViolations(
  path: string,
  violations: Awaited<ReturnType<AxeBuilder['analyze']>>['violations'],
): string {
  if (violations.length === 0) return `${path}: brak naruszeń`;
  const lines = violations.map(
    (v) => `  [${v.impact}] ${v.id}: ${v.help} (${v.nodes.length}×)`,
  );
  return `${path} — ${violations.length} naruszeń a11y:\n${lines.join('\n')}`;
}
