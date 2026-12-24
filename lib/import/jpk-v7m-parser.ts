import { XMLParser } from 'fast-xml-parser';

import { kwota, suma, type Wezel } from '@/lib/bezpieczniki/jpk-ctrl';
import { isIsoDay } from '@/lib/invoices/receipt-invoice';
import { UPLOAD_FILE_LIMIT_BYTES, UPLOAD_FILE_LIMIT_LABEL } from '@/lib/upload-limit';
import { DEKODER_XML, dekodujOdwolaniaXml } from '@/lib/xml/odwolania-znakow';

/**
 * Odczyt gotowego pliku JPK_V7M(3), także z innego programu (Z-022): nagłówek
 * i wiersze ewidencji sprzedaży i zakupów. Struktura: wzór CRWDE
 * 2025/12/19/14090 (`lib/exports/schemas/jpk-v7m3/schemat.xsd`).
 *
 * Czysta funkcja: bez bazy i bez wyjątków. Plik, którego nie da się odczytać
 * w całości, to odmowa z kodem i komunikatem, a nie wynik z pominiętym wierszem:
 * pominięty wiersz wyglądałby przy porównaniu jak brakująca faktura.
 *
 * Dlatego pole spoza schematu, brak drugiego pola z pary i liczba wierszy inna
 * niż w sumach kontrolnych też są odmową. Pełnym walidatorem to nie jest: nie
 * sprawdza kwot kontrolnych, deklaracji, kolejności pól, słowników (poza typem
 * dokumentu) ani cyfry kontrolnej NIP. Numer KSeF wraca tak, jak stoi w pliku.
 */

/**
 * Rola pola kwoty w sumach wiersza:
 * - `netto`: podstawa opodatkowania (sprzedaż) albo wartość netto (zakupy);
 * - `vat`: podatek należny albo naliczony do odliczenia;
 * - `vat_minus`: podatek, o który opis `PodatekNalezny` pomniejsza sumę;
 * - `czesc`: podstawa zawarta już w innym polu, więc poza sumą;
 * - `marza`: wartość brutto w procedurze marży, ani netto, ani podatek.
 */
type RolaPola = 'netto' | 'vat' | 'vat_minus' | 'czesc' | 'marza';

/**
 * Wszystkie pola kwot wiersza ze schematu MF. Źródło ról: opisy pól K_ (które
 * jest podstawą, a które podatkiem) oraz wzory sum w opisach `PodatekNalezny`,
 * `PodatekNaliczony` i P_37. We wzorze P_37 nie ma P_12 i P_14: usługi z art. 100
 * ust. 1 pkt 4 są już w K_11, a dostawa z art. 129 w K_13.
 */
export const POLA_KWOT_JPK_V7M = {
  sprzedaz: {
    K_10: 'netto', // zwolnione
    K_11: 'netto', // poza terytorium kraju
    K_12: 'czesc', // w tym usługi z art. 100 ust. 1 pkt 4 (część K_11)
    K_13: 'netto', // 0%
    K_14: 'czesc', // w tym dostawa z art. 129 (część K_13)
    K_15: 'netto', // 5%
    K_16: 'vat',
    K_17: 'netto', // 7% albo 8%
    K_18: 'vat',
    K_19: 'netto', // 22% albo 23%
    K_20: 'vat',
    K_21: 'netto', // wewnątrzwspólnotowa dostawa towarów
    K_22: 'netto', // eksport towarów
    K_23: 'netto', // wewnątrzwspólnotowe nabycie towarów
    K_24: 'vat',
    K_25: 'netto', // import towarów z art. 33a
    K_26: 'vat',
    K_27: 'netto', // import usług bez art. 28b
    K_28: 'vat',
    K_29: 'netto', // import usług z art. 28b
    K_30: 'vat',
    K_31: 'netto', // podatnikiem jest nabywca (art. 17 ust. 1 pkt 5)
    K_32: 'vat',
    K_33: 'vat', // spis z natury (art. 14 ust. 5)
    K_34: 'vat', // zwrot ulgi na kasy (art. 111 ust. 6)
    K_35: 'vat_minus', // nabycie środków transportu, wpłacane osobno
    K_36: 'vat_minus', // nabycie towarów z art. 103 ust. 5aa, wpłacane osobno
    K_360: 'vat_minus', // niezwrócona kaucja, wpłacana przez podmiot reprezentujący
    SprzedazVAT_Marza: 'marza',
  },
  zakupy: {
    K_40: 'netto', // środki trwałe
    K_41: 'vat',
    K_42: 'netto', // pozostałe nabycia
    K_43: 'vat',
    K_44: 'vat', // korekty podatku naliczonego: środki trwałe
    K_45: 'vat', // korekty podatku naliczonego: pozostałe nabycia
    K_46: 'vat', // korekta z art. 89b ust. 1
    K_47: 'vat', // korekta z art. 89b ust. 4
    ZakupVAT_Marza: 'marza',
  },
} as const satisfies Record<string, Readonly<Record<string, RolaPola>>>;

