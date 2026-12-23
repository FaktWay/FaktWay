import { describe, expect, it } from 'vitest';

import { czytajWarunkiPlatnosci } from '@/lib/expenses/platnosc-kosztu';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { parseJpkFaXml } from '@/lib/import/jpk-fa-parser';
import { describeFa3SchemaErrors } from '@/lib/xml/fa3-pola';
import { dekodujOdwolaniaXml } from '@/lib/xml/odwolania-znakow';

/**
 * Z-013: program sprzedawcy może zapisać „Ł” jako odwołanie liczbowe (`&#x141;`,
 * `&#321;`). Import zostawiał je dosłownie w nazwach, adresach i opisach pozycji.
 * Testy idą przez prawdziwe parsery: import FA(3), import JPK_FA, warunki
 * płatności kosztu i opis błędu schematu.
 */

const SZESNASTKOWO = '&#x141;&#xF3;d&#x17a; Sp. z o.o.';
const DZIESIETNIE = '&#321;&#243;d&#378; Sp. z o.o.';
const MIESZANE = '&#x141;ód&#378; Sp. z o.o.';
const LODZ = 'Łódź Sp. z o.o.';

const fa3 = (tekst: string, dtd = '') => `<?xml version="1.0" encoding="UTF-8"?>${dtd}
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Naglowek><KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza></Naglowek>
  <Podmiot1><DaneIdentyfikacyjne><NIP>1234567890</NIP><Nazwa>${tekst}</Nazwa></DaneIdentyfikacyjne><Adres><KodKraju>PL</KodKraju><AdresL1>${tekst}</AdresL1></Adres></Podmiot1>
  <Podmiot2><DaneIdentyfikacyjne><NIP>1234567890</NIP><Nazwa>Nabywca</Nazwa></DaneIdentyfikacyjne></Podmiot2>
  <Fa>
    <KodWaluty>PLN</KodWaluty>
    <P_1>2026-09-15</P_1>
    <P_2>FV/1/2026</P_2>
    <P_13_1>1000.00</P_13_1>
    <P_14_1>230.00</P_14_1>
    <P_15>1230.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
    <FaWiersz><NrWierszaFa>1</NrWierszaFa><P_7>${tekst}</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>1000.00</P_9A><P_11>1000.00</P_11><P_12>23</P_12></FaWiersz>
    <Platnosc><TerminPlatnosci><TerminOpis><Ilosc>14</Ilosc><Jednostka>dni</Jednostka><ZdarzeniePoczatkowe>${tekst}</ZdarzeniePoczatkowe></TerminOpis></TerminPlatnosci></Platnosc>
  </Fa>
</Faktura>`;

const jpk = (tekst: string, { dtd = '', wariant = 'wariantFormularza="3"' } = {}) => `<?xml version="1.0" encoding="UTF-8"?>${dtd}
<JPK>
  <Naglowek><KodFormularza kodSystemowy="JPK_FA (4)" ${wariant}>JPK_FA</KodFormularza><DataOd>2026-09-01</DataOd><DataDo>2026-09-30</DataDo></Naglowek>
  <Podmiot1><IdentyfikatorPodmiotu><NIP>1234567890</NIP><PelnaNazwa>${tekst}</PelnaNazwa></IdentyfikatorPodmiotu></Podmiot1>
  <Faktura>
    <KodWaluty>PLN</KodWaluty>
    <P_1>2026-09-15</P_1>
    <P_2A>FV/2/2026</P_2A>
    <P_5B>1234567890</P_5B>
    <P_3A>${tekst}</P_3A>
    <P_13_1>1000.00</P_13_1>
    <P_14_1>230.00</P_14_1>
    <P_15>1230.00</P_15>
    <RodzajFaktury>VAT</RodzajFaktury>
  </Faktura>
  <FakturaWiersz><P_2B>FV/2/2026</P_2B><P_7>${tekst}</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>1000</P_9A><P_11>1000.00</P_11><P_12>23</P_12></FakturaWiersz>
</JPK>`;

