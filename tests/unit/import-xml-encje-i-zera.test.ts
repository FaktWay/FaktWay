import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';

import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { parseJpkFaXml } from '@/lib/import/jpk-fa-parser';
import { DEKODER_XML } from '@/lib/xml/odwolania-znakow';

/**
 * Regresja przy aktualizacji fast-xml-parser (5.7.1 → 5.12.1, nowy `strnum`
 * 2.5.1, `@nodable/entities` 3.1.0). Powód aktualizacji: poprawki bezpieczeństwa
 * GHSA-7cfw-w2rf-f3jc (kwadratowy czas w walidatorze atrybutów, wersje do 5.12.0)
 * i GHSA-474x-hrwr-fgx4 (kwadratowy czas przy niezamkniętych znacznikach, do
 * 5.11.2); 5.12.1 to pierwsza wersja z obiema. Nowe paczki pośrednie (`anynum`,
 * `is-unsafe`, `xml-naming`) mają tego samego autora i opiekuna co
 * fast-xml-parser (organizacja NaturalIntelligence), licencję MIT, nie mają
 * zależności ani skryptów instalacji. Uzupełnia F-079
 * (`tests/unit/import-pola-tekstowe.test.ts`: numer faktury, rachunek):
 * NIP z zerem na początku zostaje tekstem, kwoty z zerami wiodącymi czyta
 * `parseNum` (nie parser), encje nazwane XML w nazwach dekodują się do znaków,
 * a atrybut `wariantFormularza` JPK_FA (jedyny atrybut liczbowy, który czyta
 * import) daje ten sam wariant.
 *
 * Z-013 (zmiana zamierzona, nie skutek aktualizacji): cztery parsery z `DEKODER_XML`
 * (import FA(3), JPK_FA, płatność kosztu, opis błędu schematu) dekodują też
 * odwołania liczbowe, a trzy z nich czytają atrybuty jako tekst. Z-064 (też zamierzona):
 * dołączają do nich wyciąg CAMT.053 i dane firmy z GUS.
 */

// Pięć encji nazwanych XML. Odwołania liczbowe (`&#x141;`) sprawdza
// `tests/unit/import-xml-odwolania-znakow.test.ts` (Z-013).
const NAZWA = 'Kowalski &amp; Syn &lt;Łódź&gt; &quot;Ż&quot; &apos;Ś&apos;';
const ODKODOWANA = 'Kowalski & Syn <Łódź> "Ż" \'Ś\'';

const fa3 = `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Naglowek><KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza><WariantFormularza>3</WariantFormularza></Naglowek>
  <Podmiot1><DaneIdentyfikacyjne><NIP>0123456789</NIP><Nazwa>${NAZWA}</Nazwa></DaneIdentyfikacyjne><Adres><KodKraju>PL</KodKraju><AdresL1>ul. Testowa 1</AdresL1></Adres></Podmiot1>
  <Podmiot2><DaneIdentyfikacyjne><NIP>7740001454</NIP><Nazwa>Nabywca</Nazwa></DaneIdentyfikacyjne></Podmiot2>
  <Fa>
    <KodWaluty>PLN</KodWaluty>
    <P_1>2026-09-15</P_1>
    <P_2>FV/1/2026</P_2>
    <P_13_1>01000.00</P_13_1>
    <P_14_1>0230.00</P_14_1>
    <P_15>001230.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
    <FaWiersz><NrWierszaFa>1</NrWierszaFa><P_7>Usługa &amp; serwis</P_7><P_8A>szt.</P_8A><P_8B>02</P_8B><P_9A>0500.00</P_9A><P_11>01000.00</P_11><P_12>23</P_12></FaWiersz>
  </Fa>
</Faktura>`;

const jpk = `<?xml version="1.0" encoding="UTF-8"?>
<JPK>
  <Naglowek><KodFormularza kodSystemowy="JPK_FA (4)" wersjaSchemy="1-0" wariantFormularza="3">JPK_FA</KodFormularza><DataOd>2026-09-01</DataOd><DataDo>2026-09-30</DataDo></Naglowek>
  <Podmiot1><IdentyfikatorPodmiotu><NIP>5260001246</NIP><PelnaNazwa>Sprzedawca</PelnaNazwa></IdentyfikatorPodmiotu></Podmiot1>
  <Faktura>
    <KodWaluty>PLN</KodWaluty>
    <P_1>2026-09-15</P_1>
    <P_2A>FV/2/2026</P_2A>
    <P_5B>0123456789</P_5B>
    <P_3A>${NAZWA}</P_3A>
    <P_13_1>01000.00</P_13_1>
    <P_14_1>0230.00</P_14_1>
    <P_15>001230.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
  </Faktura>
  <FakturaWiersz><P_2B>FV/2/2026</P_2B><P_7>Usługa</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>1000</P_9A><P_11>1000.00</P_11><P_12>23</P_12></FakturaWiersz>
</JPK>`;