/** Pola, które schemat dopuszcza tylko razem (podstawa i podatek); samo jedno znaczy, że kwota zginęła. */
export const PARY_KWOT_JPK_V7M = {
  sprzedaz: [['K_15', 'K_16'], ['K_17', 'K_18'], ['K_19', 'K_20'], ['K_23', 'K_24'], ['K_25', 'K_26'], ['K_27', 'K_28'], ['K_29', 'K_30'], ['K_31', 'K_32']],
  zakupy: [['K_40', 'K_41'], ['K_42', 'K_43']],
} as const;

/** Pozostałe pola wiersza ze schematu. Tych, których nie zwracamy (nazwa, GTU, procedury), nie sprawdzamy. */
export const POLA_OPISU_JPK_V7M = {
  sprzedaz: [
    'LpSprzedazy', 'KodKrajuNadaniaTIN', 'NrKontrahenta', 'NazwaKontrahenta', 'DowodSprzedazy', 'DataWystawienia', 'DataSprzedazy',
    'NrKSeF', 'OFF', 'BFK', 'DI', 'TypDokumentu',
    'GTU_01', 'GTU_02', 'GTU_03', 'GTU_04', 'GTU_05', 'GTU_06', 'GTU_07', 'GTU_08', 'GTU_09', 'GTU_10', 'GTU_11', 'GTU_12', 'GTU_13',
    'WSTO_EE', 'IED', 'TP', 'TT_WNT', 'TT_D', 'MR_T', 'MR_UZ', 'I_42', 'I_63', 'B_SPV', 'B_SPV_DOSTAWA', 'B_MPV_PROWIZJA',
    'KorektaPodstawyOpodt', 'TerminPlatnosci', 'DataZaplaty',
  ],
  zakupy: [
    'LpZakupu', 'KodKrajuNadaniaTIN', 'NrDostawcy', 'NazwaDostawcy', 'DowodZakupu', 'DataZakupu', 'DataWplywu',
    'NrKSeF', 'OFF', 'BFK', 'DI', 'DokumentZakupu', 'IMP',
  ],
} as const;

const POLA_WIERSZA = {
  sprzedaz: new Set<string>([...POLA_OPISU_JPK_V7M.sprzedaz, ...Object.keys(POLA_KWOT_JPK_V7M.sprzedaz)]),
  zakupy: new Set<string>([...POLA_OPISU_JPK_V7M.zakupy, ...Object.keys(POLA_KWOT_JPK_V7M.zakupy)]),
};
/** Kwoty zakupów, które nie są podstawą ani podatkiem samego nabycia. */
const POZA_NABYCIEM = ['K_44', 'K_45', 'K_46', 'K_47', 'ZakupVAT_Marza'] as const satisfies readonly (keyof (typeof POLA_KWOT_JPK_V7M)['zakupy'])[];
const POLA_EWIDENCJI = new Set(['SprzedazWiersz', 'SprzedazCtrl', 'ZakupWiersz', 'ZakupCtrl']);

