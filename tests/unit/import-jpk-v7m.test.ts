import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { WZORY_JPK_V7M } from '@/lib/bezpieczniki/jpk-v7m';
import type { ExportExpense } from '@/lib/exports/data-fetcher';
import type { JpkInvoice } from '@/lib/exports/jpk-fa-generator';
import { generateJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import {
  PARY_KWOT_JPK_V7M,
  parseJpkV7mXml,
  POLA_KWOT_JPK_V7M,
  POLA_OPISU_JPK_V7M,
  sumaVatGr,
  TYPY_DOKUMENTU_JPK_V7M,
  WZOR_NUMERU_KSEF,
  type KodOdmowyJpkV7m,
  type PlikJpkV7m,
} from '@/lib/import/jpk-v7m-parser';
import { UPLOAD_FILE_LIMIT_BYTES } from '@/lib/upload-limit';

/**
 * Z-022: odczyt gotowego pliku JPK_V7M(3) z innego programu. Pliki
 * w `tests/fixtures/jpk-v7m-import/` są zmyślone i przechodzą XSD MF, więc
 * oczekiwane sumy to policzone ręcznie pola K_ z tych plików.
 */
const plikTestowy = (nazwa: string) => readFileSync(join(process.cwd(), 'tests/fixtures/jpk-v7m-import', nazwa), 'utf8');
const BEZ_PREFIKSU = plikTestowy('bez-prefiksu.xml');
const Z_PREFIKSEM = plikTestowy('z-prefiksem.xml');
const KSEF = (n: number) => `1234567890-2026110${n}-0100001AF60${n}-B${n}`;

function odczytaj(xml: string): PlikJpkV7m {
  const wynik = parseJpkV7mXml(xml);
  if (!wynik.ok) throw new Error(`odmowa ${wynik.kod}: ${wynik.komunikat}`);
  return wynik.plik;
}

function odmowa(xml: string) {
  const wynik = parseJpkV7mXml(xml);
  if (wynik.ok) throw new Error('plik odczytany, a miała być odmowa');
  return wynik;
}

/** Podmiana jednego miejsca w pliku; brak miejsca to błąd testu. */
function zmien(xml: string, z: string, na: string): string {
  expect(xml).toContain(z);
  return xml.replace(z, () => na);
}

describe('parseJpkV7mXml: plik z naszego generatora wraca bez zmian', () => {
  const faktura = (o: Partial<JpkInvoice> & { invoiceNumber: string }): JpkInvoice => ({
    currency: 'PLN',
    invoiceType: 'regular',
    issueDate: '2026-11-05',
    buyerName: 'Klient Testowy',
    buyerNip: '5252241585',
    netTotal: 1000.1,
    vatTotal: 230.02,
    grossTotal: 1230.12,
    lines: [{ position: 1, name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 1000.1, netAmount: 1000.1, vatRate: '23' }],
    ...o,
  } as JpkInvoice);
  const koszt = (o: Partial<ExportExpense> & { documentNumber: string }): ExportExpense => ({
    id: o.documentNumber,
    issueDate: '2026-11-06',
    documentType: 'invoice',
    sellerName: 'Dostawca Testowy',
    sellerNip: '5252241585',
    sellerAddress: null,
    netAmount: 100.05,
    vatAmount: 23.01,
    grossAmount: 123.06,
    vatDeductibleAmount: 23.01,
    kpirColumn: 'col_13',
    categoryLabel: 'Usługi',
    ksefNumber: null,
    ...o,
  });
  const dane = (issuedInvoices: JpkInvoice[], expenses: ExportExpense[]) => ({
    issuer: { nip: '1234567890', name: 'Firma Testowa', email: 'test@example.test', taxOfficeCode: '1433' },
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    generatedAt: new Date('2026-12-05T10:00:00Z'),
    issuedInvoices,
    expenses,
  });

  it('numery, NIP-y, oznaczenia KSeF i sumy co do grosza, sprzedaż i zakupy', () => {
    const plik = odczytaj(
      generateJpkV7m(
        dane(
          [
            faktura({ invoiceNumber: '000123', ksefNumber: KSEF(5), saleDate: '2026-11-03' }),
            faktura({ invoiceNumber: 'FV & "2"', buyerNip: undefined }),
            faktura({ invoiceNumber: '1e3', buyerNip: undefined, buyerVatUe: 'DE123456789' }),
          ],
          [
            koszt({ documentNumber: 'FZ/1', ksefNumber: KSEF(6) }),
            koszt({ documentNumber: 'FZ/2', sellerNip: null, netAmount: -0.07, vatAmount: -0.02, grossAmount: -0.09, vatDeductibleAmount: -0.02 }),
          ],
        ),
      ),
    );

    expect(plik.naglowek).toEqual({ kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2026, miesiac: 11, cel: 'zlozenie' });
    expect(plik.sprzedaz).toEqual([
      {
        lp: 1, numerDokumentu: '000123', nipKontrahenta: '5252241585', numerKontrahenta: '5252241585', krajKontrahenta: null,
        dataWystawienia: '2026-11-05', dataSprzedazy: '2026-11-03', oznaczenie: { rodzaj: 'numer', numer: KSEF(5) },
        nettoGr: 100_010, vatGr: 23_002, marzaBruttoGr: 0, typDokumentu: null,
      },
      {
        lp: 2, numerDokumentu: 'FV & "2"', nipKontrahenta: null, numerKontrahenta: null, krajKontrahenta: null,
        dataWystawienia: '2026-11-05', dataSprzedazy: null, oznaczenie: { rodzaj: 'BFK' },
        nettoGr: 100_010, vatGr: 23_002, marzaBruttoGr: 0, typDokumentu: null,
      },
      {
        lp: 3, numerDokumentu: '1e3', nipKontrahenta: null, numerKontrahenta: '123456789', krajKontrahenta: 'DE',
        dataWystawienia: '2026-11-05', dataSprzedazy: null, oznaczenie: { rodzaj: 'BFK' },
        nettoGr: 100_010, vatGr: 23_002, marzaBruttoGr: 0, typDokumentu: null,
      },
    ]);
    expect(plik.zakupy).toEqual([
      {
        lp: 1, numerDokumentu: 'FZ/1', nipKontrahenta: '5252241585', numerKontrahenta: '5252241585', krajKontrahenta: null,
        dataWystawienia: '2026-11-06', dataWplywu: null, oznaczenie: { rodzaj: 'numer', numer: KSEF(6) },
        nettoGr: 10_005, vatGr: 2_301, marzaBruttoGr: 0, typDokumentu: null,
      },
      {
        lp: 2, numerDokumentu: 'FZ/2', nipKontrahenta: null, numerKontrahenta: null, krajKontrahenta: null,
        dataWystawienia: '2026-11-06', dataWplywu: null, oznaczenie: { rodzaj: 'BFK' },
        nettoGr: -7, vatGr: -2, marzaBruttoGr: 0, typDokumentu: null,
      },
    ]);
  });

  it('osoba fizyczna (NIP w przestrzeni etd) i pusta ewidencja', () => {
    const wejscie = dane([], []);
    const plik = odczytaj(
      generateJpkV7m({ ...wejscie, issuer: { ...wejscie.issuer, naturalPerson: { firstName: 'Test', lastName: 'Testowy', birthDate: '1990-01-01' } } }),
    );
    expect(plik.naglowek.nip).toBe('1234567890');
    expect(plik.sprzedaz).toEqual([]);
    expect(plik.zakupy).toEqual([]);
  });
});

describe('parseJpkV7mXml: oznaczenia potrzebne do oceny wiersza (Z-088)', () => {
  const wiersz = (rejestr: 'sprzedaz' | 'zakupy', pola: string) => {
    const [s, z] = rejestr === 'sprzedaz' ? [pola, null] : [null, pola];
    const xml =
      '<JPK xmlns="http://crd.gov.pl/wzor/2025/12/19/14090/"><Naglowek><KodFormularza kodSystemowy="JPK_V7M (3)">JPK_VAT</KodFormularza><CelZlozenia>1</CelZlozenia><Rok>2027</Rok><Miesiac>1</Miesiac></Naglowek>' +
      '<Podmiot1><OsobaNiefizyczna><NIP>1234567890</NIP></OsobaNiefizyczna></Podmiot1><Ewidencja>' +
      (s === null ? '' : `<SprzedazWiersz><LpSprzedazy>1</LpSprzedazy><NrKontrahenta>BRAK</NrKontrahenta><DowodSprzedazy>S</DowodSprzedazy><DataWystawienia>2027-01-01</DataWystawienia><BFK>1</BFK>${s}</SprzedazWiersz>`) +
      `<SprzedazCtrl><LiczbaWierszySprzedazy>${s === null ? 0 : 1}</LiczbaWierszySprzedazy></SprzedazCtrl>` +
      (z === null ? '' : `<ZakupWiersz><LpZakupu>1</LpZakupu><NrDostawcy>BRAK</NrDostawcy><DowodZakupu>Z</DowodZakupu><DataZakupu>2027-01-01</DataZakupu><BFK>1</BFK>${z}</ZakupWiersz>`) +
      `<ZakupCtrl><LiczbaWierszyZakupow>${z === null ? 0 : 1}</LiczbaWierszyZakupow></ZakupCtrl></Ewidencja></JPK>`;
    return odczytaj(xml)[rejestr][0];
  };

  it('korekta podstawy (ulga na złe długi) w sprzedaży', () => {
    expect(wiersz('sprzedaz', '<KorektaPodstawyOpodt>1</KorektaPodstawyOpodt><TerminPlatnosci>2026-10-01</TerminPlatnosci>')).toMatchObject({ korektaPodstawy: true });
    expect(wiersz('sprzedaz', '')).not.toHaveProperty('korektaPodstawy');
  });

  it('import towarów i kwoty poza K_40-K_43 w zakupach', () => {
    expect(wiersz('zakupy', '<IMP>1</IMP><K_42>1.00</K_42><K_43>0.23</K_43>')).toMatchObject({ importTowarow: true });
    for (const pole of ['K_44', 'K_45', 'K_46', 'K_47', 'ZakupVAT_Marza']) {
      expect(wiersz('zakupy', `<${pole}>-0.01</${pole}>`)).toMatchObject({ kwotyPozaNabyciem: true });
    }
    // Pola, które się znoszą, dalej są kwotami spoza nabycia; jawne zero nie.
    expect(wiersz('zakupy', '<K_44>5.00</K_44><K_45>-5.00</K_45>')).toMatchObject({ vatGr: 0, kwotyPozaNabyciem: true });
    const zwykly = wiersz('zakupy', '<K_40>1.00</K_40><K_41>0.23</K_41><K_42>1.00</K_42><K_43>0.23</K_43><K_44>0.00</K_44>');
    expect(zwykly).not.toHaveProperty('kwotyPozaNabyciem');
    expect(zwykly).not.toHaveProperty('importTowarow');
  });
});

describe('parseJpkV7mXml: plik z innego programu', () => {
  it('pliki testowe przechodzą oficjalny XSD', async () => {
    expect((await validateJpkV7m(BEZ_PREFIKSU)).errors).toEqual([]);
    expect((await validateJpkV7m(Z_PREFIKSEM)).errors).toEqual([]);
  });

  it('cztery oznaczenia, korekta z minusem, wiersz bez NIP i kontrahent zagraniczny', () => {
    const plik = odczytaj(BEZ_PREFIKSU);
    expect(plik.naglowek).toEqual({ kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2026, miesiac: 11, cel: 'korekta' });
    const skrot = (w: PlikJpkV7m['sprzedaz'][number] | PlikJpkV7m['zakupy'][number]) => [
      w.lp, w.numerDokumentu, w.nipKontrahenta, w.oznaczenie.rodzaj === 'numer' ? w.oznaczenie.numer : w.oznaczenie.rodzaj, w.nettoGr, w.vatGr, w.marzaBruttoGr, w.typDokumentu,
    ];
    expect(plik.sprzedaz.map(skrot)).toEqual([
      // K_13 200,00 + K_17 100,00 + K_19 1000,10; K_14 jest częścią K_13.
      [1, 'FV/001/11/2026', '5252241585', KSEF(1), 130_010, 23_802, 0, null],
      [2, 'KOR/002/11/2026', '5252241585', 'OFF', -10_010, -2_302, 0, null],
      [3, '000123', null, 'BFK', 50, 0, 0, null],
      // K_12 jest częścią K_11.
      [4, 'FV/004/11/2026', null, 'DI', 30_000, 0, 0, null],
      [5, 'RO/11', null, 'DI', 0, 0, 61_500, 'RO'],
      // K_24 230,00 pomniejszone o K_35 30,00, jak w PodatekNalezny.
      [6, 'WNT/1', null, 'BFK', 100_000, 20_000, 0, null],
      // Faktura do paragonu: własne kwoty zostają, ale poza sumą rejestru.
      [7, 'FP/7', '5252241585', 'BFK', 50_000, 11_500, 0, 'FP'],
    ]);
    expect(plik.sprzedaz[0]).toMatchObject({ dataWystawienia: '2026-11-02', dataSprzedazy: '2026-10-31' });
    expect(plik.sprzedaz[3]).toMatchObject({ numerKontrahenta: '123456789', krajKontrahenta: 'DE' });
    expect(plik.zakupy.map(skrot)).toEqual([
      [1, 'FZ/1/2026', '5252241585', KSEF(7), 501_001, 115_230, 0, null],
      [2, 'FZ/KOR/2', '5252241585', 'OFF', -1_001, -230, 0, null],
      [3, '1e3', null, 'BFK', 7_000, 805, 0, 'MK'],
      [4, 'PK/4', '5252241585', 'DI', 0, 175, 9_999, 'WEW'],
      [5, 'RR/5', '5252241585', 'BFK', 10_000, 700, 0, 'VAT_RR'],
    ]);
    expect(plik.zakupy[0]).toMatchObject({ dataWystawienia: '2026-11-02', dataWplywu: '2026-11-06' });
    // Sumy kontrolne z samego pliku: PodatekNalezny 415,00 (bez FP) i PodatekNaliczony 1166,80 (z MK, VAT_RR i WEW).
    expect(sumaVatGr(plik.sprzedaz)).toBe(41_500);
    expect(sumaVatGr(plik.zakupy)).toBe(116_680);
  });

  it('prefiks przestrzeni nazw nie zmienia wyniku, BOM na początku też nie', () => {
    expect(Z_PREFIKSEM).toContain('<tns:SprzedazWiersz>');
    expect(parseJpkV7mXml(Z_PREFIKSEM)).toEqual(parseJpkV7mXml(BEZ_PREFIKSU));
    expect(parseJpkV7mXml(`\uFEFF${BEZ_PREFIKSU}`)).toEqual(parseJpkV7mXml(BEZ_PREFIKSU));
  });

  it('NIP z prefiksem PL i kreskami to ten sam NIP; numer, który nie jest NIP-em, zostaje numerem', () => {
    const zNumerem = (numer: string) => odczytaj(zmien(BEZ_PREFIKSU, '<NrKontrahenta>5252241585<', `<NrKontrahenta>${numer}<`)).sprzedaz[0];
    expect(zNumerem('PL 525-224-15-85')).toMatchObject({ nipKontrahenta: '5252241585', numerKontrahenta: 'PL 525-224-15-85' });
    expect(zNumerem('DE123456789')).toMatchObject({ nipKontrahenta: null, numerKontrahenta: 'DE123456789' });
    expect(zNumerem('brak')).toMatchObject({ nipKontrahenta: null, numerKontrahenta: null });
    // Dziesięć cyfr z innym krajem to nie polski NIP.
    const zagraniczny = zmien(BEZ_PREFIKSU, '<NrKontrahenta>123456789<', '<NrKontrahenta>1234567890<');
    expect(odczytaj(zagraniczny).sprzedaz[3]).toMatchObject({ nipKontrahenta: null, numerKontrahenta: '1234567890', krajKontrahenta: 'DE' });
  });

  it('zapisy liczb dopuszczone przez XSD: plus, zero na początku, odstępy, atrybut', async () => {
    const zamiany: [string, string][] = [
      ['<OFF>1<', '<OFF>+01<'],
      ['<LpSprzedazy>2<', '<LpSprzedazy>+2<'],
      ['<Miesiac>11<', '<Miesiac> 11 <'],
      ['<K_18>8.00<', '<K_18><![CDATA[ +8.0 ]]><'],
      ['<K_17>100.00<', '<K_17 xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:t="http://crd.gov.pl/wzor/2025/12/19/14090/" xsi:type="t:TKwotowy">100<'],
    ];
    const xml = zamiany.reduce((x, [z, na]) => zmien(x, z, na), BEZ_PREFIKSU);
    expect((await validateJpkV7m(xml)).errors).toEqual([]);
    expect(parseJpkV7mXml(xml)).toEqual(parseJpkV7mXml(BEZ_PREFIKSU));
  });

  it('komentarz i instrukcja przetwarzania w wierszu i w kwocie nie zmieniają wyniku', async () => {
    const xml = zmien(zmien(BEZ_PREFIKSU, '<LpSprzedazy>1<', '<?program x?><!-- k --><LpSprzedazy>1<'), '<K_20>230.02<', '<K_20>230<!-- k --><?program x?>.02<');
    expect((await validateJpkV7m(xml)).errors).toEqual([]);
    expect(parseJpkV7mXml(xml)).toEqual(parseJpkV7mXml(BEZ_PREFIKSU));
  });

  it('słowo DOCTYPE w komentarzu i w CDATA to nie DTD', () => {
    const xml = zmien(zmien(BEZ_PREFIKSU, '<JPK ', '<!-- <!DOCTYPE JPK> <JPK xmlns="x"> --><JPK '), '>BRAK</NazwaKontrahenta>', '><![CDATA[<!DOCTYPE a>]]></NazwaKontrahenta>');
    expect(parseJpkV7mXml(xml)).toEqual(parseJpkV7mXml(BEZ_PREFIKSU));
  });

  it('nietypowy, ale poprawny początek pliku', async () => {
    const xml = zmien(
      BEZ_PREFIKSU,
      '<JPK xmlns="http://crd',
      `<?program <!DOCTYPE a> ?>\n<JPK xmlns:xsi='http://www.w3.org/2001/XMLSchema-instance' xsi:schemaLocation="a > b.xsd"\n  xmlns = "http:&#47;/crd`,
    );
    expect((await validateJpkV7m(xml)).errors).toEqual([]);
    expect(parseJpkV7mXml(xml)).toEqual(parseJpkV7mXml(BEZ_PREFIKSU));
  });

  it('numer dokumentu: odwołania do znaków, CDATA i łamanie wiersza jak w xsd:token', () => {
    const numer = (tresc: string) => odczytaj(zmien(BEZ_PREFIKSU, '>FV/001/11/2026<', `>${tresc}<`)).sprzedaz[0]!.numerDokumentu;
    expect(numer('FV&#47;1&#x141;')).toBe('FV/1Ł');
    expect(numer('<![CDATA[FV & 1]]>')).toBe('FV & 1');
    expect(numer('&#13; FV\n   1 &#9;')).toBe('FV 1');
  });
});

describe('POLA_KWOT_JPK_V7M: tabela pól zgodna ze schematem MF', () => {
  const xsd = readFileSync(join(process.cwd(), 'lib/exports/schemas/jpk-v7m3/schemat.xsd'), 'utf8');
  const wiersz = (nazwa: string) => {
    const od = xsd.indexOf(`name="${nazwa}"`);
    return xsd.slice(od, xsd.indexOf(nazwa === 'SprzedazWiersz' ? 'name="SprzedazCtrl"' : 'name="ZakupCtrl"', od));
  };
  const pola = (blok: string) =>
    [...blok.matchAll(/<xsd:element name="(\w+)" type="tns:TKwotowy"[^>]*>\s*<xsd:annotation>\s*<xsd:documentation>([^<]+)</g)].map((m) => ({ pole: m[1]!, opis: m[2]! }));
  const zRola = (tabela: Readonly<Record<string, string>>, rola: string) => Object.keys(tabela).filter((p) => tabela[p] === rola);

  it.each([['sprzedaz', 'SprzedazWiersz', 28], ['zakupy', 'ZakupWiersz', 8]] as const)('%s: każde pole kwoty ze schematu, z rolą z opisu pola', (rejestr, element, ile) => {
    const tabela: Readonly<Record<string, string>> = POLA_KWOT_JPK_V7M[rejestr];
    const zeSchematu = pola(wiersz(element));
    expect(zeSchematu).toHaveLength(ile + 1);
    expect(Object.keys(tabela).sort()).toEqual(zeSchematu.map((p) => p.pole).sort());
    for (const { pole, opis } of zeSchematu) {
      const podstawa = /^Wysokość podstawy opodatkowania|^Wartość netto/.test(opis);
      const marza = pole.endsWith('_Marza');
      expect([pole, tabela[pole]]).toEqual([pole, expect.stringMatching(marza ? /^marza$/ : podstawa ? /^(netto|czesc)$/ : /^(vat|vat_minus)$/)]);
    }
  });

  it.each([['sprzedaz', 'SprzedazWiersz'], ['zakupy', 'ZakupWiersz']] as const)('%s: znane są wszystkie pola wiersza, a pary to sekwencje dwóch kwot', (rejestr, element) => {
    // Bez samego elementu wiersza, od jego pierwszego pola.
    const blok = wiersz(element).slice(element.length + 7);
    const nazwy = [...blok.matchAll(/<xsd:element name="(\w+)"/g)].map((m) => m[1]!);
    expect([...POLA_OPISU_JPK_V7M[rejestr], ...Object.keys(POLA_KWOT_JPK_V7M[rejestr])].sort()).toEqual([...nazwy].sort());
    const pary = [...blok.matchAll(/<xsd:sequence minOccurs="0">((?:(?!<\/?xsd:sequence)[\s\S])*)<\/xsd:sequence>/g)]
      .map((m) => [...m[1]!.matchAll(/name="(K_\d+)" type="tns:TKwotowy">/g)].map((k) => k[1]!))
      .filter((k) => k.length > 0);
    expect(PARY_KWOT_JPK_V7M[rejestr]).toEqual(pary);
  });

  it('typy dokumentów to słowniki ze schematu', () => {
    const slownik = (typ: string) => {
      const blok = xsd.slice(xsd.indexOf(`<xsd:simpleType name="${typ}">`));
      return [...blok.slice(0, blok.indexOf('</xsd:simpleType>')).matchAll(/enumeration value="(\w+)"/g)].map((m) => m[1]);
    };
    expect(TYPY_DOKUMENTU_JPK_V7M).toEqual({ sprzedaz: slownik('TDowoduSprzedazy'), zakupy: slownik('TDowoduZakupu') });
  });

  it('wzór numeru KSeF jest przepisany ze schematu', () => {
    expect(xsd).toContain(`<xsd:pattern value="${WZOR_NUMERU_KSEF}"/>`);
  });

  it('podatek i podstawa sumują się tak jak PodatekNalezny, PodatekNaliczony i P_37', () => {
    const { sprzedaz, zakupy } = POLA_KWOT_JPK_V7M;
    expect(zRola(sprzedaz, 'vat')).toEqual([...WZORY_JPK_V7M.podatekNalezny.plus]);
    expect(zRola(sprzedaz, 'vat_minus').sort()).toEqual([...WZORY_JPK_V7M.podatekNalezny.minus].sort());
    expect(zRola(zakupy, 'vat')).toEqual([...WZORY_JPK_V7M.podatekNaliczony.plus]);
    expect(zRola(sprzedaz, 'netto').map((p) => p.replace('K_', 'P_'))).toEqual([...WZORY_JPK_V7M.P_37.plus]);
    expect(zRola(sprzedaz, 'czesc')).toEqual(['K_12', 'K_14']);
  });
});

describe('parseJpkV7mXml: odmowy bez wyjątku', () => {
  const naglowek = 'kodSystemowy="JPK_V7M (3)"';
  const wiersz = (numer: string, element: 'SprzedazWiersz' | 'ZakupWiersz') => {
    const m = [...BEZ_PREFIKSU.matchAll(new RegExp(`<${element}>[\\s\\S]*?</${element}>`, 'g'))].find((x) => x[0].includes(numer));
    return m![0];
  };
  const wWierszu = (numer: string, element: 'SprzedazWiersz' | 'ZakupWiersz', z: string, na: string) =>
    zmien(BEZ_PREFIKSU, wiersz(numer, element), zmien(wiersz(numer, element), z, na));

  const PRZYPADKI: [string, () => string, KodOdmowyJpkV7m][] = [
    ['pusty tekst', () => '', 'nie_xml'],
    ['zwykły tekst', () => 'to nie jest plik', 'nie_xml'],
    ['urwany plik', () => BEZ_PREFIKSU.slice(0, 4_000), 'nie_xml'],
    ['faktura FA(3)', () => '<Faktura><Naglowek/></Faktura>', 'inny_rodzaj'],
    ['JPK bez nagłówka', () => '<JPK/>', 'inny_rodzaj'],
    ['JPK_FA', () => zmien(BEZ_PREFIKSU, naglowek, 'kodSystemowy="JPK_FA (4)"'), 'inny_rodzaj'],
    ['JPK_V7K', () => zmien(BEZ_PREFIKSU, naglowek, 'kodSystemowy="JPK_V7K (3)"'), 'inny_rodzaj'],
    ['JPK_V7M(2)', () => zmien(BEZ_PREFIKSU, naglowek, 'kodSystemowy="JPK_V7M (2)"'), 'starsza_wersja'],
    ['JPK_V7M(1)', () => zmien(BEZ_PREFIKSU, naglowek, 'kodSystemowy="JPK_V7M (1)"'), 'starsza_wersja'],
    ['JPK_V7M(4)', () => zmien(BEZ_PREFIKSU, naglowek, 'kodSystemowy="JPK_V7M (4)"'), 'nowsza_wersja'],
    ['DTD z encją', () => zmien(BEZ_PREFIKSU, '<JPK ', '<!DOCTYPE JPK [<!ENTITY a "b">]>\n<JPK '), 'dtd'],
    ['DTD za instrukcją z początkiem komentarza', () => zmien(BEZ_PREFIKSU, '<JPK ', '<?x <!-- ?><!DOCTYPE JPK><JPK '), 'dtd'],
    ['encja poza prologiem', () => zmien(BEZ_PREFIKSU, '<Ewidencja>', '<!ENTITY a "b"><Ewidencja>'), 'dtd'],
    ['JPK_V7M(3) bez przestrzeni nazw', () => BEZ_PREFIKSU.replace(/ xmlns="[^"]*"/, ''), 'inny_rodzaj'],
    ['JPK_V7M(3) z przestrzenią nazw wersji (2)', () => zmien(BEZ_PREFIKSU, '2025/12/19/14090', '2021/12/27/11148'), 'inny_rodzaj'],
    ['plik ponad limit', () => `${BEZ_PREFIKSU}${' '.repeat(UPLOAD_FILE_LIMIT_BYTES)}`, 'za_duzy'],
    ['limit w bajtach, nie w znakach', () => 'ł'.repeat(UPLOAD_FILE_LIMIT_BYTES / 2 + 1), 'za_duzy'],
    ['miesiąc 13', () => zmien(BEZ_PREFIKSU, '<Miesiac>11<', '<Miesiac>13<'), 'zly_naglowek'],
    ['bez NIP podatnika', () => zmien(BEZ_PREFIKSU, '<NIP>1234567890</NIP>', ''), 'zly_naglowek'],
    ['nieznany cel', () => zmien(BEZ_PREFIKSU, '>2</CelZlozenia>', '>0</CelZlozenia>'), 'zly_naglowek'],
    ['sama deklaracja', () => BEZ_PREFIKSU.replace(/<Ewidencja>[\s\S]*<\/Ewidencja>/, ''), 'brak_ewidencji'],
    ['literówka w nazwie wiersza', () => BEZ_PREFIKSU.replace('<SprzedazWiersz>', '<SprzedazWierszz>').replace('</SprzedazWiersz>', '</SprzedazWierszz>'), 'niepelna_ewidencja'],
    ['usunięty wiersz sprzedaży', () => zmien(BEZ_PREFIKSU, wiersz('000123', 'SprzedazWiersz'), ''), 'niepelna_ewidencja'],
    ['usunięty wiersz zakupu', () => zmien(BEZ_PREFIKSU, wiersz('1e3', 'ZakupWiersz'), ''), 'niepelna_ewidencja'],
    ['bez sum kontrolnych', () => BEZ_PREFIKSU.replace(/<ZakupCtrl>[\s\S]*<\/ZakupCtrl>/, ''), 'niepelna_ewidencja'],
    ['pusty wiersz', () => zmien(BEZ_PREFIKSU, wiersz('000123', 'SprzedazWiersz'), '<SprzedazWiersz/>'), 'zly_wiersz'],
  ];

  it.each(PRZYPADKI)('%s', (_nazwa, xml, kod) => {
    const wynik = odmowa(xml());
    expect(wynik.kod).toBe(kod);
    expect(wynik.komunikat).toMatch(/^[A-ZŻŹĆŁŚ„].{20,}\.$/);
    expect(wynik.komunikat).not.toContain('—');
  });

  it('każdy kod ma inny komunikat', () => {
    const wyniki = new Map(PRZYPADKI.map(([, xml]) => odmowa(xml())).map((w) => [w.kod, w.komunikat]));
    wyniki.set('zla_kwota', odmowa(zmien(BEZ_PREFIKSU, '1000.10', '1000,10')).komunikat);
    expect(new Set(wyniki.values()).size).toBe(wyniki.size);
    expect(wyniki.size).toBe(11);
  });

  it.each([
    ['przecinek', '<K_20>1,00</K_20>'],
    ['trzy miejsca po przecinku', '<K_20>1.005</K_20>'],
    ['puste pole', '<K_20/>'],
    ['pole dwa razy', '<K_20>1.00</K_20><K_20>1.00</K_20>'],
    ['ponad bezpieczny zakres', '<K_20>9999999999999999.00</K_20>'],
  ])('kwota nie do odczytania (%s): rejestr, numer wiersza i pole', (_nazwa, na) => {
    const wynik = odmowa(wWierszu('KOR/002/11/2026', 'SprzedazWiersz', '<K_20>-23.02</K_20>', na));
    expect(wynik).toMatchObject({ kod: 'zla_kwota', rejestr: 'sprzedaz', wiersz: 2 });
    expect(wynik.komunikat).toContain('sprzedaży');
    expect(wynik.komunikat).toContain('wierszu 2');
    expect(wynik.komunikat).toContain('K_20');
  });

  it('zła kwota w polu spoza sum i w zakupach też zatrzymuje plik', () => {
    expect(odmowa(zmien(BEZ_PREFIKSU, '<K_14>50.00<', '<K_14>x<'))).toMatchObject({ kod: 'zla_kwota', rejestr: 'sprzedaz', wiersz: 1 });
    expect(odmowa(zmien(BEZ_PREFIKSU, '<ZakupVAT_Marza>99.99<', '<ZakupVAT_Marza>x<'))).toMatchObject({ kod: 'zla_kwota', rejestr: 'zakupy', wiersz: 4 });
  });

  it.each([
    ['bez oznaczenia KSeF', '<OFF>1</OFF>', ''],
    ['dwa oznaczenia', '<OFF>1</OFF>', '<OFF>1</OFF><DI>1</DI>'],
    ['znacznik inny niż 1', '<OFF>1</OFF>', '<OFF>0</OFF>'],
    ['pusty numer KSeF', '<OFF>1</OFF>', '<NrKSeF/>'],
    ['BRAK zamiast numeru KSeF', '<OFF>1</OFF>', '<NrKSeF>BRAK</NrKSeF>'],
    ['podstawa bez podatku', '<K_20>-23.02</K_20>', ''],
    ['podatek bez podstawy', '<K_19>-100.10</K_19>', ''],
    ['literówka w nazwie pola kwoty', '<K_20>-23.02</K_20>', '<K_20>-23.02</K_20><K18>1.00</K18>'],
    ['typ dokumentu spoza słownika', '<OFF>1</OFF>', '<OFF>1</OFF><TypDokumentu>MK</TypDokumentu>'],
    ['bez numeru dokumentu', '<DowodSprzedazy>KOR/002/11/2026</DowodSprzedazy>', ''],
    ['element w środku numeru', 'KOR/002/11/2026<', 'KOR/002<b>x</b><'],
    ['bez numeru kontrahenta', '<NrKontrahenta>5252241585</NrKontrahenta>', ''],
    ['data, której nie ma', '2026-11-03', '2026-11-31'],
    ['pole kwoty spoza schematu', '<OFF>1</OFF>', '<OFF>1</OFF><K_42>1.00</K_42>'],
  ])('wiersz niezgodny ze strukturą (%s): numer wiersza w odmowie', (_nazwa, z, na) => {
    expect(odmowa(wWierszu('KOR/002/11/2026', 'SprzedazWiersz', z, na))).toMatchObject({ kod: 'zly_wiersz', rejestr: 'sprzedaz', wiersz: 2 });
  });
});

describe('parseJpkV7mXml: duży plik', () => {
  it('5 000 wierszy w mniej niż 3 s, każdy z odwołaniem do znaku w nazwie', () => {
    const wzor = /<SprzedazWiersz>[\s\S]*?<\/SprzedazWiersz>/.exec(BEZ_PREFIKSU)![0];
    const wiersze = Array.from({ length: 5_000 }, (_, i) => wzor.replace('<LpSprzedazy>1<', `<LpSprzedazy>${i + 1}<`)).join('\n');
    const xml = BEZ_PREFIKSU.replace(/<SprzedazWiersz>[\s\S]*<\/SprzedazWiersz>/, () => wiersze)
      .replace('<LiczbaWierszySprzedazy>7<', '<LiczbaWierszySprzedazy>5000<');
    const start = performance.now();
    const plik = odczytaj(xml);
    const czas = performance.now() - start;
    expect(plik.sprzedaz).toHaveLength(5_000);
    expect(plik.sprzedaz.at(-1)).toMatchObject({ lp: 5_000, nettoGr: 130_010 });
    expect(czas).toBeLessThan(3_000);
  });
});
