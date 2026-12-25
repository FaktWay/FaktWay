/**
 * Co wynika z faktów o samochodzie z innego kraju UE (Z-095, reguła R-0095-v7): obowiązki i terminy
 * dla biura. Program niczego nie księguje i nie podaje kwot. Terminy są tylko w trzech grupach:
 *
 *   I    klient co miesiąc rozlicza VAT, obowiązek od 1.01.2027: 25. dzień następnego miesiąca;
 *   II   klient zwolniony (art. 113), nowy samochód, obowiązek od 1.01.2027: 14 dni;
 *   III  jak I, obowiązek od 18 do 31.12.2026: JPK_V7M i wcześniejszy termin 14 dni.
 *
 * Jeden niespełniony warunek albo „nie wiem” daje same fakty, a `przeszkody` mówią, o co chodzi.
 *
 * Ustawa o VAT (t.j. Dz.U. 2026 poz. 1263, zmiany od 1.01.2027: Dz.U. 2026 poz. 1270), odczyt 24.12.2026:
 *   - art. 2 pkt 10 lit. a: nowy, gdy „przejechały nie więcej niż 6000 kilometrów lub od momentu dopuszczenia
 *     ich do użytku upłynęło nie więcej niż 6 miesięcy”, silnik ponad 48 cm³ lub ponad 7,2 kW;
 *   - art. 10 ust. 1 pkt 4 i 5: marża i aukcja na szczególnych zasadach to nie nabycie wewnątrzwspólnotowe;
 *   - art. 20 ust. 9: przy nowym obowiązek „z chwilą otrzymania tych towarów, nie później jednak niż z chwilą
 *     wystawienia faktury”; ust. 5: przy innym „z chwilą wystawienia faktury”, „nie później jednak niż
 *     15. dnia miesiąca następującego po miesiącu, w którym dokonano dostawy”;
 *   - art. 99 ust. 1, art. 100 ust. 3 i art. 103 ust. 1: JPK_V7M, informacja podsumowująca i zapłata do 25. dnia;
 *   - art. 99 ust. 10 i art. 103 ust. 3: VAT-10 i zapłata w 14 dni, gdy podatnik nie składa innych deklaracji;
 *   - art. 99 ust. 10a i 10b (od 2027 r.): informację (VAT-23) składa się „w przypadku wewnątrzwspólnotowego
 *     nabycia nowych środków transportu lub innych środków transportu”, więc także przy UŻYWANYM samochodzie,
 *     „w terminie do złożenia deklaracji”. U składających JPK_V7M (pkt 1) tylko, „jeżeli środek transportu ma
 *     być przez nabywcę zarejestrowany na terytorium kraju”; przy VAT-10 (pkt 2) bez tego warunku;
 *   - art. 103 ust. 4 i 5 (do końca 2026 r.): 14 dni na zapłatę i VAT-23, też przy nabyciu „nowych środków
 *     transportu lub innych środków transportu”, więc grupa III ma ten termin i dla nowego, i dla używanego.
 */

import { addDaysToIsoDate, todayInWarsaw } from '@/lib/format/warsaw-date';
import { KRAJE_UE_BEZ_PL } from '@/lib/expenses/pojazd-z-ue';
import { parseVatUeInput } from '@/lib/invoices/vat-ue';
import { najblizszyDzienRoboczy, terminDla } from '@/lib/ksiegowosc/kalendarz';
import { dodajMiesiace } from '@/lib/ksiegowosc/zus';

import type { FaktyPojazdu } from './pojazd-z-ue-fakty';

const LIMIT_KM = 6_000;
const LIMIT_MIESIECY = 6;
const PROG_CM3 = 48;
const PROG_KW = 7.2;
const DNI_NA_VAT_10 = 14;
/** Od tego dnia obowiązuje Dz.U. 2026 poz. 1270 (jej art. 9). */
const NOWE_ZASADY_OD = '2027-01-01';
/** Początek grupy III w R-0095-v7: od tego dnia 14 dni kończy się już w 2027 r. (18.12 + 14 = 1.01). Wcześniejszego obowiązku reguła nie obejmuje. */
const GRUPA_III_OD = '2026-12-18';

export const ZDANIE_14_DNI = 'Część terminów przy takim zakupie to tylko 14 dni od dnia obowiązku podatkowego.';

/** Sprawy, których program nie rozstrzyga. Stoją pod terminami zawsze. */
export const SPRAWY_BIURA: readonly { nazwa: string; zdanie: string }[] = [
  { nazwa: 'Akcyza', zdanie: 'Czy jest do zapłaty, na jakim formularzu i do kiedy.' },
  { nazwa: 'Podatek od czynności cywilnoprawnych', zdanie: 'Czy ten zakup mu podlega, np. od osoby prywatnej.' },
  { nazwa: 'Kurs euro', zdanie: 'Z którego dnia, osobno dla VAT i dla podatku dochodowego.' },
  { nazwa: 'Wartość początkowa', zdanie: 'Co do niej wchodzi poza ceną z faktury.' },
  { nazwa: 'Limit amortyzacji', zdanie: 'Który limit dotyczy tego samochodu.' },
];

