/**
 * Powrót z dokumentu do „Miesiąca klienta” (Z-116). Adres dokumentu niesie sam miesiąc
 * (`?miesiac=RRRR-MM`), a ścieżkę układa serwer z firmy dokumentu, więc parametrem
 * nie da się nikogo wysłać pod inny adres.
 */

import { pokazPanelBiura } from './dostep';
import { miesiacBiura, PARAMETR_MIESIACA } from './stan-miesiaca';

/** Parametry adresu strony dokumentu; pole opcjonalne, bo testy stron otwierają je bez parametrów. */
export type ParametryPowrotu = Promise<{ [PARAMETR_MIESIACA]?: string | string[] }> | undefined;

/**
 * Adres „Miesiąca klienta” albo `null`: zwykły ekran. O biuro pyta dopiero przy poprawnym
 * miesiącu, więc dokument otwarty z listy nie ma dodatkowego odczytu. Dostęp do samej firmy sprawdza strona docelowa.
 */
export async function powrotDoMiesiacaKlienta(tenantId: string, parametry: ParametryPowrotu): Promise<string | null> {
  const zAdresu = (await parametry)?.[PARAMETR_MIESIACA];
  // `miesiacBiura` zamienia złą, powtórzoną i przyszłą wartość na domyślny miesiąc: tu taka nie daje powrotu.
  if (zAdresu === undefined || miesiacBiura(zAdresu) !== zAdresu) return null;
  if (!(await pokazPanelBiura())) return null;
  return `/biuro/klient/${tenantId}?${PARAMETR_MIESIACA}=${zAdresu}`;
}
