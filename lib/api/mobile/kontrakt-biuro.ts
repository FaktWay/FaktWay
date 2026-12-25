/**
 * Kontrakt nazwy i logo biura rachunkowego (Z-053). Czyta go też aplikacja przez
 * Metro (`mobile/src/lib/api/kontrakt-biuro.ts`), więc plik nie ma importów
 * (pilnuje `tests/unit/mobile-api-biuro.test.ts`).
 *
 * Obie trasy z nagłówkiem `X-Active-Org`: biuro należy do firmy, nie do konta.
 */

/** Biuro, które prowadzi firmę. */
export interface BiuroFirmy {
  nazwa: string;
  /**
   * Skrót logo albo `null`, gdy biuro nie ma logo. Nowe logo to nowy skrót, więc
   * inny skrót niż zapamiętany znaczy: pobierz `GET /api/mobile/v1/biuro/logo` jeszcze raz.
   */
  logo: string | null;
}

/** `GET /api/mobile/v1/biuro`. `null`: firma nie ma biura albo ta część FaktWay jest wyłączona. */
export interface BiuroOdpowiedz {
  biuro: BiuroFirmy | null;
}

/*
 * `GET /api/mobile/v1/biuro/logo`: bajty obrazka PNG albo JPG (nie JSON), z `ETag`
 * równym skrótowi `logo` w cudzysłowie. Obrazek wolno trzymać w pamięci telefonu,
 * ale przed użyciem trzeba spytać serwer (`Cache-Control: private, no-cache`);
 * `If-None-Match` z tym samym `ETag` daje 304 bez treści. 404 `not_found`: firma
 * bez biura albo biuro bez logo. Przy każdym błędzie obrazka aplikacja pokazuje samą nazwę.
 */

/** Nagłówek obrazka (Z-047): `1`, gdy logo jest białe z przezroczystym tłem i na białej tabliczce by zniknęło. */
export const LOGO_CIEMNE_TLO_HEADER = 'X-Logo-Ciemne-Tlo';
