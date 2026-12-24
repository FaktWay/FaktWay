/**
 * Część „Składki ZUS” zapisywana przez księgową firmy (Z-100, migracja 00255).
 *
 * Reguły pól są te same co u właściciela, bo sprawdza je `profilSchema`.
 * Reszta profilu dostaje tu wartości neutralne tylko po to, żeby schemat
 * przeszedł: do bazy nie idą, a formę, stawkę, najem i rachunek przepisuje
 * funkcja `skladki_zus_zapisz` z wersji obowiązującej w podanym dniu.
 */

import { formatIsoDatePl } from '@/lib/format/iso-date';
import { doWiersza, profilSchema, type Profil, type ProfilWejscie } from '@/lib/ksiegowosc/profil';

export type SkladkiZusWejscie = Pick<
  ProfilWejscie,
  'validFrom' | 'zusEtap' | 'zusOd' | 'chorobowe' | 'inneOsoby' | 'wylaczenieUlg'
>;

export const sprawdzSkladkiZus = (w: SkladkiZusWejscie) =>
  profilSchema.safeParse({
    validFrom: w.validFrom,
    zusEtap: w.zusEtap,
    zusOd: w.zusOd,
    chorobowe: w.chorobowe,
    inneOsoby: w.inneOsoby,
    wylaczenieUlg: w.wylaczenieUlg,
    forma: 'skala',
    stawkaDomyslna: null,
    najem: false,
    nrsZus: null,
  });

/** Argumenty `skladki_zus_zapisz`: tylko składki, w tej samej postaci co w wierszu właściciela. */
export function doSkladekZus(p: Profil) {
  const w = doWiersza('', p);
  return {
    p_od: w.valid_from,
    p_etap: w.zus_etap,
    p_etap_od: w.zus_od,
    p_chorobowe: w.chorobowe,
    p_inne_osoby: w.zus_inne_osoby,
    p_wylaczenie_ulg: w.zus_wylaczenie_ulg,
  };
}

export const SKLADKI_BEZ_USTAWIEN =
  'Ta firma nie ma jeszcze ustawień podatkowych. Zaczyna je właściciel albo administrator firmy, bo wpisuje formę ' +
  'opodatkowania. Potem księgowa może uzupełnić składki ZUS.';

export const skladkiPrzedPierwszaWersja = (pierwsza: string): string =>
  `Ustawienia podatkowe tej firmy zaczynają się ${formatIsoDatePl(pierwsza)}, więc składki ZUS można zapisać od tego dnia. ` +
  'Wcześniejsze ustawienia dodaje właściciel albo administrator firmy.';