export interface TerminPojazdu {
  co: string;
  /** RRRR-MM-DD, już po przesunięciu na dzień roboczy. */
  dzien: string;
  uwaga?: string;
}

export type Ustalenia =
  | { grupa: 'I' | 'II' | 'III'; nowy: boolean; dzienObowiazku: string; terminy: TerminPojazdu[]; przeszkody: [] }
  | { grupa: null; nowy: null; dzienObowiazku: null; terminy: []; przeszkody: string[] };

/**
 * Nowy czy używany. `null`: z faktów tego nie wiadomo. `zalezy`: 6 miesięcy mija między dniem odbioru
 * a dniem faktury, więc wynik zależy od wybranego dnia i decyduje biuro. Dzień obowiązku podatkowego
 * leży między tymi dniami, więc gdy oba dają to samo, on też.
 */
export function nowoscPojazdu(f: FaktyPojazdu): 'nowy' | 'uzywany' | 'zalezy' | null {
  const silnikPonadProg = (f.pojemnosc ?? 0) > PROG_CM3 || (f.moc ?? 0) > PROG_KW;
  if ((f.rodzaj !== 'osobowy' && f.rodzaj !== 'ciezarowy') || !silnikPonadProg) return null;
  // Przepis łączy przebieg i czas słowem „lub”, więc jeden spełniony wystarcza, także gdy drugiego nie znamy.
  if (f.przebieg !== null && f.przebieg <= LIMIT_KM) return 'nowy';
  if (f.pierwszaRejestracja === null || f.odbior === null || f.faktura === null) return null;
  // Duży przebieg przed pierwszą rejestracją to sprzeczne fakty, np. pomyłka w roku.
  if (f.przebieg !== null && f.pierwszaRejestracja > f.odbior && f.pierwszaRejestracja > f.faktura) return null;
  // Ustawa o VAT nie mówi, jak liczyć te miesiące. Przyjęte jak termin w miesiącach w art. 12 § 3 Ordynacji podatkowej:
  // ten sam dzień miesiąca, a gdy go nie ma, ostatni.
  const ostatniDzienNowego = dodajMiesiace(f.pierwszaRejestracja, LIMIT_MIESIECY);
  const przyOdbiorze = f.odbior <= ostatniDzienNowego;
  const przyFakturze = f.faktura <= ostatniDzienNowego;
  if (przyOdbiorze && przyFakturze) return 'nowy';
  if (f.przebieg === null) return null;
  return przyOdbiorze === przyFakturze ? 'uzywany' : 'zalezy';
}

const wczesniejszy = (a: string, b: string): string => (a < b ? a : b);

/** Art. 20 ust. 9 (nowy) i ust. 5 (inny) ustawy o VAT. */
function dzienObowiazku(nowy: boolean, odbior: string, faktura: string): string {
  return wczesniejszy(faktura, nowy ? odbior : `${dodajMiesiace(odbior, 1).slice(0, 7)}-15`);
}

/** 14. dzień po dniu obowiązku (samego dnia się nie liczy, art. 12 § 1 Ordynacji), z soboty i święta na dzień roboczy (§ 5). */
function za14Dni(dzien: string): string {
  const nominalny = addDaysToIsoDate(dzien, DNI_NA_VAT_10)!;
  // Kalendarz oddaje północ UTC polskiego dnia, czyli w Warszawie ten sam dzień, 1:00 albo 2:00.
  return todayInWarsaw(najblizszyDzienRoboczy(new Date(`${nominalny}T00:00:00Z`)));
}

const numerZUe = (numer: string | null): boolean => {
  const kod = parseVatUeInput(numer)?.kodUE;
  return kod !== undefined && kod !== 'PL' && kod !== 'XI';
};

