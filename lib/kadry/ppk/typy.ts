import type { OdmowaListy, PowodOdmowyListy, PozycjaListy } from '@/lib/kadry/place/typy';

/**
 * Typy PPK (K12). Kwoty w groszach (I-1), stopy w punktach bazowych. Dane
 * osobowe tu nie wchodzą (I-11): deklaracja jest związana z pracownikiem tylko
 * identyfikatorem w warstwie zapisu.
 */
export type StatusPpk = 'zapisany' | 'zrezygnowal' | 'nie_objety';

export interface DeklaracjaPpk {
  /** `null` = klient nie podjął decyzji o PPK dla pracownika: brak kwoty. */
  status: StatusPpk | null;
  /** Dzień, od którego naliczamy wpłaty (RRRR-MM-DD), wpisany przez klienta. */
  wplatyOd: string | null;
  /** Dzień złożenia rezygnacji (RRRR-MM-DD); wymagany przy statusie rezygnacji. */
  dataRezygnacji: string | null;
  /** Wpłata dodatkowa pracownika w punktach bazowych (0 = brak). */
  dodatkowaPracownikaPb: number;
  /** Wpłata dodatkowa pracodawcy w punktach bazowych (0 = brak). */
  dodatkowaPracodawcyPb: number;
  /** Obniżona wpłata podstawowa pracownika z deklaracji; `null` = bez obniżenia. */
  obnizonaPracownikaPb: number | null;
}

export interface WejscieLiczeniaPpk {
  /** Podstawa wpłat: podstawa składek emerytalnej i rentowej po limicie rocznym. */
  podstawaGr: number;
  /** Wynagrodzenie brutto za okres, do sprawdzenia progu obniżenia. */
  bruttoGr: number;
  dataWyplaty: string;
  deklaracja: DeklaracjaPpk;
  /** Płaca minimalna z rejestru listy płac; potrzebna tylko przy obniżonej wpłacie. */
  minimalneGr?: number | null;
}

export interface PozycjaPpk {
  aktywne: boolean;
  podstawaGr: number;
  pracodawcaPodstawowaGr: number;
  pracodawcaDodatkowaGr: number;
  pracownikPodstawowaGr: number;
  pracownikDodatkowaGr: number;
  razemPracodawcyGr: number;
  razemPracownikaGr: number;
  /** Suma obu stron do przelewu do instytucji finansowej. */
  doPrzelewuGr: number;
  /** Wpłata pracodawcy jest przychodem pracownika (podstawa zaliczki PIT). */
  przychodZWplatyPracodawcyGr: number;
}

export type PowodOdmowyPpk =
  | 'brak_roku'
  | 'brak_liczby'
  | 'niesprawdzone'
  | 'brak_deklaracji'
  | 'brak_daty_przystapienia'
  | 'brak_daty_rezygnacji'
  | 'nieprawidlowe_dane_ppk'
  | 'stawka_poza_zakresem'
  | 'obnizona_ponad_prog'
  | 'ppk_z_potraceniami'
  | 'ppk_z_ulga_dla_mlodych'
  | 'ppk_ponad_wyplate'
  | 'kadry_wylaczone';

export interface OdmowaPpk {
  powod: PowodOdmowyPpk | PowodOdmowyListy;
  /** Dla klienta: nazwa dokumentu i co zrobić. Bez cyfr i bez porad (D8, I-15). */
  komunikat: string;
  /** Dla operatora: gdzie to uzupełnić. */
  operator: string;
}

export type WynikPpk = { ok: true; ppk: PozycjaPpk } | { ok: false; odmowa: OdmowaPpk };

export interface ListaZPpk {
  /** Lista płac z uwzględnieniem wpłaty pracodawcy w podstawie zaliczki. */
  pozycja: PozycjaListy;
  ppk: PozycjaPpk;
  /** Do wypłaty po odjęciu wpłat pracownika na PPK. */
  doWyplatyPoPpkGr: number;
  /** Koszt pracodawcy z wpłatami PPK. */
  kosztPracodawcyZPpkGr: number;
}

export type WynikListyZPpk = ({ ok: true } & ListaZPpk) | { ok: false; odmowa: OdmowaPpk | OdmowaListy };