/** Ten sam tekst w każdym polu, które czytają parsery. */
function odczytane(tekst: string, dtd = ''): string[] {
  const f = parseFa3Xml(fa3(tekst, dtd));
  const j = parseJpkFaXml(jpk(tekst, { dtd }));
  const faktura = j.invoices[0]!;
  return [
    f.seller.name,
    f.seller.addressLine1 ?? '',
    f.lines[0]!.name,
    j.metadata.issuerName,
    faktura.seller.name,
    faktura.buyer.name,
    faktura.lines[0]!.name,
    (czytajWarunkiPlatnosci(fa3(tekst, dtd)).terminOpis ?? '').replace(/^14 dni /, ''),
  ];
}
const wszedzie = (tekst: string) => Array.from({ length: 8 }, () => tekst);

describe('odwołania liczbowe znaków w importowanym XML', () => {
  it.each([
    ['szesnastkowo', SZESNASTKOWO],
    ['dziesiętnie', DZIESIETNIE],
    ['mieszane', MIESZANE],
  ])('%s: nazwy, adres i pozycje mają polskie litery', (_opis, zapis) => {
    expect(odczytane(zapis)).toEqual(wszedzie(LODZ));
  });

  it('pięć encji nazwanych dalej działa, obok odwołań liczbowych', () => {
    expect(odczytane('A &amp; B &lt;&#x141;&gt; &quot;C&quot; &apos;D&apos;')).toEqual(wszedzie('A & B <Ł> "C" \'D\''));
  });

  it('każde odwołanie dekoduje się raz, a CDATA zostaje bez zmian', () => {
    expect(odczytane('A &amp;#x141; &#38;lt; B')).toEqual(wszedzie('A &#x141; &lt; B'));
    expect(odczytane('<![CDATA[A &#x141; &amp; B]]>')).toEqual(wszedzie('A &#x141; &amp; B'));
  });

  it('znacznik zapisany odwołaniami zostaje tekstem, nie polem faktury', () => {
    expect(odczytane('A&#60;/Nazwa&#62;&#60;NIP&#62;1')).toEqual(wszedzie('A</Nazwa><NIP>1'));
  });

  it.each(['&#0;', '&#x0;', '&#1;', '&#x1F;', '&#x7F;', '&#x85;', '&#x9B;', '&#159;', '&#xD800;', '&#xDFFF;', '&#xFFFE;', '&#xFFFF;', '&#x110000;', '&#99999999999999999999;'])(
    'niepoprawne odwołanie %s: import działa, znak nie trafia do danych',
    (odwolanie) => {
      expect(odczytane(`Fir${odwolanie}ma`)).toEqual(wszedzie('Firma'));
    },
  );

  it('białe znaki z odwołań: na brzegu pola przycięte, w środku spacja', () => {
    expect(odczytane('&#13;&#10;Fir&#10;ma&#32;')).toEqual(wszedzie('Fir ma'));
  });

  it('numer faktury z odwołaniem: FA(3) oraz wiązanie wierszy P_2B z P_2A w JPK_FA', () => {
    expect(parseFa3Xml(fa3('Firma').replace('<P_2>FV/1/2026<', '<P_2>FV&#47;1&#x2F;2026&#13;<')).invoiceNumber).toBe('FV/1/2026');
    const j = parseJpkFaXml(jpk('Firma').replace('<P_2A>FV/2/2026<', '<P_2A>FV&#47;2/2026&#13;<'));
    expect(j.warnings).toEqual([]);
    expect(j.invoices[0]).toMatchObject({ invoiceNumber: 'FV/2/2026', lines: [{ name: 'Firma' }] });
  });

  it('data wystawienia z odwołaniem na brzegu jest odczytana', () => {
    const zOdstepem = (xml: string) => xml.replace('<P_1>2026-09-15<', '<P_1>&#32;2026-09-15&#13;<');
    expect(parseFa3Xml(zOdstepem(fa3('Firma'))).issueDate).toBe('2026-09-15');
    expect(parseJpkFaXml(zOdstepem(jpk('Firma'))).invoices[0]!.issueDate).toBe('2026-09-15');
  });

  it('encje HTML zostają dosłownie', () => {
    expect(odczytane('A &copy; &euro; B')).toEqual(wszedzie('A &copy; &euro; B'));
  });

  it('encja zadeklarowana w DTD nie jest rozwijana: zostaje dosłownie, import działa', () => {
    const dtd = '<!DOCTYPE x [<!ENTITY moja "PODSTAWIONE"><!ENTITY amp "PODMIENIONE">]>';
    expect(odczytane('A &moja; &amp; &#x141; B', dtd)).toEqual(wszedzie('A &moja; & Ł B'));
  });

  it('sam DOCTYPE bez encji nie przeszkadza', () => {
    expect(odczytane(MIESZANE, '<!DOCTYPE x>')).toEqual(wszedzie(LODZ));
  });
});

