/**
 * Powrót z dokumentu do „Miesiąca klienta” (Z-116). Adres dokumentu niesie miesiąc (`?miesiac=RRRR-MM`) i filtry listy
 * klientów (Z-177), a ścieżkę układa serwer z firmy dokumentu, więc parametrem
 * nie da się nikogo wysłać pod inny adres.
 *
 * „Wydatki” i „Ewidencja” (Z-148) mają w adresie własny miesiąc, który wybiera się także na zwykłej liście,
 * więc miesiąc powrotu niosą osobno (`?powrot=RRRR-MM`).
 */

import { adresKlienta, adresZPowrotem, filtryZAdresu, type ParametryAdresu } from './adresy';
import { klientBiura } from './dostep';
import { miesiacBiura, PARAMETR_MIESIACA, PARAMETR_POWROTU } from './stan-miesiaca';

/** Parametry adresu strony dokumentu; pole opcjonalne, bo testy stron otwierają je bez parametrów. */
export type ParametryPowrotu = Promise<ParametryAdresu> | undefined;

/** Adres „Miesiąca klienta”, jego miesiąc, filtry listy klientów i parametr linku do następnego dokumentu. */
export interface PowrotZDokumentu {
  href: string;
  miesiac: string;
  filtry: string;
  dokument: string;
}

/**
 * `null`: zwykły ekran. O klienta biura pyta dopiero przy poprawnym miesiącu, więc dokument otwarty z listy nie ma dodatkowego
 * odczytu. Po zmianie firmy w menu konta adres dalej ma miesiąc poprzedniej, a nowa bywa spoza biura (Z-177).
 */
async function powrotFirmy(tenantId: string, zAdresu: string | string[] | undefined, parametry: ParametryAdresu): Promise<PowrotZDokumentu | null> {
  // `miesiacBiura` zamienia złą, powtórzoną i przyszłą wartość na domyślny miesiąc: tu taka nie daje powrotu.
  if (typeof zAdresu !== 'string' || miesiacBiura(zAdresu) !== zAdresu) return null;
  if (!(await klientBiura(tenantId))) return null;
  const filtry = filtryZAdresu(parametry);
  return { href: adresKlienta(tenantId, zAdresu, filtry), miesiac: zAdresu, filtry, dokument: `${PARAMETR_MIESIACA}=${zAdresu}${filtry}` };
}

/** Formularz nowego kosztu proponuje datę z tego miesiąca. */
export async function powrotZDokumentu(tenantId: string, parametry: ParametryPowrotu): Promise<PowrotZDokumentu | null> {
  const p = (await parametry) ?? {};
  return powrotFirmy(tenantId, p[PARAMETR_MIESIACA], p);
}

export const powrotDoMiesiacaKlienta = async (tenantId: string, parametry: ParametryPowrotu): Promise<string | null> =>
  (await powrotZDokumentu(tenantId, parametry))?.href ?? null;

/** Wydatki klienta za miesiąc z ekranu biura. */
export const adresWydatkow = (miesiac: string, filtry = '') => adresZPowrotem(`/expenses?${PARAMETR_MIESIACA}=${miesiac}`, miesiac, filtry);

/** Ewidencja albo KPiR klienta za `miesiacKsiegi`, z powrotem do miesiąca z ekranu biura. */
export function adresEwidencji(miesiacKsiegi: string, miesiac: string, filtry = ''): string {
  const [rok, nr] = miesiacKsiegi.split('-');
  return adresZPowrotem(`/reports/ewidencja?month=${Number(nr)}&year=${rok}`, miesiac, filtry);
}

/** Powrót z listy: do tego `parametr` dla linków, które zostają na tej liście. */
export interface PowrotZListy extends PowrotZDokumentu {
  parametr: string;
}

/** Ta sama reguła co przy dokumencie; `null`: zwykły ekran. */
export async function powrotZListy(tenantId: string, parametry: ParametryAdresu): Promise<PowrotZListy | null> {
  const powrot = await powrotFirmy(tenantId, parametry[PARAMETR_POWROTU], parametry);
  return powrot && { ...powrot, parametr: `${PARAMETR_POWROTU}=${powrot.miesiac}${powrot.filtry}` };
}
