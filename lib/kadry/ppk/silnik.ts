/**
 * Silnik PPK (plan kadr, K12). Czyste funkcje: kwoty w groszach (I-1),
 * parametry wyłącznie z rejestru (I-4), każdy brak danych to odmowa z wyjściem
 * (I-9). Przepisy: z pamięci, do potwierdzenia przez księgową kadrową.
 *
 * Zasady przyjęte w silniku:
 *  1. podstawa wpłat = podstawa składek emerytalnej i rentowej po limicie rocznym;
 *  2. wpłata podstawowa i dodatkowa pracodawcy oraz pracownika to stopa razy
 *     podstawa, do grosza, połowa w górę, osobno dla każdej wpłaty;
 *  3. wpłaty naliczamy od dnia przystąpienia; rezygnacja złożona przed dniem
 *     wypłaty je wyłącza, złożona w dniu wypłaty albo po nim nie;
 *  4. wpłata pracodawcy jest przychodem pracownika: zwiększa podstawę zaliczki
 *     PIT, ale nie składek ZUS (lista płac liczy ją drugi raz z tym przychodem);
 *  5. obniżoną wpłatę pracownika przyjmujemy tylko z deklaracji i tylko gdy
 *     brutto z listy nie przekracza progu z rejestru.
 * Czego silnik NIE obejmuje (odmowa zamiast zgadywania): potrącenia na liście
 * z PPK, ulga dla młodych z wpłatą pracodawcy, wiek i inne warunki objęcia
 * programem (decyduje klient wpisem statusu).
 */
import { czyDzien, rokDnia } from '@/lib/kadry/rachunek/data-przychodu';
import { calkowita, procent } from '@/lib/kadry/place/arytmetyka';
import { PARAMETRY_PLAC, type ParametryPlac } from '@/lib/kadry/place/parametry';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import type { WejsciePlacy } from '@/lib/kadry/place/typy';
import { odmowaPpk } from './odmowy';
import { brakujacePpk, PARAMETRY_PPK, type KluczPpk, type ParametryPpk } from './parametry';
import type { PozycjaPpk, WejscieLiczeniaPpk, WynikListyZPpk, WynikPpk, DeklaracjaPpk } from './typy';

const PB = 10_000;

const NIEAKTYWNE: PozycjaPpk = {
  aktywne: false,
  podstawaGr: 0,
  pracodawcaPodstawowaGr: 0,
  pracodawcaDodatkowaGr: 0,
  pracownikPodstawowaGr: 0,
  pracownikDodatkowaGr: 0,
  razemPracodawcyGr: 0,
  razemPracownikaGr: 0,
  doPrzelewuGr: 0,
  przychodZWplatyPracodawcyGr: 0,
};

function wartosc(parametry: ParametryPpk, klucz: KluczPpk): number {
  const w = parametry.ppk.liczby[klucz].wartosc;
  if (w === null) throw new Error(`Brak parametru ppk.${klucz} mimo kontroli rejestru`);
  return w;
}

function stopaCalkowita(pb: number): boolean {
  return calkowita(pb);
}

function daneSaPoprawne(w: WejscieLiczeniaPpk): boolean {
  const d = w.deklaracja;
  if (!calkowita(w.podstawaGr) || !calkowita(w.bruttoGr) || !czyDzien(w.dataWyplaty)) return false;
  for (const dzien of [d.wplatyOd, d.dataRezygnacji]) {
    if (dzien !== null && !czyDzien(dzien)) return false;
  }
  return true;
}

/** Czy wpłaty obowiązują w dniu wypłaty; odmowa, gdy deklaracja jest niekompletna. */
function czyNaliczac(d: DeklaracjaPpk, dataWyplaty: string): boolean | 'brak_daty_przystapienia' | 'brak_daty_rezygnacji' {
  if (d.status === 'nie_objety') return false;
  if (d.wplatyOd === null) return 'brak_daty_przystapienia';
  if (d.status === 'zrezygnowal') {
    if (d.dataRezygnacji === null) return 'brak_daty_rezygnacji';
    if (d.dataRezygnacji < dataWyplaty) return false;
  }
  return dataWyplaty >= d.wplatyOd;
}

