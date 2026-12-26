import { expect, type Locator, type Page } from '@playwright/test';

import { czekajNaReact } from './hydratacja';

/**
 * Otwarta lista wyboru (`components/ui/select.tsx`) pokazuje cały tekst każdej opcji i mieści się w oknie. Lista chowa to, co
 * wystaje w bok, więc ucięty tekst widać tylko z położenia: `scrollWidth` bywa wtedy równe szerokości listy.
 */
export async function oczekujPelnychOpcji(page: Page): Promise<void> {
  const lista = page.locator('[data-slot="select-content"]').filter({ visible: true });
  await expect(lista).toHaveCount(1);
  // `poll`: lista ustawia się w kilku krokach i rośnie w animacji otwarcia.
  await expect
    .poll(
      () =>
        lista.evaluate((el) => {
          const ramka = el.getBoundingClientRect();
          const opcje = [...el.querySelectorAll('[role="option"]')];
          const uciete = opcje.filter((opcja) => {
            const tekst = document.createRange();
            tekst.selectNodeContents(opcja.firstElementChild ?? opcja);
            const { left, right } = tekst.getBoundingClientRect();
            return left < ramka.left - 1 || right > ramka.right + 1;
          });
          return {
            jestOpcja: opcje.length > 0,
            uciete: uciete.map((opcja) => opcja.textContent),
            wOknie: ramka.left >= 0 && ramka.right <= document.documentElement.clientWidth,
          };
        }),
      { message: 'lista wyboru ucina opcje albo wystaje poza okno' },
    )
    .toEqual({ jestOpcja: true, uciete: [], wOknie: true });
}

/**
 * Lista ma pokazać całe opcje także wtedy, gdy przycisk jest od nich węższy (np. krótka wybrana wartość w formularzu korekty, Z-076).
 * Przycisk zwężamy sami, sprawdzamy listę i zamykamy ją bez wyboru.
 */
export async function sprawdzListeZWaskimPrzyciskiem(page: Page, przycisk: Locator): Promise<void> {
  await czekajNaReact(przycisk);
  await przycisk.evaluate((el: HTMLElement) => void (el.style.width = '6rem'));
  await przycisk.click();
  await oczekujPelnychOpcji(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await przycisk.evaluate((el: HTMLElement) => void el.style.removeProperty('width'));
}
