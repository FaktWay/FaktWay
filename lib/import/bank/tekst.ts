/**
 * Tekst z wyciągów (krok 3.2): czyszczenie pól, sklejanie kawałków stałej
 * długości i zapis do porównań. Bez zależności serwerowych, więc bierze go też
 * ekran (przez `dopasowanie.ts`); odczyt stron kodowych jest w `kodowanie.ts`.
 */

/** Znaki pustego pola i twarda spacja zamieniane na spację, białe znaki zwinięte; pusty napis to `null`. */
export function cleanText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u00A0\u02D9\u00FF]/g, ' ').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

/**
 * Pola dzielone przez bank na kawałki stałej długości (MT940: 27 znaków,
 * Elixir: 35): gdy poprzedni kawałek ma pełną długość, następny jest dalszym
 * ciągiem tego samego słowa i dochodzi bez spacji (PKO BP: „jeżeli pole nie
 * jest puste, poprzednie ma długość 27 znaków”). Krótszy kawałek kończy
 * linię, więc następny dochodzi po spacji. Puste kawałki pomijamy.
 */
export function joinPieces(pieces: readonly string[], width: number): string | null {
  let out = '';
  let previousFull = false;
  for (const piece of pieces) {
    if (cleanText(piece) === null) continue;
    out += out === '' || previousFull ? piece : ` ${piece}`;
    previousFull = piece.length >= width;
  }
  return cleanText(out);
}

/** Wielkie litery bez polskich znaków: do porównań numerów i nazw, nie do wyświetlania. */
export function foldText(value: string): string {
  return value
    .toUpperCase()
    .replace(/Ł/g, 'L')
    .normalize('NFD')
    .replace(/[\u0300-\u036F]/g, '');
}

/** Skrót ulicy, alei, osiedla albo placu przed adresem („ul. Polna 3”); „sklep.pl” to nie plac. */
const SKROT_ULICY = /(?:^|[\s,])(?:UL\.|UL\s|AL\.|OS\.|PL\.)\s*\S/iu;
const KOD_POCZTOWY = /(?:^|[\s,])\d{2}-\d{3}(?![\d-])/u;
/** Ulica z jednego słowa, numer domu i lokalu na końcu: „POLNA 3”, „Długa 5A/12”, „Polna 3 m. 5,”. */
const ULICA_I_NUMER = /[\s,]+[^\s,\d]+\s+\d+\s?\p{L}?(?:\/\d+\s?\p{L}?|\s*(?:M|LOK)\.?\s*\d+\p{L}?)?[\s,]*$/iu;
/** Wspólnotę mieszkaniową odróżnia właśnie adres, więc zostaje cała. */
const WSPOLNOTA = /^WSP[ÓO]LNOTA\s/iu;

/**
 * Nazwa odbiorcy bez adresu. MT940 i CSV PKO BP mają „nazwę i adres” w jednym polu
 * („JAN TESTOWY UL. POLNA 3 00-950 WARSZAWA”), CAMT.053 samą nazwę. Adres poznajemy po
 * skrócie ulicy albo kodzie pocztowym; bez nich napis zostaje cały. Sam adres to `null`.
 */
export function nazwaBezAdresu(value: string | null | undefined): string | null {
  const nazwa = cleanText(value);
  if (nazwa === null || WSPOLNOTA.test(nazwa)) return nazwa;
  const ulica = SKROT_ULICY.exec(nazwa);
  const kod = KOD_POCZTOWY.exec(nazwa);
  if (ulica && (!kod || ulica.index < kod.index)) return bezPrzecinka(nazwa.slice(0, ulica.index));
  if (!kod) return nazwa;
  const przedKodem = nazwa.slice(0, kod.index);
  const bezUlicy = przedKodem.replace(ULICA_I_NUMER, '');
  // „Jan Testowy 3 00-950”: jedno słowo to za mało na nazwę, więc nazwisko nie jest tu ulicą.
  return bezPrzecinka(/\S\s+\S/.test(bezUlicy) ? bezUlicy : przedKodem.replace(/\s+\d+\S*$/, ''));
}

/** Czy bank dokleił do nazwy adres z kodem pocztowym. */
export const maKodPocztowy = (value: string | null): boolean => value !== null && KOD_POCZTOWY.test(value);

const bezPrzecinka = (tekst: string) => cleanText(tekst.replace(/[\s,]+$/, ''));
