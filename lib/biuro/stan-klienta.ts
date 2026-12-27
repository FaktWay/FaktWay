/**
 * Stan miesiąca klienta biura (Z-117): jedna reguła dla „Dziś”, tablicy i strony klienta. Liczy go z tych
 * samych danych i tymi samymi funkcjami co strona klienta (`przeszkody`, `powodPonowienia`), więc „gotowy”
 * znaczy, że miesiąc da się zatwierdzić. Funkcja czysta, tylko na serwerze; przeglądarka dostaje `StanFirmy`.
 */

import { BRAK_ODCZYTU_POCZATKU, BRAK_ODCZYTU_ZALICZEK } from '@/lib/biuro/kwoty-miesiaca';
import type { DaneStanu, Odczyt } from '@/lib/biuro/miesiac-klienta-dane';
import { powodKontroliJpk } from '@/lib/biuro/powod-kontroli-jpk';
import { etapDokumentow, NIEZNANY, type StanFirmy, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import { brakZasadyBiura } from '@/lib/biuro/widok-kwot';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { doObejrzeniaCzeka, powodPonowienia, przeszkody, pytaniaCzekaja, skladkiMiesiaca, wyslanyIAktualny } from '@/lib/biuro/zatwierdzenie';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { miesiacZakonczony, PO_KONCU_MIESIACA } from '@/lib/ksiegowosc/ten-miesiac-dane';

/**
 * Nieudany odczyt to nie powód do decyzji biura. Spółce sprzedaż i składki niczego nie zmieniają: `wyjatki` pomija jej faktury,
 * a kwot nie ma, więc awaria tych części nie zabiera jej stanu.
 * Moduł zasłania kwoty także wtedy, gdy nie potwierdzi pracownika biura (`widziKwotyBiura`, też przy awarii):
 * w panelu biura zasada „kwoty widzi biuro” znaczy więc tylko tyle, że sprawdzenie się nie udało.
 */
function awariaOdczytu(dane: DaneStanu): boolean {
  const czesci: Odczyt<unknown>[] = [dane.koszty, dane.pytania, dane.nieWiem, dane.bezKosztu, dane.zapis];
  if (dane.rodzaj === 'dzialalnosc') czesci.push(dane.firma, dane.sprzedaz, dane.wyliczenie, dane.kwotyBiura, dane.zatwierdzone, dane.kompletCofniety);
  if (czesci.some((c) => !c.ok && c.awaria)) return true;
  // Moduł oddaje swoją awarię jako „brak” w udanym odczycie. Przy kwocie wpisanej przez biuro nic nie zmienia.
  const wynik = dane.wyliczenie.ok ? dane.wyliczenie.dane : null;
  if (wynik === null) return false;
  const awariaModulu = wynik.ok ? wynik.bladOdczytuPoprzedniego : wynik.bladOdczytu || wynik.braki.some(brakZasadyBiura);
  return skladkiMiesiaca(dane).some((s) => s.stan === 'brak' && (awariaModulu || brakZasadyBiura(s.powod) || [BRAK_ODCZYTU_POCZATKU, BRAK_ODCZYTU_ZALICZEK].includes(s.powod)));
}

/** Najpierw pytania: klient ma odpowiedzieć, zanim biuro zrobi cokolwiek innego. Dalej wygrywa pierwszy spełniony. */
function rozstrzygnij(d: { spolka: boolean; pytan: number; ponowienie: boolean; inne: number; komplet: boolean; trwa: boolean; zatwierdzony: boolean; wyslany: boolean }): StanKlienta {
  if (d.pytan > 0) return 'czeka';
  if (d.ponowienie) return 'do_ponownego';
  if (d.inne > 0) return 'do_decyzji';
  if (d.spolka && !d.komplet) return 'brak_dokumentow';
  if (d.zatwierdzony) return d.wyslany ? 'zatwierdzony' : 'do_wyslania';
  return d.trwa ? 'trwa' : 'gotowy';
}

export function stanFirmy(dane: DaneStanu, teraz: Date): StanFirmy {
  const pytania = dane.pytania.ok ? dane.pytania.dane : [];
  const najstarszePytanie = pytania.map((p) => p.utworzono).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  if (awariaOdczytu(dane)) {
    if (pytania.length === 0) return NIEZNANY;
    // Otwarte pytanie wiadomo na pewno, więc awaria innej części go nie zasłania. Reszta, także etapy, jest nieznana.
    return { ...NIEZNANY, stan: 'czeka', powod: pytaniaCzekaja(pytania.length), pytania: pytania.length, najstarszePytanie };
  }

  const spolka = dane.rodzaj === 'spolka';
  const doObejrzenia = wyjatki(dane).otwarte.length;
  const przeszkodyStrony = spolka ? (doObejrzenia > 0 ? [doObejrzeniaCzeka(doObejrzenia)] : []) : przeszkody(dane, teraz);
  const trwa = !miesiacZakonczony(dane.miesiac, todayInWarsaw(teraz));
  const inne = przeszkodyStrony.filter((p) => p !== PO_KONCU_MIESIACA && p !== pytaniaCzekaja(pytania.length));
  const ponowienie = spolka ? null : powodPonowienia(dane);
  // Po przeszkodach: miesiąca nie wstrzymuje, więc nie zasłania powodu, od którego zależy zatwierdzenie (Z-167).
  const kontrolaJpk = powodKontroliJpk(dane);
  const doDecyzji = [...inne, ...(kontrolaJpk === null ? [] : [kontrolaJpk])];

  const kwoty = !spolka && dane.zatwierdzone.ok ? (dane.zatwierdzone.dane?.kwoty ?? null) : null;
  const zatwierdzony = kwoty !== null;
  const wyslany = zatwierdzony && kwoty.length > 0 && kwoty.every((k) => k.wyslano_o !== null);
  const komplet = dane.zapis.ok ? Boolean(dane.zapis.dane?.dokumenty_komplet_o) : null;
  const ksef = dane.firma.ok && dane.firma.dane.ksefPodlaczony;
  const stan = rozstrzygnij({ spolka, pytan: pytania.length, ponowienie: ponowienie !== null, inne: doDecyzji.length, komplet: komplet === true, trwa, zatwierdzony, wyslany });

  const powody = [...(pytania.length > 0 ? [pytaniaCzekaja(pytania.length)] : []), ...(ponowienie === null ? [] : [ponowienie]), ...doDecyzji];
  // Nieodczytana kontrola JPK mogłaby dołożyć tylko ostatni powód: przy innym stan jest pewny, a bez niego „niczego nie brakuje” udawałoby zgodność.
  if (powody.length === 0 && !dane.kontrolaJpk.ok) return NIEZNANY;
  const etap = (zrobiony: boolean) => (zrobiony ? ('zrobione' as const) : ('otwarte' as const));
  return {
    stan,
    powod: powody[0] ?? null,
    pozostale: Math.max(0, powody.length - 1),
    doKontroliJpk: kontrolaJpk !== null && powody[0] === kontrolaJpk,
    pytania: pytania.length,
    najstarszePytanie,
    zatwierdzony,
    komplet,
    bezDokumentow: !spolka && ksef && komplet === false && dane.koszty.ok && dane.sprzedaz.ok && dane.koszty.dane.miesiac.length + dane.sprzedaz.dane.miesiac.liczba === 0,
    etapy: {
      // Klient ma już aktualne kwoty, więc na dokumenty nikt nie czeka, także gdy KSeF odłączono później (Z-177).
      dokumenty: wyslanyIAktualny(dane) ? 'zrobione' : etapDokumentow(dane.rodzaj, ksef, komplet === true),
      pytania: etap(pytania.length === 0),
      przeglad: etap(doObejrzenia === 0),
      // Kwoty do ponownego zatwierdzenia to praca od nowa, także gdy klient ma już poprzednie.
      ...(spolka ? {} : { zatwierdzenie: etap(zatwierdzony && ponowienie === null), kwoty: etap(wyslany && ponowienie === null) }),
    },
  };
}
