/** Arytmetyka groszowa listy płac (I-1): wszystko na liczbach całkowitych. */
const GROSZE_W_ZLOTYM = 100;
const PB = 10_000;

/** Zaokrągla ułamek licznik/mianownik do całości, połowa w górę (liczby nieujemne). */
export function zaokraglij(licznik: number, mianownik: number): number {
  return Math.floor((licznik * 2 + mianownik) / (mianownik * 2));
}

/** Kwota razy stopa w punktach bazowych, do grosza, połowa w górę. */
export function procent(kwotaGr: number, stopaPb: number): number {
  return zaokraglij(kwotaGr * stopaPb, PB);
}

/** Kwota razy stopa w punktach bazowych, w dół (limity na korzyść pracownika). */
export function procentWDol(kwotaGr: number, stopaPb: number): number {
  return Math.floor((kwotaGr * stopaPb) / PB);
}

/** Do pełnych złotych, połowa złotego w górę; wynik w groszach. */
export function doZlotych(kwotaGr: number): number {
  return zaokraglij(kwotaGr, GROSZE_W_ZLOTYM) * GROSZE_W_ZLOTYM;
}

/** Całkowita z góry: sufit z ilorazu, liczby nieujemne. */
export function sufit(licznik: number, mianownik: number): number {
  return Math.floor((licznik + mianownik - 1) / mianownik);
}

export function calkowita(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}
