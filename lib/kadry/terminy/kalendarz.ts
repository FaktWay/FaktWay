import { dataPrzychodu, czyDzien } from '@/lib/kadry/rachunek/data-przychodu';
import { najblizszyDzienRoboczy } from '@/lib/ksiegowosc/kalendarz';
import { brakujaceTerminy, TERMINY_KADR, type KluczTerminuKadr, type TerminyKadr } from './rejestr';

/**
 * Kalendarz terminów kadr (K7, I-16): dla wypłaty ze zlecenia albo dzieła podaje
 * terminy zaliczki PIT, składek i dokumentów ZUS oraz PIT-4R i PIT-11. Miesiąc
 * terminu wyznacza data przychodu (I-2), a dzień wolny przesuwa termin do przodu
 * (kalendarz z `lib/ksiegowosc/kalendarz.ts`, ten sam co w księgowości).
 * Czyste funkcje, bez bazy; brak potwierdzonego rejestru to odmowa z wyjściem (I-9).
 */
export type RodzajTerminuKadr = 'zaliczkaPit' | 'zusDraRca' | 'pit4r' | 'pit11';
export type PlatnikZus = 'osoba_prawna' | 'osoba_fizyczna' | 'jednostka_budzetowa';

export interface WejscieTerminow {
  dataWyplaty: string;
  dataPostawieniaDoDyspozycji: string | null;
  /** `null` = nie wiadomo, jaki to płatnik: dnia ZUS nie zgadujemy. */
  platnikZus: PlatnikZus | null;
}

export interface TerminKadr {
  rodzaj: RodzajTerminuKadr;
  /** RRRR-MM dla terminów miesięcznych, RRRR dla rocznych (okres, za który jest termin). */
  okres: string;
  nominalny: string;
  faktyczny: string;
  przesuniety: boolean;
}

export type KodOdmowyTerminow = 'brak_roku' | 'brak_liczby' | 'niesprawdzone' | 'platnik_zus';

export interface OdmowaTerminow {
  kod: KodOdmowyTerminow;
  /** Dla klienta: nazwa dokumentu i co ma zrobić. */
  komunikat: string;
  /** Dla operatora: gdzie to naprawić. */
  operator: string;
}

export type WynikTerminow = { ok: true; terminy: TerminKadr[] } | { ok: false; odmowa: OdmowaTerminow };

const DOBA_MS = 86_400_000;

function dwie(n: number): string {
  return String(n).padStart(2, '0');
}

function dzienIso(rok: number, miesiac: number, dzien: number): string {
  return `${rok}-${dwie(miesiac)}-${dwie(dzien)}`;
}

/** Dzień miesiąca obcięty do jego długości (31 lutego to ostatni dzień lutego). */
function wMiesiacu(rok: number, miesiac: number, dzien: number): string {
  const dlugosc = new Date(Date.UTC(rok, miesiac, 0)).getUTCDate();
  return dzienIso(rok, miesiac, Math.min(dzien, dlugosc));
}

function termin(rodzaj: RodzajTerminuKadr, okres: string, nominalny: string): TerminKadr {
  const faktyczny = najblizszyDzienRoboczy(new Date(`${nominalny}T00:00:00Z`)).toISOString().split('T')[0];
  return { rodzaj, okres, nominalny, faktyczny, przesuniety: faktyczny !== nominalny };
}

function odmowa(kod: KodOdmowyTerminow, komunikat: string, operator: string): WynikTerminow {
  return { ok: false, odmowa: { kod, komunikat, operator } };
}

function wartosc(rejestr: TerminyKadr, klucz: KluczTerminuKadr): number {
  const v = rejestr.liczby[klucz].wartosc;
  if (v === null) throw new Error(`Brak liczby ${klucz} w rejestrze terminów kadr`);
  return v;
}

export function terminyDlaWyplaty(wejscie: WejscieTerminow, rejestr: TerminyKadr = TERMINY_KADR): WynikTerminow {
  if (!czyDzien(wejscie.dataWyplaty)) throw new Error('Oczekiwano dnia RRRR-MM-DD jako daty wypłaty');
  const brak = brakujaceTerminy(rejestr);
  if (brak) {
    return brak.powod === 'niesprawdzone'
      ? odmowa(
          'niesprawdzone',
          'Terminy dla umów zlecenia i o dzieło nie są jeszcze potwierdzone przez księgową, więc nie pokazujemy terminów ani przypomnień. Sprawdź termin sam w przepisach albo u księgowej.',
          'Rejestr terminów kadr (`lib/kadry/terminy/rejestr.ts`): księgowa kadrowa potwierdza dni i wpisuje `sprawdzila`, potem PR z podpisem.',
        )
      : odmowa(
          'brak_liczby',
          'Brakuje w rejestrze terminu potrzebnego do tej umowy, więc nie pokazujemy terminów. Sprawdź termin sam w przepisach albo u księgowej.',
          `Rejestr terminów kadr: uzupełnij ${brak.liczby.join(', ')} ze źródłem i datą odczytu.`,
        );
  }
  const klucz: KluczTerminuKadr | null =
    wejscie.platnikZus === 'osoba_prawna' ? 'zusOsobaPrawnaDzien' : wejscie.platnikZus === 'osoba_fizyczna' ? 'zusOsobaFizycznaDzien' : null;
  if (!klucz) {
    return odmowa(
      'platnik_zus',
      'Nie znamy rodzaju płatnika składek ZUS (osoba prawna albo osoba fizyczna), a od niego zależy termin składek i dokumentów ZUS. Uzupełnij dane firmy albo sprawdź termin w ZUS.',
      'Brak rodzaju płatnika w profilu firmy albo jednostka budżetowa (nieobsługiwana): uzupełnić profil albo dopisać dzień jednostek budżetowych do rejestru.',
    );
  }

  const przychod = dataPrzychodu(wejscie.dataWyplaty, wejscie.dataPostawieniaDoDyspozycji);
  const [rok, miesiac] = przychod.split('-').map(Number);
  // Miesiąc po okresie; przejście przez grudzień załatwia Date.UTC.
  const nastepny = new Date(Date.UTC(rok, miesiac, 1));
  const rokNast = nastepny.getUTCFullYear();
  const mNast = nastepny.getUTCMonth() + 1;
  const okres = `${rok}-${dwie(miesiac)}`;

  return {
    ok: true,
    terminy: [
      termin('zaliczkaPit', okres, wMiesiacu(rokNast, mNast, wartosc(rejestr, 'zaliczkaPitDzien'))),
      termin('zusDraRca', okres, wMiesiacu(rokNast, mNast, wartosc(rejestr, klucz))),
      termin('pit4r', String(rok), wMiesiacu(rok + 1, wartosc(rejestr, 'pit4rMiesiac'), wartosc(rejestr, 'pit4rDzien'))),
      termin('pit11', String(rok), wMiesiacu(rok + 1, wartosc(rejestr, 'pit11Miesiac'), wartosc(rejestr, 'pit11Dzien'))),
    ],
  };
}

/** Pełne dni między dwoma dniami RRRR-MM-DD (dodatnie, gdy `do` jest później). */
export function dniMiedzy(od: string, do_: string): number {
  // Dwie północe UTC dzieli całkowita wielokrotność doby, więc dzielenie jest dokładne (Math.floor zamiast Math.round: reguła kwoty-bez-float).
  return Math.floor((Date.parse(`${do_}T00:00:00Z`) - Date.parse(`${od}T00:00:00Z`)) / DOBA_MS);
}