export function policzPpk(w: WejscieLiczeniaPpk, rejestr: Readonly<Record<number, ParametryPpk>> = PARAMETRY_PPK): WynikPpk {
  if (!daneSaPoprawne(w)) return odmowaPpk('nieprawidlowe_dane_ppk');
  const rok = rokDnia(w.dataWyplaty);
  const brak = brakujacePpk(rejestr, rok);
  if (brak) return odmowaPpk(brak.powod);
  const parametry = rejestr[rok];
  const p = (klucz: KluczPpk) => wartosc(parametry, klucz);
  const d = w.deklaracja;

  if (d.status === null) return odmowaPpk('brak_deklaracji');
  const naliczac = czyNaliczac(d, w.dataWyplaty);
  if (typeof naliczac === 'string') return odmowaPpk(naliczac);
  if (!naliczac) return { ok: true, ppk: NIEAKTYWNE };

  const dodPrac = d.dodatkowaPracodawcyPb;
  const dodPrw = d.dodatkowaPracownikaPb;
  if (!stopaCalkowita(dodPrac) || dodPrac > p('wplataDodatkowaPracodawcyMax')) return odmowaPpk('stawka_poza_zakresem');
  if (!stopaCalkowita(dodPrw) || dodPrw > p('wplataDodatkowaPracownikaMax')) return odmowaPpk('stawka_poza_zakresem');

  let stopaPracownika = p('wplataPodstawowaPracownika');
  if (d.obnizonaPracownikaPb !== null) {
    const obnizona = d.obnizonaPracownikaPb;
    if (!stopaCalkowita(obnizona) || obnizona < p('wplataObnizonaPracownikaMin') || obnizona > stopaPracownika) {
      return odmowaPpk('stawka_poza_zakresem');
    }
    if (w.minimalneGr === undefined || w.minimalneGr === null || !calkowita(w.minimalneGr)) return odmowaPpk('nieprawidlowe_dane_ppk');
    // Próg na iloczynach, bez zaokrągleń: brutto > próg razy płaca minimalna.
    if (w.bruttoGr * PB > w.minimalneGr * p('progObnizeniaWPlacieMinimalnej')) return odmowaPpk('obnizona_ponad_prog');
    stopaPracownika = obnizona;
  }

  const pracodawcaPodstawowaGr = procent(w.podstawaGr, p('wplataPodstawowaPracodawcy'));
  const pracodawcaDodatkowaGr = procent(w.podstawaGr, dodPrac);
  const pracownikPodstawowaGr = procent(w.podstawaGr, stopaPracownika);
  const pracownikDodatkowaGr = procent(w.podstawaGr, dodPrw);
  const razemPracodawcyGr = pracodawcaPodstawowaGr + pracodawcaDodatkowaGr;
  const razemPracownikaGr = pracownikPodstawowaGr + pracownikDodatkowaGr;

  return {
    ok: true,
    ppk: {
      aktywne: true,
      podstawaGr: w.podstawaGr,
      pracodawcaPodstawowaGr,
      pracodawcaDodatkowaGr,
      pracownikPodstawowaGr,
      pracownikDodatkowaGr,
      razemPracodawcyGr,
      razemPracownikaGr,
      doPrzelewuGr: razemPracodawcyGr + razemPracownikaGr,
      przychodZWplatyPracodawcyGr: razemPracodawcyGr,
    },
  };
}

/**
 * Lista płac razem z PPK: najpierw lista bazowa (z niej podstawa wpłat), potem
 * wpłaty, potem lista drugi raz z przychodem z wpłaty pracodawcy w podstawie
 * zaliczki. Dowolna odmowa listy przechodzi bez zmian.
 */
export function policzListeZPpk(
  wejscie: WejsciePlacy,
  deklaracja: DeklaracjaPpk,
  rejestrPlac: Readonly<Record<number, ParametryPlac>> = PARAMETRY_PLAC,
  rejestrPpk: Readonly<Record<number, ParametryPpk>> = PARAMETRY_PPK,
): WynikListyZPpk {
  const bazowa = policzPozycje({ ...wejscie, przychodZPpkPracodawcyGr: 0 }, rejestrPlac);
  if (!bazowa.ok) return bazowa;
  const rok = bazowa.pozycja.rok;
  const minimalne = rejestrPlac[rok]?.placa.liczby.minimalneWynagrodzenie.wartosc ?? null;

  const wynikPpk = policzPpk(
    {
      podstawaGr: bazowa.pozycja.podstawaSpolecznaGr,
      bruttoGr: bazowa.pozycja.bruttoGr,
      dataWyplaty: wejscie.dataWyplaty,
      deklaracja,
      minimalneGr: minimalne,
    },
    rejestrPpk,
  );
  if (!wynikPpk.ok) return wynikPpk;
  const ppk = wynikPpk.ppk;

  let pozycja = bazowa.pozycja;
  if (ppk.aktywne) {
    if (wejscie.potracenia.length > 0) return odmowaPpk('ppk_z_potraceniami');
    if (wejscie.ulgaDlaMlodych === true && ppk.przychodZWplatyPracodawcyGr > 0) return odmowaPpk('ppk_z_ulga_dla_mlodych');
    if (ppk.przychodZWplatyPracodawcyGr > 0) {
      const zPpk = policzPozycje({ ...wejscie, przychodZPpkPracodawcyGr: ppk.przychodZWplatyPracodawcyGr }, rejestrPlac);
      if (!zPpk.ok) return zPpk;
      pozycja = zPpk.pozycja;
    }
    if (pozycja.doWyplatyGr < ppk.razemPracownikaGr) return odmowaPpk('ppk_ponad_wyplate');
  }

  return {
    ok: true,
    pozycja,
    ppk,
    doWyplatyPoPpkGr: pozycja.doWyplatyGr - ppk.razemPracownikaGr,
    kosztPracodawcyZPpkGr: pozycja.kosztPracodawcyGr + ppk.razemPracodawcyGr,
  };
}
