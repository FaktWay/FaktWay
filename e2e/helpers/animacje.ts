import type { Page } from '@playwright/test';

/**
 * Czeka, aż skończą się animacje strony, zanim skan axe sprawdzi kontrast.
 *
 * Panel wchodzi z animacją `ff-route-enter` (`app/globals.css`:
 * `.ff-route-template` i `.ff-route-content`, opacity od 0 do 1, 220 ms).
 * W jej trakcie tekst jest półprzezroczysty i axe zgłasza fałszywy brak
 * kontrastu (noc 22.12.2026, przebieg 50992555602, `/analizy/koszty`).
 *
 * Czekamy na każdą trwającą animację o skończonym czasie; animacje bez końca
 * (wskaźniki ładowania) pomijamy, bo nie zmieniają kontrastu treści. Strona
 * strumieniowana potrafi wstawić treść, a z nią nową animację, już po
 * pierwszej rundzie, więc sprawdzamy jeszcze raz po dwóch klatkach, aż
 * nic nie trwa. Reguły kontrastu nie wyłączamy: po animacji skan widzi
 * prawdziwe kolory.
 */
export async function poAnimacjach(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const trwajace = () =>
      document.getAnimations().filter((animacja) => {
        if (animacja.playState !== 'running') return false;
        const koniec = animacja.effect?.getComputedTiming().endTime;
        return typeof koniec === 'number' && Number.isFinite(koniec);
      });
    const dwieKlatki = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    for (let runda = 0; runda < 20; runda += 1) {
      await dwieKlatki();
      const lista = trwajace();
      if (lista.length === 0) return;
      await Promise.all(lista.map((animacja) => animacja.finished.catch(() => undefined)));
    }
    throw new Error('poAnimacjach: animacje strony nie skończyły się po 20 rundach');
  });
}