describe('dekodujOdwolaniaXml: zakres znaków XML 1.0', () => {
  it('każdy punkt kodowy: znak dozwolony w XML 1.0 i niesterujący, koniec wiersza jako spacja, reszta znika', () => {
    // Produkcja [2] Char z XML 1.0: #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF].
    const charXml = /^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]$/u;
    const oczekiwanyZnak = (znak: string) => (/^[\t\n\r]$/.test(znak) ? ' ' : charXml.test(znak) && !/^\p{Cc}$/u.test(znak) ? znak : '');
    const zle: number[] = [];
    for (let kod = 0; kod <= 0x110000; kod += kod < 0x11000 ? 1 : 0xff) {
      const znak = kod <= 0x10ffff ? String.fromCodePoint(kod) : '';
      const oczekiwany = oczekiwanyZnak(znak);
      if (dekodujOdwolaniaXml(`&#${kod};`) !== oczekiwany || dekodujOdwolaniaXml(`&#x${kod.toString(16)};`) !== oczekiwany) zle.push(kod);
    }
    expect(zle).toEqual([]);
  });

  it('tekst, który nie jest odwołaniem, zostaje bez zmian', () => {
    for (const tekst of ['&#x;', '&#;', '&#X141;', '&#12a;', '&#321', '& &&', '&AMP;', '&constructor;', 'Zażółć']) {
      expect(dekodujOdwolaniaXml(tekst)).toBe(tekst);
    }
  });
});

describe('atrybuty czytane przez import', () => {
  it('kodSystemowy FA(3) jak dotąd', () => {
    expect(parseFa3Xml(fa3('Firma')).formCode).toBe('FA (3)');
  });

  it.each([
    ['wariantFormularza="3"', '3'],
    ['wariantFormularza=" 3 "', '3'],
    ['wariantFormularza="03"', '3'],
    ['wariantFormularza="&#51;"', '3'],
    ['wariantFormularza="abc"', 'abc'],
    ['wariantFormularza=""', '4'],
    ['', '4'],
  ])('JPK_FA %s daje wariant %s', (wariant, oczekiwany) => {
    expect(parseJpkFaXml(jpk('Firma', { wariant })).metadata.schemaVersion).toBe(oczekiwany);
  });
});

describe('opis błędu schematu FA(3)', () => {
  it('wartość zapisana odwołaniem wskazuje właściwe pole (nazwa sprzedawcy, nie nabywcy)', () => {
    expect(
      describeFa3SchemaErrors(fa3(MIESZANE), [
        `Element '{http://crd.gov.pl/wzor/2025/06/25/13775/}Nazwa': [facet 'pattern'] The value '${LODZ}' is not accepted by the pattern 'x'.`,
      ])?.field,
    ).toBe('Nazwa sprzedawcy');
  });
});
