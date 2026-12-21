import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { parseJpkFaXml } from '@/lib/import/jpk-fa-parser';

/**
 * Regresja przy aktualizacji fast-xml-parser (5.7.1 → 5.12.1, nowy `strnum`
 * 2.5.1, `@nodable/entities` 3.1.0). Uzupełnia F-079
 * (`tests/unit/import-pola-tekstowe.test.ts`: numer faktury, rachunek):
 * NIP z zerem na początku zostaje tekstem, kwoty z zerami wiodącymi czyta
 * `parseNum` (nie parser), encje nazwane XML w nazwach dekodują się do znaków,
 * a atrybut `wariantFormularza` JPK_FA (jedyny atrybut liczbowy, który czyta
 * import) daje ten sam wariant.
 */

// Pięć encji nazwanych XML. Odwołań liczbowych (`&#x141;`) parser nie dekoduje
// ani w 5.7.1, ani w 5.12.1 (zostają dosłownie): to osobne ustalenie, nie skutek aktualizacji.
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
 * nie zmienia ich bajtów. Test pilnuje, żeby tak zostało: z `fast-xml-parser` kod
 * bierze tylko `XMLParser`, a generatory dokumentów importują `xmlbuilder2`.
 */
describe('XML dokumentów nie powstaje przez fast-xml-parser', () => {
  const pliki = (katalog: string): string[] =>
    readdirSync(katalog).flatMap((nazwa) => {
      const sciezka = join(katalog, nazwa);
      if (statSync(sciezka).isDirectory()) return pliki(sciezka);
      return /\.(ts|tsx|mjs|js)$/.test(nazwa) ? [sciezka] : [];
    });
  const kod = ['lib', 'app', 'components', 'scripts'].flatMap(pliki);

  it('z fast-xml-parser kod importuje tylko XMLParser', () => {
    const importy = kod.flatMap((plik) =>
      [...readFileSync(plik, 'utf8').matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]fast-xml-parser['"]/g)].map((m) => ({
        plik,
        nazwy: m[1]!.split(',').map((n) => n.trim()).filter(Boolean),
      })),
    );
    expect(importy.length).toBeGreaterThan(0);
    expect(importy.filter((i) => i.nazwy.some((n) => n !== 'XMLParser'))).toEqual([]);
    const inne = kod.filter((plik) => /from\s+['"]fast-xml-(?:builder|parser\/)|require\(['"]fast-xml-|@nodable\/entities/.test(readFileSync(plik, 'utf8')));
    expect(inne).toEqual([]);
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