/** Słowniki TDowoduSprzedazy (`TypDokumentu`) i TDowoduZakupu (`DokumentZakupu`) ze schematu. */
export const TYPY_DOKUMENTU_JPK_V7M = {
  sprzedaz: ['RO', 'WEW', 'FP'],
  zakupy: ['MK', 'VAT_RR', 'WEW'],
} as const;

/** Wzór numeru KSeF z typu TNumerKSeF w schemacie. */
export const WZOR_NUMERU_KSEF =
  '([1-9]((\\d[1-9])|([1-9]\\d))\\d{7}|M\\d{9}|[A-Z]{3}\\d{7})-(20[2-9][0-9]|2[1-9][0-9]{2}|[3-9][0-9]{3})(0[1-9]|1[0-2])(0[1-9]|[1-2][0-9]|3[0-1])-([0-9A-F]{6})-?([0-9A-F]{6})-([0-9A-F]{2})';
const NUMER_KSEF = new RegExp(`^(?:${WZOR_NUMERU_KSEF})$`);

export type RejestrJpkV7m = keyof typeof POLA_KWOT_JPK_V7M;

/** Numer KSeF albo znacznik: OFF (offline bez numeru), BFK (faktura poza KSeF), DI (inny dowód). */
export type OznaczenieKsef = { rodzaj: 'numer'; numer: string } | { rodzaj: 'OFF' | 'BFK' | 'DI' };

interface WierszJpkV7m {
  lp: number;
  /** Tak, jak w pliku; „BRAK” też. */
  numerDokumentu: string;
  /** Polski NIP, 10 cyfr bez kresek i „PL”; null, gdy go nie ma albo kontrahent ma numer z innego kraju. */
  nipKontrahenta: string | null;
  /** Numer kontrahenta z pliku, także zagraniczny; null przy „BRAK”. */
  numerKontrahenta: string | null;
  krajKontrahenta: string | null;
  dataWystawienia: string;
  oznaczenie: OznaczenieKsef;
  /** Kwoty tego wiersza, także przy FP (zob. `sumaVatGr`). */
  nettoGr: number;
  /** W zakupach tylko podatek do odliczenia, więc bywa niższy niż na fakturze. */
  vatGr: number;
  /** Sprzedaż albo nabycie brutto w procedurze marży: te kwoty nie wchodzą do netto ani VAT. */
  marzaBruttoGr: number;
}

export interface WierszSprzedazyJpkV7m extends WierszJpkV7m {
  /**
   * RO: raport z kasy, WEW: dowód wewnętrzny, FP: faktura do paragonu. Sprzedaż
   * z FP jest już w raporcie z kasy, więc FP nie wchodzi do `PodatekNalezny`
   * (opis tego pola w schemacie; art. 109 ust. 3d ustawy o VAT)
   * ani do sumy rejestru: sumę licz przez `sumaVatGr`, nie przez dodanie wierszy.
   */
  typDokumentu: (typeof TYPY_DOKUMENTU_JPK_V7M)['sprzedaz'][number] | null;
  /** null, gdy plik jej nie podaje (schemat: podaje się ją, gdy różni się od daty wystawienia). */
  dataSprzedazy: string | null;
  /** Pole `KorektaPodstawyOpodt`: korekta podstawy i podatku z art. 89a ust. 1 i 4 (ulga na złe długi). Tylko, gdy wiersz je ma. */
  korektaPodstawy?: true;
}

export interface WierszZakupuJpkV7m extends WierszJpkV7m {
  /** MK: metoda kasowa u dostawcy, VAT_RR: faktura od rolnika ryczałtowego, WEW: dowód wewnętrzny. Wszystkie wchodzą do sumy. */
  typDokumentu: (typeof TYPY_DOKUMENTU_JPK_V7M)['zakupy'][number] | null;
  dataWplywu: string | null;
  /** Oznaczenie `IMP` (import towarów). Tylko, gdy wiersz je ma. */
  importTowarow?: true;
  /** Kwota inna niż zero w polu spoza K_40-K_43 (korekty podatku K_44-K_47 albo nabycie w marży). Tylko, gdy taka jest. */
  kwotyPozaNabyciem?: true;
}

