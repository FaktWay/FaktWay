/**
 * Odwołania do znaków w importowanym XML (Z-013).
 *
 * `fast-xml-parser` domyślnie zamienia tylko pięć encji nazwanych, więc „Ł”
 * zapisane jako `&#x141;` albo `&#321;` zostawało dosłownie w nazwach stron,
 * adresach i pozycjach. Opcja `htmlEntities` dekoduje odwołania liczbowe, ale
 * wpuszcza też znaki spoza XML 1.0 (np. U+FFFE), dlatego parsery dostają własny
 * dekoder przez opcję `entityDecoder`.
 *
 * Zasady: jedno przejście (`&amp;#x141;` to tekst „&#x141;”, nie „Ł”), encje
 * HTML zostają dosłownie. Plik z własnymi encjami w DTD jest odrzucany:
 * rozwinięcie pozwalałoby plikowi podmieniać treść, a pominięcie dałoby po cichu
 * inny numer faktury niż w pliku (i duplikat przy ponownym imporcie). Encję, której
 * wartość zawiera „&”, biblioteka pomija przed dekoderem: jej odwołanie zostaje
 * dosłownie, tak jak przed Z-013. Odwołanie do znaku,
 * którego XML 1.0 nie dopuszcza (`&#0;`, surogaty, ponad U+10FFFF), znika
 * z tekstu: znak sterujący nie może trafić do bazy ani na fakturę. CDATA parser
 * omija sam.
 */

const ENCJE_XML: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Małe „x” zgodnie z XML; nazwy encji rozróżniają wielkość liter. */
const ODWOLANIE = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g;

/** Produkcja [2] Char, XML 1.0. */
function znakXml10(kod: number): boolean {
  return (
    kod === 0x9 ||
    kod === 0xa ||
    kod === 0xd ||
    (kod >= 0x20 && kod <= 0xd7ff) ||
    (kod >= 0xe000 && kod <= 0xfffd) ||
    (kod >= 0x10000 && kod <= 0x10ffff)
  );
}

export function dekodujOdwolaniaXml(tekst: string): string {
  if (!tekst.includes('&')) return tekst;
  return tekst.replace(ODWOLANIE, (_calosc, hex?: string, dec?: string, nazwa?: string) => {
    if (nazwa !== undefined) return ENCJE_XML[nazwa]!;
    const kod = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
    return znakXml10(kod) ? String.fromCodePoint(kod) : '';
  });
}

export const BLAD_ENCJI_DTD =
  'plik zawiera własne definicje encji (DTD), których FaktWay nie wczytuje. Wyeksportuj plik bez DTD albo dodaj faktury ręcznie';

/** Wartość opcji `entityDecoder` parserów importu; bez stanu, więc wspólna dla wszystkich. */
export const DEKODER_XML = {
  decode: dekodujOdwolaniaXml,
  addInputEntities: (encje: Record<string, string>) => {
    if (Object.keys(encje).length > 0) throw new Error(BLAD_ENCJI_DTD);
  },
  setExternalEntities: () => {},
  setXmlVersion: () => {},
  reset: () => {},
};
