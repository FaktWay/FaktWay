/**
 * Część „Składki ZUS” zapisywana przez księgową firmy (Z-100, migracja 00255).
 *
 * Reguły pól są te same co u właściciela, bo sprawdza je `profilSchema`.
 * Reszta profilu dostaje tu wartości neutralne tylko po to, żeby schemat
 * przeszedł: do bazy nie idą, a formę, stawkę, najem i rachunek przepisuje
 * funkcja `skladki_zus_zapisz` z wersji obowiązującej w podanym dniu.
 *
 * Formę podaje się tu z wersji obowiązującej w podanym dniu, bo zależy od niej pytanie
 * o najniższą pensję na etacie (Z-111). Sam etap ZUS nie zależy od form, które
 * zna program (ryczałt, skala, liniowy). Jedyny warunek o formie, art. 18c ust. 11
 * pkt 1 ustawy o systemie ubezpieczeń społecznych (Dz.U. 2025 poz. 350), wyłącza
 * z Małego ZUS plus kartę podatkową ze zwolnieniem z VAT. Ryczałt ma do niego
 * prawo: jego dochód określa art. 18c ust. 12 pkt 2.
 */

import { formatIsoDatePl } from '@/lib/format/iso-date';
import { profilSchema, STAWKI_RYCZALTU, type Forma, type ProfilWejscie } from '@/lib/ksiegowosc/profil';
import type { PoleZus } from '@/lib/ksiegowosc/skladki-pytania';

export type SkladkiZusWejscie = Pick<
  ProfilWejscie,
  'validFrom' | 'zusEtap' | 'zusOd' | 'chorobowe' | 'miesiacWieku' | PoleZus
>;

/** `forma` z wersji obowiązującej w `w.validFrom`. */
export const sprawdzSkladkiZus = (w: SkladkiZusWejscie, forma: Forma) =>
  profilSchema.safeParse({
    validFrom: w.validFrom,
    zusEtap: w.zusEtap,
    zusOd: w.zusOd,
    chorobowe: w.chorobowe,
    inneOsoby: w.inneOsoby,
    wylaczenieUlg: w.wylaczenieUlg,
    wyzszaPodstawa: w.wyzszaPodstawa,
    najnizszaPensja: w.najnizszaPensja,
    inneTytuly: w.inneTytuly,
    miesiacWieku: w.miesiacWieku,
    forma,
    stawkaDomyslna: forma === 'ryczalt' ? STAWKI_RYCZALTU[0]!.pb : null,
    najem: false,
    nrsZus: null,
  });

export const SKLADKI_BEZ_USTAWIEN =
  'Ta firma nie ma jeszcze ustawień podatkowych. Zaczyna je właściciel albo administrator firmy, bo wpisuje formę ' +
  'opodatkowania. Potem księgowa może uzupełnić składki ZUS.';

export const skladkiPrzedPierwszaWersja = (pierwsza: string): string =>
  `Ustawienia podatkowe tej firmy zaczynają się ${formatIsoDatePl(pierwsza)}, więc składki ZUS można zapisać od tego dnia. ` +
  'Wcześniejsze ustawienia dodaje właściciel albo administrator firmy.';
