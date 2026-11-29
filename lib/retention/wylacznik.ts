import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import type { GlobalFlag } from '@/lib/feature-flags/types';

/**
 * Wyłącznik nowych zasad retencji D40 (krok O3): usunięcie faktury najwcześniej
 * 10 lat od końca roku wystawienia i dopiero 90 dni po uprzedzeniu mailem.
 * WŁĄCZNIK, nie hamulec: brak wiersza `retentionEndOfYearEnabled` w
 * `global_feature_flags`, `false` albo zły typ znaczą, że działa dotychczasowa
 * reguła. Migracji wiersza nie ma. Włączenie dopiero po potwierdzeniu D40 przez
 * prawnika i zmianie regulaminu oraz polityki prywatności (Bartosz).
 * Odczyt rozstrzygający: błąd odczytu rzuca, bo przy „nie wiem” job retencji nie
 * ma prawa usuwać (zasady D40 są ostrzejsze od dotychczasowych).
 */
export const FLAGA_RETENCJI_D40 = 'retentionEndOfYearEnabled' as const satisfies GlobalFlag;

export async function czyRetencjaD40Wlaczona(): Promise<boolean> {
  return getGlobalFlagForExecution(FLAGA_RETENCJI_D40);
}