export interface PlikJpkV7m {
  naglowek: { kodSystemowy: string; nip: string; rok: number; miesiac: number; cel: 'zlozenie' | 'korekta' };
  sprzedaz: WierszSprzedazyJpkV7m[];
  zakupy: WierszZakupuJpkV7m[];
}

export type KodOdmowyJpkV7m =
  | 'za_duzy'
  | 'dtd'
  | 'nie_xml'
  | 'inny_rodzaj'
  | 'starsza_wersja'
  | 'nowsza_wersja'
  | 'zly_naglowek'
  | 'brak_ewidencji'
  | 'niepelna_ewidencja'
  | 'zly_wiersz'
  | 'zla_kwota';

export interface OdmowaJpkV7m {
  ok: false;
  kod: KodOdmowyJpkV7m;
  /** Po polsku, do pokazania klientowi. */
  komunikat: string;
  /** Przy `zly_wiersz` i `zla_kwota`. */
  rejestr?: RejestrJpkV7m;
  /** Kolejny numer wiersza w rejestrze, od 1. */
  wiersz?: number;
}

export type WynikJpkV7m = { ok: true; plik: PlikJpkV7m } | OdmowaJpkV7m;

const WERSJA = 3;
const PRZESTRZEN_NAZW = 'http://crd.gov.pl/wzor/2025/12/19/14090/';
/** Granice pola Rok w schemacie: `TNaglowek` (od 2026) i `TRok` (do 2090). */
const ROK_OD = 2026;
const ROK_DO = 2090;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  // Wartości i atrybuty jako tekst: „000123” i „1e3” to numery faktur, kwoty czyta `kwota`.
  parseAttributeValue: false,
  parseTagValue: false,
  entityDecoder: DEKODER_XML,
  trimValues: true,
  removeNSPrefix: true,
  ignorePiTags: true,
  isArray: (nazwa) => nazwa === 'SprzedazWiersz' || nazwa === 'ZakupWiersz',
});

