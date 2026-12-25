/** Mały plik FA(3) do testów treści z oryginału KSeF (Z-090). Dane zmyślone. */

export interface PlikFa3 {
  rodzaj?: string;
  numer?: string;
  wystawiona?: string;
  /** Elementy między P_2 a kwotami, np. `<P_6>2027-01-29</P_6>` albo `<OkresFa>…</OkresFa>`. */
  dostawa?: string;
  metodaKasowa?: 1 | 2;
  marza?: string;
  /** Pozycje: stawka i dzień z P_6A. */
  pozycje?: { stawka: string; dzien?: string }[];
  /** Elementy `DaneFaKorygowanej`. */
  korygowane?: string;
  waluta?: string;
  /** Netto i VAT nagłówka, domyślnie 1000.00 i 230.00. */
  kwoty?: [netto: string, vat: string];
  /** Gotowe wiersze `FaWiersz` zamiast `pozycje` (`wierszKorekty`). */
  wiersze?: string;
}

/** Wiersz korekty: sama różnica albo stan przed (`przed`) i po korekcie. */
export const wierszKorekty = (nazwa: string, kwota: string, o: { przed?: boolean; stawka?: string; pole?: 'P_11' | 'P_11A'; vat?: string } = {}): string =>
  `<FaWiersz><NrWierszaFa>1</NrWierszaFa><P_7>${nazwa}</P_7><${o.pole ?? 'P_11'}>${kwota}</${o.pole ?? 'P_11'}>${o.vat ? `<P_11Vat>${o.vat}</P_11Vat>` : ''}<P_12>${o.stawka ?? '23'}</P_12>${o.przed ? '<StanPrzed>1</StanPrzed>' : ''}</FaWiersz>`;

export const korygowana = (dzien: string, numer: string, ksef: string | null): string =>
  `<DaneFaKorygowanej><DataWystFaKorygowanej>${dzien}</DataWystFaKorygowanej><NrFaKorygowanej>${numer}</NrFaKorygowanej>` +
  `${ksef === null ? '<NrKSeFN>1</NrKSeFN>' : `<NrKSeF>1</NrKSeF><NrKSeFFaKorygowanej>${ksef}</NrKSeFFaKorygowanej>`}</DaneFaKorygowanej>`;

const strona = (nip: string, nazwa: string) =>
  `<DaneIdentyfikacyjne><NIP>${nip}</NIP><Nazwa>${nazwa}</Nazwa></DaneIdentyfikacyjne><Adres><KodKraju>PL</KodKraju><AdresL1>ul. Testowa 1</AdresL1></Adres>`;

export function plikFa3(o: PlikFa3 = {}): string {
  const pozycje = o.pozycje ?? [{ stawka: '23' }];
  const [netto, vat] = o.kwoty ?? ['1000.00', '230.00'];
  return `<?xml version="1.0" encoding="UTF-8"?>
<Faktura xmlns="http://crd.gov.pl/wzor/2025/06/25/13775/">
  <Naglowek><KodFormularza kodSystemowy="FA (3)" wersjaSchemy="1-0E">FA</KodFormularza><WariantFormularza>3</WariantFormularza></Naglowek>
  <Podmiot1>${strona('5252241585', 'Dostawca testowy')}</Podmiot1>
  <Podmiot2>${strona('1234567890', 'Firma testowa')}<JST>2</JST><GV>2</GV></Podmiot2>
  <Fa>
    <KodWaluty>${o.waluta ?? 'PLN'}</KodWaluty><P_1>${o.wystawiona ?? '2027-01-30'}</P_1><P_2>${o.numer ?? 'Z/1'}</P_2>${o.dostawa ?? ''}
    <P_13_1>${netto}</P_13_1><P_14_1>${vat}</P_14_1><P_15>${(Number(netto) + Number(vat)).toFixed(2)}</P_15>
    <Adnotacje><P_16>${o.metodaKasowa ?? 2}</P_16><P_17>2</P_17><P_18>2</P_18><P_18A>2</P_18A><Zwolnienie><P_19N>1</P_19N></Zwolnienie>
      <NoweSrodkiTransportu><P_22N>1</P_22N></NoweSrodkiTransportu><P_23>2</P_23><PMarzy>${o.marza ?? '<P_PMarzyN>1</P_PMarzyN>'}</PMarzy></Adnotacje>
    <RodzajFaktury>${o.rodzaj ?? 'VAT'}</RodzajFaktury>${o.korygowane ?? ''}
    ${o.wiersze ?? pozycje.map((p, i) => `<FaWiersz><NrWierszaFa>${i + 1}</NrWierszaFa>${p.dzien ? `<P_6A>${p.dzien}</P_6A>` : ''}<P_7>Towar ${i + 1}</P_7><P_8A>szt.</P_8A><P_8B>1</P_8B><P_9A>1000.00</P_9A><P_11>1000.00</P_11><P_12>${p.stawka}</P_12></FaWiersz>`).join('')}
  </Fa>
</Faktura>`;
}
