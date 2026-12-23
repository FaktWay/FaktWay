export interface FirmaDoSzukania {
  nazwa: string;
  nip: string;
}

/** Wielkość liter, polskie znaki i liczba spacji bez znaczenia. */
const doPorownania = (tekst: string) =>
  tekst.toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim();

/** Cyfry NIP wpisanego z kreskami, spacjami, prefiksem PL albo słowem „NIP” z przodu; `null`, gdy to nie wygląda na NIP. */
function fragmentNip(wpis: string): string | null {
  const cyfry = wpis.replace(/[\s\p{Pd}]/gu, '').replace(/^(nip:?)?(pl)?/i, '');
  return /^\d+$/.test(cyfry) ? cyfry : null;
}

/** Firmy, których nazwa albo NIP zawiera wpisany fragment; pusty wpis to cała lista. */
export function szukajFirm<T extends FirmaDoSzukania>(firmy: readonly T[], wpis: string): readonly T[] {
  const nazwa = doPorownania(wpis);
  if (nazwa === '') return firmy;
  const nip = fragmentNip(wpis);
  return firmy.filter((f) => doPorownania(f.nazwa).includes(nazwa) || (nip !== null && f.nip.includes(nip)));
}