export function parseJpkV7mXml(xml: string): WynikJpkV7m {
  if (Buffer.byteLength(xml, 'utf8') > UPLOAD_FILE_LIMIT_BYTES) {
    return odmowa('za_duzy', `Plik jest większy niż ${UPLOAD_FILE_LIMIT_LABEL}, a tyle można odczytać najwyżej.`);
  }
  const tresc = xml.replace(/^\uFEFF/, '');
  if (maDtd(tresc)) {
    return odmowa('dtd', 'Plik zawiera definicję DTD, której w pliku JPK nie ma. Pobierz plik jeszcze raz z programu, w którym powstał.');
  }
  let dokument: Wezel | null;
  try {
    dokument = wezel(parser.parse(tresc, true));
  } catch {
    dokument = null;
  }
  if (!dokument) {
    return odmowa('nie_xml', 'Tego pliku nie da się odczytać jako XML: jest uszkodzony, urwany albo ma inny format.');
  }

  const jpk = wezel(dokument.JPK);
  const naglowek = wezel(jpk?.Naglowek);
  const kodSystemowy = tekst(wezel(naglowek?.KodFormularza)?.['@_kodSystemowy']);
  const wersja = /^JPK_V7M ?\((\d{1,3})\)$/.exec(kodSystemowy ?? '');
  if (!jpk || !naglowek || !kodSystemowy || !wersja) {
    return odmowa('inny_rodzaj', 'To nie jest miesięczny plik JPK_V7M, tylko inny plik XML albo inny rodzaj JPK.');
  }
  if (Number(wersja[1]) < WERSJA) {
    return odmowa('starsza_wersja', `To plik w starszej wersji struktury: ${kodSystemowy}. Odczytać można tylko JPK_V7M (3).`);
  }
  if (Number(wersja[1]) > WERSJA) {
    return odmowa('nowsza_wersja', `To plik w nowszej wersji struktury: ${kodSystemowy}. Na razie odczytać można tylko JPK_V7M (3).`);
  }

  if (przestrzenKorzenia(tresc) !== PRZESTRZEN_NAZW) {
    return odmowa('inny_rodzaj', 'Plik podaje się za JPK_V7M (3), ale nie ma przestrzeni nazw tej struktury, więc nie wiadomo, co zawierają jego pola.');
  }

  const podmiot = wezel(jpk.Podmiot1);
  const osoba = wezel(podmiot?.OsobaNiefizyczna) ?? wezel(podmiot?.OsobaFizyczna);
  const nip = polskiNip(tekst(osoba?.NIP));
  const rok = liczba(naglowek.Rok);
  const miesiac = liczba(naglowek.Miesiac);
  const cel = ([undefined, 'zlozenie', 'korekta'] as const)[liczba(naglowek.CelZlozenia) ?? 0];
  const brakuje = [
    nip === null && 'NIP podatnika',
    (rok === null || rok < ROK_OD || rok > ROK_DO) && 'rok',
    (miesiac === null || miesiac < 1 || miesiac > 12) && 'miesiąc',
    cel === undefined && 'cel złożenia',
  ].filter((x) => x !== false);
  if (nip === null || rok === null || miesiac === null || cel === undefined || brakuje.length > 0) {
    return odmowa('zly_naglowek', `W nagłówku pliku brakuje danych albo są niepoprawne: ${brakuje.join(', ')}.`);
  }

  const ewidencja = wezel(jpk.Ewidencja);
  if (!ewidencja) {
    return odmowa('brak_ewidencji', 'Plik nie zawiera ewidencji sprzedaży i zakupów, tylko nagłówek albo samą deklarację.');
  }
  const obcy = obcePole(ewidencja, POLA_EWIDENCJI);
  if (obcy) {
    return odmowa('niepelna_ewidencja', `W ewidencji pliku jest element spoza struktury JPK_V7M (${obcy}), więc nie wiadomo, czy odczyt byłby pełny.`);
  }
  const sprzedaz = wiersze(ewidencja.SprzedazWiersz, 'sprzedaz', (w, wspolne) => {
    const dataSprzedazy = dzien(w, 'DataSprzedazy');
    if (dataSprzedazy === undefined) return 'DataSprzedazy';
    const typDokumentu = zeSlownika(w, 'TypDokumentu', TYPY_DOKUMENTU_JPK_V7M.sprzedaz);
    if (typDokumentu === undefined) return 'TypDokumentu';
    return { ...wspolne, dataSprzedazy, typDokumentu, ...(Object.hasOwn(w, 'KorektaPodstawyOpodt') ? { korektaPodstawy: true as const } : {}) };
  });
  if (!Array.isArray(sprzedaz)) return sprzedaz;
  const zakupy = wiersze(ewidencja.ZakupWiersz, 'zakupy', (w, wspolne) => {
    const dataWplywu = dzien(w, 'DataWplywu');
    if (dataWplywu === undefined) return 'DataWplywu';
    const typDokumentu = zeSlownika(w, 'DokumentZakupu', TYPY_DOKUMENTU_JPK_V7M.zakupy);
    if (typDokumentu === undefined) return 'DokumentZakupu';
    return {
      ...wspolne, dataWplywu, typDokumentu,
      ...(Object.hasOwn(w, 'IMP') ? { importTowarow: true as const } : {}),
      ...(POZA_NABYCIEM.some((pole) => kwotaPola(w, pole) !== 0) ? { kwotyPozaNabyciem: true as const } : {}),
    };
  });
  if (!Array.isArray(zakupy)) return zakupy;
  const zlaLiczba =
    liczba(wezel(ewidencja.SprzedazCtrl)?.LiczbaWierszySprzedazy) !== sprzedaz.length
      ? 'sprzedaży'
      : liczba(wezel(ewidencja.ZakupCtrl)?.LiczbaWierszyZakupow) !== zakupy.length
        ? 'zakupów'
        : null;
  if (zlaLiczba) {
    return odmowa('niepelna_ewidencja', `Liczba wierszy ${zlaLiczba} w pliku nie zgadza się z jego sumami kontrolnymi, więc plik może być niepełny.`);
  }

  return { ok: true, plik: { naglowek: { kodSystemowy, nip, rok, miesiac, cel }, sprzedaz, zakupy } };
}

