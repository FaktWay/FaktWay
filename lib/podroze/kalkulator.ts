import { procent } from '@/lib/ksiegowosc/pit';
import { STAWKI_PODROZY_2026, ZRODLO_STAWEK_PODROZY, type RejestrStawekPodrozy } from './stawki';

/**
 * Kalkulator podróży służbowej w kraju (krok 3.8 cz. 3, R1). Czysta funkcja:
 * kwoty w groszach, liczby całkowite, udział w diecie zaokrąglany do grosza przez `procent`. Wynik to rozliczenie według stawek rejestru
 * (`stawki.ts`), nie porada podatkowa.
 *
 * Decyzja agenta zamiast księgowej (do potwierdzenia przed włączeniem):
 * - podróż POWYŻEJ granicy godzin liczona niżej (dokładnie 8 h albo 12 h daje
 *   niższą kwotę, z ostrzeżeniem);
 * - podróż zagraniczna: odmowa (brak stawek w rejestrze);
 * - właściciel firmy: kwoty policzone, ale BEZ podpowiedzi kolumny KPiR
 *   (przepis o kosztach podróży przedsiębiorcy czeka na księgową).
 */

export interface PosilkiPodrozy {
  sniadania: number;
  obiady: number;
  kolacje: number;
}

export interface NoclegPodrozy {
  /** Nocleg zapewniony bezpłatnie: nic się nie należy. */
  bezplatny?: boolean;
  /** Rachunek w groszach; brak rachunku = ryczałt. */
  rachunekGr?: number;
}

export interface WejscieKalkulatoraPodrozy {
  /** Czas podróży w minutach od wyjazdu do powrotu. */
  czasMinut: number;
  zagranica: boolean;
  /** Kto podróżuje: pracownik (kolumna 13 KPiR) albo właściciel (decyzja księgowej). */
  podrozny: 'pracownik' | 'wlasciciel';
  posilki?: Partial<PosilkiPodrozy>;
  noclegi?: readonly NoclegPodrozy[];
  /** Liczba dób z ryczałtem na dojazdy komunikacją miejską. */
  dobyDojazdowRyczalt?: number;
  /** Udokumentowane przejazdy (bilety, paliwo) w groszach. */
  przejazdyGr?: number;
}

export type PozycjaPodrozy = { rodzaj: string; opis: string; kwotaGr: number };

export type KodOdmowyPodrozy =
  | 'podroze_wylaczone'
  | 'zagranica_brak_stawek'
  | 'zly_czas'
  | 'zle_dane'
  | 'brak_stawek';

export type WynikPodrozy =
  | {
      status: 'ok';
      pozycje: PozycjaPodrozy[];
      razemGr: number;
      doby: number;
      /** `null` dla właściciela: księgowa rozstrzyga, co wpisać do KPiR. */
      kpir: { kolumna: 13; kwotaGr: number } | null;
      ostrzezenia: string[];
      zrodlo: string;
      doPotwierdzeniaPrzezKsiegowa: boolean;
    }
  | { status: 'odmowa'; kod: KodOdmowyPodrozy; komunikat: string; operator: string };

export function odmowaPodrozy(kod: KodOdmowyPodrozy, komunikat: string, operator: string): WynikPodrozy {
  return { status: 'odmowa', kod, komunikat, operator };
}