describe('import FA(3): NIP, kwoty z zerami wiodącymi i encje po aktualizacji parsera XML', () => {
  const r = parseFa3Xml(fa3);

  it('NIP z zerem na początku zostaje tekstem z 10 cyfr', () => {
    expect(r.seller.nip).toBe('0123456789');
  });

  it('kwoty z zerami wiodącymi to te same liczby', () => {
    expect(r.totals).toMatchObject({ netTotal: 1000, vatTotal: 230, grossTotal: 1230 });
    expect(r.lines[0]).toMatchObject({ quantity: 2, unitPriceNet: 500, netAmount: 1000 });
    expect(r.lines[0]!.ksef).toMatchObject({ P_8B: '02', P_9A: '0500.00', P_11: '01000.00' });
  });

  it('encje XML w nazwach dekodują się do znaków', () => {
    expect(r.seller.name).toBe(ODKODOWANA);
    expect(r.lines[0]!.name).toBe('Usługa & serwis');
  });
});

describe('import JPK_FA: NIP nabywcy, kwoty, encje i wariant z atrybutu', () => {
  const r = parseJpkFaXml(jpk);

  it('wariant 3 z atrybutu (nie domyślny 4), NIP nabywcy tekstem, kwota i nazwa bez zmian', () => {
    expect(r.invoices).toHaveLength(1);
    expect(r.metadata.schemaVersion).toBe('3');
    const f = r.invoices[0]!;
    expect(f.buyer.nip).toBe('0123456789');
    expect(f.buyer.name).toBe(ODKODOWANA);
    expect(f.totals).toMatchObject({ grossTotal: 1230 });
  });
});

/**
 * `fast-xml-parser` 5.12.1 wciąga też `fast-xml-builder` 1.3.2 i `@nodable/entities` 3.1.0
 * (escapowanie przy budowaniu XML). Dokumenty dla urzędu (FA(3), korekty, zaliczki,
 * JPK) buduje `xmlbuilder2`, a nie builder z `fast-xml-parser`, więc ta aktualizacja
 * nie zmienia ich bajtów. Test pilnuje, żeby tak zostało: każde odwołanie do
 * `fast-xml-parser` w kodzie to import samego `XMLParser`, a generatory dokumentów
 * importują `xmlbuilder2`.
 */
const kod = (() => {
  const pliki = (katalog: string): string[] =>
    readdirSync(katalog).flatMap((nazwa) => {
      const sciezka = join(katalog, nazwa);
      if (statSync(sciezka).isDirectory()) return pliki(sciezka);
      return /\.(ts|tsx|mjs|js|cjs)$/.test(nazwa) ? [sciezka] : [];
    });
  return ['lib', 'app', 'components', 'scripts'].flatMap(pliki);
})();
const IMPORT = "import { XMLParser } from 'fast-xml-parser';";
const komentarz = (linia: string) => /^\s*(\*|\/\/|\/\*)/.test(linia);

