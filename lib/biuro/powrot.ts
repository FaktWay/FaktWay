/**
 * Powrót z dokumentu do „Miesiąca klienta” (Z-116). Adres dokumentu niesie sam miesiąc
 * (`?miesiac=RRRR-MM`), a ścieżkę układa serwer z firmy dokumentu, więc parametrem
 * nie da się nikogo wysłać pod inny adres.
 *
 * „Wydatki” i „Ewidencja” (Z-148) mają w adresie własny miesiąc, który wybiera się także na zwykłej liście,
 * więc miesiąc powrotu niosą osobno (`?powrot=RRRR-MM`).
 */

import { pokazPanelBiura } from './dostep';
import { miesiacBiura, PARAMETR_MIESIACA, PARAMETR_POWROTU } from './stan-miesiaca';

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

/** To samo z miesiącem: formularz nowego kosztu proponuje z niego datę. */
export async function powrotZDokumentu(tenantId: string, parametry: ParametryPowrotu): Promise<{ href: string; miesiac: string } | null> {
  const href = await powrotDoMiesiacaKlienta(tenantId, parametry);
  const miesiac = (await parametry)?.[PARAMETR_MIESIACA];
  return href === null || typeof miesiac !== 'string' ? null : { href, miesiac };
}

const zPowrotem = (miesiac: string) => `${PARAMETR_POWROTU}=${miesiac}`;

/** Wydatki klienta za miesiąc z ekranu biura. */
export const adresWydatkow = (miesiac: string) => `/expenses?${PARAMETR_MIESIACA}=${miesiac}&${zPowrotem(miesiac)}`;

/** Ewidencja albo KPiR klienta za `miesiacKsiegi`, z powrotem do miesiąca z ekranu biura. */
export function adresEwidencji(miesiacKsiegi: string, miesiac: string): string {
  const [rok, nr] = miesiacKsiegi.split('-');
  return `/reports/ewidencja?month=${Number(nr)}&year=${rok}&${zPowrotem(miesiac)}`;
}

/** Powrót z listy: adres „Miesiąca klienta”, jego miesiąc i parametr do linków, które zostają na tej liście. */
export interface PowrotZListy {
  href: string;
  miesiac: string;
  parametr: string;
}

/** Ta sama reguła co przy dokumencie; `null`: zwykły ekran. */
export async function powrotZListy(tenantId: string, parametry: { [PARAMETR_POWROTU]?: string | string[] }): Promise<PowrotZListy | null> {
  const powrot = await powrotZDokumentu(tenantId, Promise.resolve({ [PARAMETR_MIESIACA]: parametry[PARAMETR_POWROTU] }));
  return powrot && { ...powrot, parametr: zPowrotem(powrot.miesiac) };
}