/**
 * VAT rejestru liczony tak, jak `PodatekNalezny` albo `PodatekNaliczony`: „z wyłączeniem
 * faktur oznaczonych FP” (opis pola w schemacie). null, gdy suma wychodzi poza zakres.
 */
export function sumaVatGr(wiersze: readonly (WierszSprzedazyJpkV7m | WierszZakupuJpkV7m)[]): number | null {
  return suma(wiersze.map((w) => (w.typDokumentu === 'FP' ? 0 : w.vatGr)));
}

/** Nazwy pól wspólnych danych w obu rejestrach. */
const POLA = {
  sprzedaz: { lp: 'LpSprzedazy', numer: 'DowodSprzedazy', kontrahent: 'NrKontrahenta', data: 'DataWystawienia' },
  zakupy: { lp: 'LpZakupu', numer: 'DowodZakupu', kontrahent: 'NrDostawcy', data: 'DataZakupu' },
} as const;

/** Wiersze rejestru albo odmowa na pierwszym, którego nie da się odczytać. `dokoncz` zwraca wiersz albo nazwę złego pola. */
function wiersze<T extends WierszJpkV7m>(
  wartosc: unknown,
  rejestr: RejestrJpkV7m,
  dokoncz: (w: Wezel, wspolne: WierszJpkV7m) => T | string,
): T[] | OdmowaJpkV7m {
  const wynik: T[] = [];
  const lista = Array.isArray(wartosc) ? wartosc : [];
  for (const [i, surowy] of lista.entries()) {
    const w = wezel(surowy) ?? {};
    const wspolne = wierszWspolny(w, rejestr);
    if ('zlaKwota' in wspolne) return odmowaWiersza('zla_kwota', rejestr, i + 1, wspolne.zlaKwota);
    const gotowy = 'zlePole' in wspolne ? wspolne.zlePole : dokoncz(w, wspolne);
    if (typeof gotowy === 'string') return odmowaWiersza('zly_wiersz', rejestr, i + 1, gotowy);
    wynik.push(gotowy);
  }
  return wynik;
}