/** Udział w diecie w groszach, połówka grosza w górę (jedna funkcja iloczynu z modułu księgowości). */
const udzial = procent;
const calk = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function policzPodroz(
  w: WejscieKalkulatoraPodrozy,
  rejestr: RejestrStawekPodrozy = STAWKI_PODROZY_2026,
): WynikPodrozy {
  if (w.zagranica) {
    return odmowaPodrozy(
      'zagranica_brak_stawek',
      'Podróż zagraniczną rozlicz według tabeli stawek z załącznika do rozporządzenia o należnościach z tytułu podróży służbowej. Kalkulator liczy na razie tylko podróże w kraju i nie podaje kwoty dla zagranicy.',
      'Rejestr stawek zagranicznych w lib/podroze/stawki.ts jest pusty; dopisuje go PR ze źródłem (załącznik do rozporządzenia) i podpisem księgowej.',
    );
  }
  if (!Number.isSafeInteger(w.czasMinut) || w.czasMinut <= 0) {
    return odmowaPodrozy(
      'zly_czas',
      'Podaj czas podróży większy od zera, od wyjazdu do powrotu. Bez niego nie policzymy diety.',
      'Wejście czasMinut musi być dodatnią liczbą całkowitą minut.',
    );
  }
  const L = rejestr.liczby;
  const dieta = L.dietaKrajowa.wartosc;
  const wartosci = [
    dieta, L.dietaProgPoczatek.wartosc, L.dietaProgPelna.wartosc, L.dietaUdzialDoOsmiu.wartosc,
    L.dietaUdzialPonadOsiem.wartosc, L.dietaUdzialPoDobie.wartosc, L.sniadanieUdzial.wartosc,
    L.obiadUdzial.wartosc, L.kolacjaUdzial.wartosc, L.noclegRyczaltUdzial.wartosc,
    L.noclegLimitUdzial.wartosc, L.dojazdyRyczaltUdzial.wartosc,
  ];
  if (wartosci.some((x) => x === null)) {
    return odmowaPodrozy(
      'brak_stawek',
      'Brakuje stawek diet na ten rok. Rozlicz podróż ręcznie według regulaminu firmy albo poproś księgową o stawki.',
      'Rejestr lib/podroze/stawki.ts ma wartość null; uzupełnia ją PR ze źródłem.',
    );
  }
  const num = (x: number | null): number => x as number;
  const posilki = { sniadania: 0, obiady: 0, kolacje: 0, ...w.posilki };
  const noclegi = w.noclegi ?? [];
  const dojazdy = w.dobyDojazdowRyczalt ?? 0;
  const przejazdy = w.przejazdyGr ?? 0;
  const doby = Math.ceil(w.czasMinut / 1440);
  if (
    !calk(posilki.sniadania) || !calk(posilki.obiady) || !calk(posilki.kolacje) ||
    !calk(dojazdy) || !calk(przejazdy) ||
    posilki.sniadania > doby || posilki.obiady > doby || posilki.kolacje > doby ||
    dojazdy > doby || noclegi.length > doby ||
    noclegi.some((n) => n.rachunekGr !== undefined && !calk(n.rachunekGr))
  ) {
    return odmowaPodrozy(
      'zle_dane',
      'Liczby posiłków, noclegów i dób dojazdów muszą być całkowite i nie większe od liczby dób podróży, a kwoty nieujemne. Popraw dane i policz jeszcze raz.',
      'Walidacja wejścia policzPodroz: liczby całkowite, limity względem liczby dób.',
    );
  }

  const ostrzezenia: string[] = [];
  const pozycje: PozycjaPodrozy[] = [];
  const dietaGr = num(dieta);
  const godz = (pb: number) => Math.floor((pb * 60 + 50) / 100);
  const prog8 = godz(num(L.dietaProgPoczatek.wartosc));
  const prog12 = godz(num(L.dietaProgPelna.wartosc));

  // Dieta: doba po dobie (§ 7).
  let dietaRazem = 0;
  const pelneDoby = Math.floor(w.czasMinut / 1440);
  const reszta = w.czasMinut % 1440;
  if (pelneDoby === 0) {
    if (w.czasMinut === prog8 || w.czasMinut === prog12) {
      ostrzezenia.push(
        'Czas podróży jest równy granicy 8 albo 12 godzin. Przyjęto niższą dietę; sprawdź w regulaminie, czy granica należy do niższego, czy wyższego progu.',
      );
    }
    if (w.czasMinut > prog12) dietaRazem = udzial(dietaGr, num(L.dietaUdzialPonadOsiem.wartosc));
    else if (w.czasMinut > prog8) dietaRazem = udzial(dietaGr, num(L.dietaUdzialDoOsmiu.wartosc));
  } else {
    dietaRazem = pelneDoby * udzial(dietaGr, num(L.dietaUdzialPoDobie.wartosc));
    if (reszta > 0) {
      if (reszta === prog8) {
        ostrzezenia.push('Ostatnia doba trwa dokładnie 8 godzin. Przyjęto niższą dietę; sprawdź regulamin firmy.');
      }
      dietaRazem += udzial(
        dietaGr,
        reszta > prog8 ? num(L.dietaUdzialPonadOsiem.wartosc) : num(L.dietaUdzialDoOsmiu.wartosc),
      );
    }
  }
  const potracenia =
    posilki.sniadania * udzial(dietaGr, num(L.sniadanieUdzial.wartosc)) +
    posilki.obiady * udzial(dietaGr, num(L.obiadUdzial.wartosc)) +
    posilki.kolacje * udzial(dietaGr, num(L.kolacjaUdzial.wartosc));
  if (potracenia > dietaRazem) {
    ostrzezenia.push('Wartość zapewnionych posiłków przekracza dietę; dieta wynosi zero, różnicy się nie potrąca.');
  }
  const dietaPoPosilkach = Math.max(0, dietaRazem - potracenia);
  if (dietaPoPosilkach > 0 || dietaRazem > 0) {
    pozycje.push({ rodzaj: 'dieta', opis: 'Dieta krajowa po potrąceniu zapewnionych posiłków', kwotaGr: dietaPoPosilkach });
  }

  // Noclegi (§ 9).
  const ryczaltNoclegu = udzial(dietaGr, num(L.noclegRyczaltUdzial.wartosc));
  const limitNoclegu = udzial(dietaGr, num(L.noclegLimitUdzial.wartosc));
  noclegi.forEach((n, i) => {
    if (n.bezplatny) return;
    if (n.rachunekGr === undefined) {
      pozycje.push({ rodzaj: 'nocleg_ryczalt', opis: `Nocleg ${i + 1}: ryczałt bez rachunku`, kwotaGr: ryczaltNoclegu });
      return;
    }
    const kwota = Math.min(n.rachunekGr, limitNoclegu);
    if (n.rachunekGr > limitNoclegu) {
      ostrzezenia.push(`Rachunek za nocleg ${i + 1} przekracza limit z rozporządzenia; zwrot tylko do limitu.`);
    }
    pozycje.push({ rodzaj: 'nocleg_rachunek', opis: `Nocleg ${i + 1}: według rachunku do limitu`, kwotaGr: kwota });
  });

  // Dojazdy (§ 10) i przejazdy udokumentowane.
  if (dojazdy > 0) {
    pozycje.push({
      rodzaj: 'dojazdy_ryczalt',
      opis: `Ryczałt na dojazdy komunikacją miejską, ${dojazdy} dób`,
      kwotaGr: dojazdy * udzial(dietaGr, num(L.dojazdyRyczaltUdzial.wartosc)),
    });
  }
  if (przejazdy > 0) pozycje.push({ rodzaj: 'przejazdy', opis: 'Przejazdy według biletów i rachunków', kwotaGr: przejazdy });

  const razemGr = pozycje.reduce((s, x) => s + x.kwotaGr, 0);
  if (w.podrozny === 'wlasciciel') {
    ostrzezenia.push(
      'Podróż właściciela firmy: kwoty są policzone, ale kolumny KPiR nie podpowiadamy. Zapytaj księgową, co i w jakiej części można zaliczyć do kosztów.',
    );
  }
  return {
    status: 'ok',
    pozycje,
    razemGr,
    doby,
    kpir: w.podrozny === 'pracownik' ? { kolumna: 13, kwotaGr: razemGr } : null,
    ostrzezenia,
    zrodlo: ZRODLO_STAWEK_PODROZY,
    doPotwierdzeniaPrzezKsiegowa: rejestr.sprawdzila === null,
  };
}