export function terminyPojazdu(f: FaktyPojazdu): Ustalenia {
  const przeszkody: string[] = [];
  const warunek = (spelniony: boolean, zdanie: string) => {
    if (!spelniony) przeszkody.push(zdanie);
  };

  warunek(KRAJE_UE_BEZ_PL.has(f.kraj ?? ''), 'Nie ma potwierdzenia, że auto jedzie z innego kraju UE.');
  warunek(f.doPolski === 'tak', 'Nie ma potwierdzenia, że auto jedzie do Polski.');
  warunek(f.sprzedawca === 'firma_vat', 'Nie ma potwierdzenia, że sprzedaje firma, która rozlicza VAT.');
  warunek(numerZUe(f.numerSprzedawcy), 'Nie ma poprawnego numeru VAT UE sprzedawcy z innego kraju UE.');
  warunek(f.jednaFaktura === 'tak', 'Nie ma potwierdzenia, że jest jedna faktura na całą cenę.');
  warunek(f.podatekNaFakturze === 'bez_vat', 'Nie ma potwierdzenia, że faktura jest bez VAT i bez marży.');
  warunek(f.aukcja === 'nie', 'Nie ma potwierdzenia, że auto nie jest z aukcji.');
  warunek(f.naKlienta === 'tak', 'Nie ma potwierdzenia, że klient kupuje auto na siebie.');
  warunek(f.uzywanie === 'firma' || f.uzywanie === 'mieszane', 'Nie ma potwierdzenia, że auto jest do działalności.');
  // Reguła R-0095-v7 obejmuje auto do używania w działalności, a nie towar na sprzedaż. Pytanie jest w formularzu biura od Z-095.
  warunek(f.naSprzedaz === 'nie', 'Nie ma potwierdzenia, że auto nie jest na sprzedaż.');
  warunek(f.odbior !== null, 'Brakuje dnia odbioru.');
  warunek(f.faktura !== null, 'Brakuje dnia wystawienia faktury.');

  const nowosc = nowoscPojazdu(f);
  if (f.rodzaj !== 'osobowy' && f.rodzaj !== 'ciezarowy') przeszkody.push('Nie ma potwierdzenia, że to samochód.');
  else if (nowosc === 'zalezy') {
    przeszkody.push('Według dnia odbioru i według dnia faktury wychodzi co innego: raz samochód nowy, raz używany. Który dzień się liczy, decyduje biuro.');
  } else if (nowosc === null) {
    przeszkody.push('Z przebiegu, dnia pierwszej rejestracji, pojemności i mocy nie wynika, czy samochód jest nowy.');
  }

  const coMiesiac = f.rozliczanieVat === 'co_miesiac';
  if (coMiesiac) {
    warunek(f.klientVatUe === 'przed_zakupem', 'Nie ma potwierdzenia, że klient był w VAT UE przed zakupem.');
    warunek(parseVatUeInput(f.numerKlienta)?.kodUE === 'PL', 'Nie ma poprawnego numeru VAT UE klienta (PL i NIP).');
    warunek(f.podalNumer === 'tak', 'Nie ma potwierdzenia, że klient podał sprzedawcy swój numer VAT UE.');
    warunek(f.rejestracjaWPolsce === 'tak', 'Nie ma potwierdzenia, że klient zarejestruje auto w Polsce, a od tego zależy VAT-23.');
  } else if (f.rozliczanieVat === 'zwolniony_113') {
    warunek(f.klientVatUe === 'nie' && f.numerKlienta === null && f.podalNumer !== 'tak', 'Nie ma potwierdzenia, że klient nie ma numeru VAT UE.');
    warunek(f.vat8LubJpk === 'nie', 'Nie ma potwierdzenia, że klient nie składa VAT-8 ani JPK_V7M.');
    warunek(nowosc !== 'uzywany', 'Samochód jest używany, a klient zwolniony z VAT: obowiązki ustala biuro.');
  } else {
    przeszkody.push('Terminy podajemy tylko, gdy klient rozlicza VAT co miesiąc albo jest zwolniony ze względu na obrót (art. 113).');
  }

  const bezTerminow = (): Ustalenia => ({ grupa: null, nowy: null, dzienObowiazku: null, terminy: [], przeszkody });
  if (przeszkody.length > 0 || f.odbior === null || f.faktura === null) return bezTerminow();

  const nowy = nowosc === 'nowy';
  const obowiazek = dzienObowiazku(nowy, f.odbior, f.faktura);
  if (obowiazek < (coMiesiac ? GRUPA_III_OD : NOWE_ZASADY_OD)) {
    przeszkody.push('Obowiązek podatkowy powstał wcześniej, niż obejmują to terminy w programie. Terminy ustala biuro.');
    return bezTerminow();
  }
  if (!coMiesiac) {
    const dzien = za14Dni(obowiazek);
    return {
      grupa: 'II', nowy, dzienObowiazku: obowiazek, przeszkody: [],
      terminy: [{ co: 'VAT-10', dzien }, { co: 'VAT-23', dzien, uwaga: 'Z kopią faktury, nie później niż VAT-10.' }, { co: 'Zapłata VAT, bez odliczenia', dzien }],
    };
  }

  const dzien = terminDla({ rodzaj: 'vatJpk', rok: Number(obowiazek.slice(0, 4)), miesiac: Number(obowiazek.slice(5, 7)) })?.faktyczny;
  if (!dzien) {
    przeszkody.push('Program nie zna jeszcze terminu JPK_V7M za ten miesiąc.');
    return bezTerminow();
  }
  if (obowiazek < NOWE_ZASADY_OD) {
    return {
      grupa: 'III', nowy, dzienObowiazku: obowiazek, przeszkody: [],
      terminy: [
        { co: 'Wcześniejszy termin 14 dni', dzien: za14Dni(obowiazek), uwaga: 'Zasady z 2026 r.: co trzeba zrobić do tego dnia, sprawdza biuro.' },
        { co: 'JPK_V7M', dzien, uwaga: 'Pozostałe obowiązki za grudzień ustala biuro.' },
      ],
    };
  }
  return {
    grupa: 'I', nowy, dzienObowiazku: obowiazek, przeszkody: [],
    terminy: [
      { co: 'JPK_V7M', dzien }, { co: 'Zapłata VAT', dzien }, { co: 'VAT-23', dzien, uwaga: 'Z kopią faktury, nie później niż JPK_V7M.' },
      { co: 'Informacja podsumowująca VAT-UE', dzien },
    ],
  };
}