function wierszWspolny(w: Wezel, rejestr: RejestrJpkV7m): WierszJpkV7m | { zlaKwota: string } | { zlePole: string } {
  const pola = POLA[rejestr];
  // Literówka w nazwie pola albo pole z drugiego rejestru wypadłoby z sum po cichu.
  const obce = obcePole(w, POLA_WIERSZA[rejestr]);
  if (obce) return { zlePole: obce };
  for (const para of PARY_KWOT_JPK_V7M[rejestr]) {
    const brak = para.filter((pole) => !Object.hasOwn(w, pole));
    if (brak.length === 1) return { zlePole: `brak ${brak[0]}` };
  }
  const lp = liczba(w[pola.lp]);
  if (lp === null || lp < 1) return { zlePole: pola.lp };
  const numerDokumentu = tekst(w[pola.numer]);
  if (!numerDokumentu) return { zlePole: pola.numer };
  const kontrahent = tekst(w[pola.kontrahent]);
  if (!kontrahent) return { zlePole: pola.kontrahent };
  const maKraj = Object.hasOwn(w, 'KodKrajuNadaniaTIN');
  const krajKontrahenta = maKraj ? tekst(w.KodKrajuNadaniaTIN) : null;
  if (maKraj && !krajKontrahenta) return { zlePole: 'KodKrajuNadaniaTIN' };
  const dataWystawienia = dzien(w, pola.data);
  if (!dataWystawienia) return { zlePole: pola.data };
  const oznaczenie = oznaczenieKsef(w);
  if (!oznaczenie) return { zlePole: 'NrKSeF, OFF, BFK albo DI' };

  const role: Readonly<Record<string, RolaPola>> = POLA_KWOT_JPK_V7M[rejestr];
  const sumy: Record<RolaPola, number> = { netto: 0, vat: 0, vat_minus: 0, czesc: 0, marza: 0 };
  for (const [pole, rola] of Object.entries(role)) {
    const razem = suma([sumy[rola], kwotaPola(w, pole)]);
    if (razem === null) return { zlaKwota: pole };
    sumy[rola] = razem;
  }
  const vatGr = suma([sumy.vat, 0 - sumy.vat_minus]);
  if (vatGr === null) return { zlaKwota: 'suma VAT' };

  const numerKontrahenta = kontrahent.toUpperCase() === 'BRAK' ? null : kontrahent;
  return {
    lp,
    numerDokumentu,
    nipKontrahenta: krajKontrahenta === null || krajKontrahenta === 'PL' ? polskiNip(numerKontrahenta) : null,
    numerKontrahenta,
    krajKontrahenta,
    dataWystawienia,
    oznaczenie,
    nettoGr: sumy.netto,
    vatGr,
    marzaBruttoGr: sumy.marza,
  };
}

/** Dokładnie jedno z czterech oznaczeń (`choice` w schemacie), znacznik tylko z wartością 1; inaczej null. */
function oznaczenieKsef(w: Wezel): OznaczenieKsef | null {
  const obecne = (['NrKSeF', 'OFF', 'BFK', 'DI'] as const).filter((pole) => Object.hasOwn(w, pole));
  const pole = obecne[0];
  if (obecne.length !== 1 || pole === undefined) return null;
  if (pole !== 'NrKSeF') return liczba(w[pole]) === 1 ? { rodzaj: pole } : null;
  const numer = tekst(w.NrKSeF);
  return numer && NUMER_KSEF.test(numer) ? { rodzaj: 'numer', numer } : null;
}

/** Kwota w groszach jak `kwota`, ale także z pola z atrybutem albo z odstępami; pola nie ma, to 0. */
function kwotaPola(w: Wezel, pole: string): number | null {
  if (!Object.hasOwn(w, pole)) return 0;
  const t = tekst(w[pole]);
  return t === null ? null : kwota({ [pole]: t }, pole);
}

/** Pierwszy element (nie atrybut) spoza listy, także luźny tekst; undefined, gdy wszystkie są znane. */
function obcePole(w: Wezel, znane: ReadonlySet<string>): string | undefined {
  return Object.keys(w).find((pole) => !pole.startsWith('@_') && !znane.has(pole));
}

function odmowa(kod: KodOdmowyJpkV7m, komunikat: string): OdmowaJpkV7m {
  return { ok: false, kod, komunikat };
}

function odmowaWiersza(kod: 'zly_wiersz' | 'zla_kwota', rejestr: RejestrJpkV7m, wiersz: number, pole: string): OdmowaJpkV7m {
  const gdzie = `W ewidencji ${rejestr === 'sprzedaz' ? 'sprzedaży' : 'zakupów'}, w wierszu ${wiersz},`;
  const co =
    kod === 'zla_kwota'
      ? `nie da się odczytać kwoty (${pole}).`
      : `brakuje danych albo są niezgodne ze strukturą JPK_V7M (${pole}).`;
  return { ok: false, kod, komunikat: `${gdzie} ${co} Popraw plik w programie, w którym powstał.`, rejestr, wiersz };
}

function wezel(v: unknown): Wezel | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Wezel) : null;
}