describe('XML dokumentów nie powstaje przez fast-xml-parser', () => {
  it('każde odwołanie do fast-xml-parser w kodzie to import samego XMLParser', () => {
    const odwolania = kod.flatMap((plik) =>
      readFileSync(plik, 'utf8')
        .split('\n')
        .filter((linia) => /fast-xml-|@nodable\/entities/.test(linia) && !komentarz(linia))
        .map((linia) => ({ plik, linia: linia.trim() })),
    );
    expect(odwolania.length).toBeGreaterThan(0);
    expect(odwolania.filter((o) => o.linia !== IMPORT)).toEqual([]);
  });

  it.each([
    'lib/xml/fa3-generator.ts',
    'lib/ksef/fa3-correction-generator.ts',
    'lib/ksef/fa3-advance-generator.ts',
    'lib/exports/jpk-fa-generator.ts',
    'lib/exports/jpk-v7m-generator.ts',
    'lib/ksiegowosc/jpk-pkpir.ts',
    'lib/ksiegowosc/jpk-ewp.ts',
  ])('%s buduje XML przez xmlbuilder2', (plik) => {
    const tresc = readFileSync(plik, 'utf8');
    expect(tresc).toMatch(/from ['"]xmlbuilder2['"]/);
    expect(tresc).not.toMatch(/fast-xml-parser/);
  });
});

/**
 * Każde miejsce z `new XMLParser` w kodzie, jego opcje i wynik na tej samej próbce
 * (NIP, rachunek 26 cyfr, numer KSeF, numer referencyjny, kod statusu, kwota z zerami,
 * wykładnik, hex, encje, atrybuty liczbowe). Oczekiwane wyniki to wynik
 * fast-xml-parser 5.7.1 (sprzed aktualizacji); 5.12.1 musi dać to samo. Opcje
 * w teście muszą zgadzać się z opcjami w pliku (bez `isArray`, które zmienia tylko
 * kształt tablic): zmiana opcji w kodzie bez zmiany tego testu go zaczerwieni.
 * Od Z-013 parsery z `entityDecoder: DEKODER_XML` dają „Ł” zamiast `&#x141;`.
 */
const PROBKA = `<?xml version="1.0" encoding="UTF-8"?>
<tns:Dokument xmlns:tns="http://crd.gov.pl/wzor/2025/06/25/13775/" kodSystemowy="FA (3)" wersjaSchemy="1-0E" wariantFormularza="3" kod="0012" rachunek="12345678901234567890123456" wykladnik="1e3" hex="0x1F" kwota="0012.50">
  <NIP>0123456789</NIP>
  <NrRB>12345678901234567890123456</NrRB>
  <NrKSeF>5265877635-20250626-010080DD2B5E-26</NrKSeF>
  <NrReferencyjny>20250625-EE-319D7EE000-B67F415CDF-2C</NrReferencyjny>
  <KodStatusu>200</KodStatusu>
  <Kwota Ccy="PLN">0012.50</Kwota>
  <Wykladnik>1e3</Wykladnik>
  <Hex>0x1F</Hex>
  <Zero>-0.00</Zero>
  <Nazwa>  Kowalski &amp; Syn &lt;Łódź&gt; &quot;Ż&quot; &apos;Ś&apos; &#x141;  </Nazwa>
</tns:Dokument>`;

const WARTOSCI = {
  NIP: '0123456789',
  NrRB: '12345678901234567890123456',
  NrKSeF: '5265877635-20250626-010080DD2B5E-26',
  NrReferencyjny: '20250625-EE-319D7EE000-B67F415CDF-2C',
  KodStatusu: '200',
};
const OGON = { Wykladnik: '1e3', Hex: '0x1F', Zero: '-0.00', Nazwa: 'Kowalski & Syn <Łódź> "Ż" \'Ś\' &#x141;' };

/** Ogon próbki z parserów z `DEKODER_XML`: odwołanie liczbowe zdekodowane. */
const OGON_Z_DEKODEREM = { ...OGON, Nazwa: 'Kowalski & Syn <Łódź> "Ż" \'Ś\' Ł' };

const ATRYBUTY_TEKSTEM = { ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, parseAttributeValue: false, trimValues: true, removeNSPrefix: true };
const IMPORT_Z_DEKODEREM = { ...ATRYBUTY_TEKSTEM, entityDecoder: DEKODER_XML };
const BEZ_ATRYBUTOW = { ignoreAttributes: true, removeNSPrefix: true, parseTagValue: false, trimValues: true };
const FA3_POLA = { preserveOrder: true, ignoreAttributes: true, ignoreDeclaration: true, removeNSPrefix: true, parseTagValue: false, trimValues: true, processEntities: true, entityDecoder: DEKODER_XML };
const GUS = { parseTagValue: false, entityDecoder: DEKODER_XML };

const WYNIK_ATRYBUTY_TEKSTEM = {
  '?xml': { '@_version': '1.0', '@_encoding': 'UTF-8' },
  Dokument: {
    ...WARTOSCI,
    Kwota: { '#text': '0012.50', '@_Ccy': 'PLN' },
    ...OGON,
    '@_kodSystemowy': 'FA (3)',
    '@_wersjaSchemy': '1-0E',
    '@_wariantFormularza': '3',
    '@_kod': '0012',
    '@_rachunek': '12345678901234567890123456',
    '@_wykladnik': '1e3',
    '@_hex': '0x1F',
    '@_kwota': '0012.50',
  },
};
const WYNIK_IMPORT_Z_DEKODEREM = {
  ...WYNIK_ATRYBUTY_TEKSTEM,
  Dokument: { ...WYNIK_ATRYBUTY_TEKSTEM.Dokument, ...OGON_Z_DEKODEREM },
};
// Z-022: `ignorePiTags` pomija instrukcje przetwarzania, a z nimi deklarację `<?xml …?>`.
const WYNIK_JPK_V7M_IMPORT = { Dokument: WYNIK_IMPORT_Z_DEKODEREM.Dokument };
const WYNIK_BEZ_ATRYBUTOW = { '?xml': '', Dokument: { ...WARTOSCI, Kwota: '0012.50', ...OGON } };
const WYNIK_FA3_POLA = [
  { Dokument: Object.entries({ ...WARTOSCI, Kwota: '0012.50', ...OGON_Z_DEKODEREM }).map(([k, v]) => ({ [k]: [{ '#text': v }] })) },
];
const WYNIK_GUS = { '?xml': '', 'tns:Dokument': { ...WARTOSCI, Kwota: '0012.50', ...OGON_Z_DEKODEREM } };

const MIEJSCA: Array<[string, Record<string, unknown>, unknown]> = [
  ['lib/import/fa3-parser.ts', IMPORT_Z_DEKODEREM, WYNIK_IMPORT_Z_DEKODEREM],
  ['lib/import/jpk-fa-parser.ts', IMPORT_Z_DEKODEREM, WYNIK_IMPORT_Z_DEKODEREM],
  ['lib/import/jpk-v7m-parser.ts', { ...IMPORT_Z_DEKODEREM, ignorePiTags: true }, WYNIK_JPK_V7M_IMPORT],
  ['lib/expenses/platnosc-kosztu.ts', IMPORT_Z_DEKODEREM, WYNIK_IMPORT_Z_DEKODEREM],
  ['lib/import/bank/camt053.ts', IMPORT_Z_DEKODEREM, WYNIK_IMPORT_Z_DEKODEREM],
  ['lib/bezpieczniki/fa3.ts', BEZ_ATRYBUTOW, WYNIK_BEZ_ATRYBUTOW],
  ['lib/bezpieczniki/jpk-ctrl.ts', BEZ_ATRYBUTOW, WYNIK_BEZ_ATRYBUTOW],
  ['lib/bezpieczniki/jpk-v7m.ts', BEZ_ATRYBUTOW, WYNIK_BEZ_ATRYBUTOW],
  ['lib/xml/fa3-pola.ts', FA3_POLA, WYNIK_FA3_POLA],
  ['lib/gus/client.ts', GUS, WYNIK_GUS],
];

/** Opcje `new XMLParser({...})` z pliku jako obiekt (bez komentarzy i `isArray`). */
function opcjeZPliku(plik: string): Record<string, unknown> {
  const tresc = readFileSync(plik, 'utf8');
  const m = tresc.match(/new XMLParser\((\{[\s\S]*?\})\)/);
  if (!m) throw new Error(`${plik}: brak new XMLParser({...})`);
  const json = m[1]!
    .split('\n')
    .filter((linia) => !komentarz(linia) && !/^\s*isArray\s*:/.test(linia))
    .join('\n')
    .replace(/([A-Za-z_]+)\s*:/g, '"$1":')
    .replace(/'/g, '"')
    .replace(/"entityDecoder":\s*DEKODER_XML/, '"entityDecoder": "DEKODER_XML"')
    .replace(/,\s*\}/g, '}');
  const opcje = JSON.parse(json) as Record<string, unknown>;
  return opcje.entityDecoder === 'DEKODER_XML' ? { ...opcje, entityDecoder: DEKODER_XML } : opcje;
}

describe('każdy XMLParser w kodzie: te same opcje i ten sam wynik co w 5.7.1', () => {
  it('lista miejsc jest pełna: w kodzie nie ma innego new XMLParser', () => {
    const miejsca = kod.filter((plik) => /new XMLParser\(/.test(readFileSync(plik, 'utf8'))).sort();
    expect(miejsca).toEqual(MIEJSCA.map(([plik]) => plik).sort());
  });

  it.each(MIEJSCA)('%s', (plik, opcje, wynik) => {
    expect(opcjeZPliku(plik)).toEqual(opcje);
    expect(opcje).not.toHaveProperty('numberParseOptions');
    expect(opcje).not.toHaveProperty('htmlEntities');
    expect(new XMLParser(opcje).parse(PROBKA)).toEqual(wynik);
  });
});
