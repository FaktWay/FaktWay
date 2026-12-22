/**
 * Odwołania do znaków w importowanym XML (Z-013).
 *
 * `fast-xml-parser` domyślnie zamienia tylko pięć encji nazwanych, więc „Ł”
 * zapisane jako `&#x141;` albo `&#321;` zostawało dosłownie w nazwach stron,
 * adresach i pozycjach. Opcja `htmlEntities` dekoduje odwołania liczbowe, ale
 * wpuszcza też znaki spoza XML 1.0 (np. U+FFFE), dlatego parsery dostają własny
 * dekoder przez opcję `entityDecoder`.
 *
 * Zasady:
 *  - jedno przejście (`&amp;#x141;` to tekst „&#x141;”, nie „Ł”);
 *  - encje z DTD i encje HTML zostają dosłownie, nic się nie rozwija;
 *  - żaden znak sterujący nie trafia do bazy ani na fakturę: odwołanie do znaku
 *    spoza XML 1.0 (`&#0;`, surogaty, ponad U+10FFFF) oraz do DEL i C1
 *    (U+007F-U+009F, odradzane przez XML 1.0) znika z tekstu, a tabulator i koniec
 *    wiersza (`&#9;`, `&#10;`, `&#13;`) stają się spacją, jak w typie `xsd:token`
 *    pól FA(3).
 * CDATA parser omija sam.
 */

const ENCJE_XML: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Małe „x” zgodnie z XML; nazwy encji rozróżniają wielkość liter. */
const ODWOLANIE = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g;

/** Znak dla punktu kodowego: produkcja [2] Char z XML 1.0 bez znaków sterujących. */
function znak(kod: number): string {
  if (kod === 0x9 || kod === 0xa || kod === 0xd) return ' ';
  const dozwolony =
    (kod >= 0x20 && kod <= 0x7e) ||
    (kod >= 0xa0 && kod <= 0xd7ff) ||
    (kod >= 0xe000 && kod <= 0xfffd) ||
    (kod >= 0x10000 && kod <= 0x10ffff);
  return dozwolony ? String.fromCodePoint(kod) : '';
}

export function dekodujOdwolaniaXml(tekst: string): string {
  if (!tekst.includes('&')) return tekst;
  return tekst.replace(ODWOLANIE, (_calosc, hex?: string, dec?: string, nazwa?: string) => {
    if (nazwa !== undefined) return ENCJE_XML[nazwa]!;
    return znak(hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10));
  });
}

/** Wartość opcji `entityDecoder` parserów importu; bez stanu, więc wspólna dla wszystkich. */
export const DEKODER_XML = {
  decode: dekodujOdwolaniaXml,
  // Encje z DTD i z zewnątrz są pomijane celowo.
  addInputEntities: () => {},
  setExternalEntities: () => {},
  setXmlVersion: () => {},
  reset: () => {},
};