/**
 * Tekst pola (także z atrybutem) po zwinięciu odstępów jak w `xsd:token`;
 * null, gdy pola nie ma, jest puste, powtórzone albo ma w środku elementy.
 */
function tekst(v: unknown): string | null {
  const w = wezel(v);
  if (w && Object.keys(w).some((klucz) => klucz !== '#text' && !klucz.startsWith('@_'))) return null;
  const surowy = w ? w['#text'] : v;
  if (typeof surowy !== 'string') return null;
  return surowy.replace(/[ \t\r\n]+/g, ' ').trim() || null;
}

/** Liczba naturalna, także z plusem albo zerem na początku („+9”, „09”), jak w typach liczb XSD. */
function liczba(v: unknown): number | null {
  const t = tekst(v);
  if (!t || !/^\+?\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** Dzień RRRR-MM-DD; null, gdy pola nie ma; undefined, gdy jest, ale to nie data. */
function dzien(w: Wezel, pole: string): string | null | undefined {
  if (!Object.hasOwn(w, pole)) return null;
  const t = tekst(w[pole]);
  return isIsoDay(t) ? t : undefined;
}

/** Wartość ze słownika; null, gdy pola nie ma; undefined, gdy jest, ale spoza słownika. */
function zeSlownika<T extends string>(w: Wezel, pole: string, slownik: readonly T[]): T | null | undefined {
  if (!Object.hasOwn(w, pole)) return null;
  const t = tekst(w[pole]);
  return slownik.find((x) => x === t);
}

/** Czy plik ma deklarację `<!…>` poza komentarzami, CDATA i instrukcjami `<?…?>`. Jedno przejście, bez cofania. */
function maDtd(xml: string): boolean {
  const poczatek = /<[!?]/g;
  for (let m = poczatek.exec(xml); m; m = poczatek.exec(xml)) {
    const i = m.index;
    const koniec = m[0] === '<?' ? '?>' : xml.startsWith('<!--', i) ? '-->' : xml.startsWith('<![CDATA[', i) ? ']]>' : null;
    if (!koniec) return true;
    const po = xml.indexOf(koniec, i + 2);
    // Niezamknięty komentarz, CDATA albo instrukcję odrzuci parser jako zły XML.
    if (po === -1) return false;
    poczatek.lastIndex = po + koniec.length;
  }
  return false;
}

/** Przestrzeń nazw elementu głównego (parser usuwa prefiksy razem z deklaracjami); null, gdy jej nie ma. */
function przestrzenKorzenia(xml: string): string | null {
  let i = xml.indexOf('<');
  while (xml.startsWith('<?', i) || xml.startsWith('<!--', i)) {
    const koniec = xml.startsWith('<?', i) ? '?>' : '-->';
    const po = xml.indexOf(koniec, i);
    if (po === -1) return null;
    i = xml.indexOf('<', po);
  }
  if (i === -1) return null;
  const znacznik = /<(?:([^\s:/>]+):)?JPK(?=\s)/y;
  znacznik.lastIndex = i;
  const korzen = znacznik.exec(xml);
  if (!korzen) return null;
  const nazwa = korzen[1] ? `xmlns:${korzen[1]}` : 'xmlns';
  // Atrybut po atrybucie: „>” w cudzysłowie nie kończy znacznika.
  const atrybut = /\s+([^\s=>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  atrybut.lastIndex = znacznik.lastIndex;
  for (let m = atrybut.exec(xml); m; m = atrybut.exec(xml)) {
    if (m[1] === nazwa) return dekodujOdwolaniaXml(m[2] ?? m[3] ?? '');
  }
  return null;
}

/** 10 cyfr NIP-u bez spacji, kresek i „PL”; null, gdy to inny numer. */
function polskiNip(numer: string | null): string | null {
  const nip = (numer ?? '').replace(/^PL/i, '').replace(/[ -]/g, '');
  return /^\d{10}$/.test(nip) ? nip : null;
}
