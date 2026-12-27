/**
 * Powrót z kosztu na listę, z której go otwarto (Z-179): ten sam miesiąc albo widok „Do opisania” czy „Do zapłaty”.
 * Adres kosztu niesie samą nazwę listy (`?lista=…`), a adres powrotu układa ta funkcja, więc parametrem nie da się nikogo
 * wysłać pod inny adres. `miesiac` w adresie kosztu znaczy co innego: powrót biura do miesiąca klienta (`lib/biuro/powrot.ts`).
 */
import { parseExpenseMonth } from '@/lib/expenses/month';

export const PARAMETR_LISTY = 'lista';

/** Widoki listy bez miesiąca, tak jak nazywa je jej adres (`?filter=…`). */
const WIDOKI = ['unreviewed', 'do-zaplaty'] as const;

/** Lista kosztów: `RRRR-MM` albo widok. */
export type ListaKosztow = string;

/** Adres listy; brak parametru, zła, powtórzona albo przyszła wartość to zwykła lista. */
export function adresListyKosztow(lista: string | string[] | undefined): string {
  if (typeof lista !== 'string') return '/expenses';
  if ((WIDOKI as readonly string[]).includes(lista)) return `/expenses?filter=${lista}`;
  return parseExpenseMonth(lista) === lista ? `/expenses?miesiac=${lista}` : '/expenses';
}
