import { czyDzien } from '@/lib/kadry/rachunek/data-przychodu';
import { najblizszyDzienRoboczy } from '@/lib/ksiegowosc/kalendarz';
import type { RejestrZgloszenZus } from './rejestr';

/**
 * Zgłoszenia do ZUS z umowy o pracę (plan kadr i płac, K11): ZUA (zgłoszenie
 * do ubezpieczeń), ZWUA (wyrejestrowanie) i ZCNA (członek rodziny). Wynik to
 * ZESTAWIENIE DANYCH do przepisania do e-Płatnika, nie plik do wczytania:
 * format pliku KEDU wymaga wzorca z konta płatnika (człowiek), więc go nie
 * zgadujemy. Czyste funkcje, bez bazy.
 *
 * Fail-closed z wyjściem (I-9): niepotwierdzony rejestr, brak kodu tytułu albo
 * terminu, brak identyfikatora osoby, brak daty ustania i ZCNA to odmowy z
 * nazwą dokumentu i tym, co klient ma zrobić. Kod tytułu i termin tylko z
 * rejestru (I-4), bez liczb w tym pliku. Termin przypadający na dzień wolny
 * przesuwa się na następny dzień roboczy (I-16). Teksty bez porad (I-15).
 */
export type RodzajZgloszeniaZus = 'ZUA' | 'ZWUA' | 'ZCNA';

export interface WejscieZgloszeniaZus {
  rodzaj: RodzajZgloszeniaZus;
  /** Dziś, RRRR-MM-DD (strefa Europe/Warsaw ustala wołający). */
  dzis: string;
  osoba: {
    imie: string;
    nazwisko: string;
    pesel?: string;
    dokument?: { rodzaj: string; numer: string };
  };
  umowa: {
    rodzaj: 'probna' | 'okreslony' | 'nieokreslony';
    dataRozpoczeciaPracy: string;
    dataDo: string | null;
    etat: { licznik: number; mianownik: number };
  };
  /** ZWUA: dzień ustania tytułu wpisany przez klienta; ma pierwszeństwo przed datą końca umowy. */
  dataUstania?: string;
}

export type KodOdmowyZgloszenia =
  | 'niesprawdzone'
  | 'brak_terminu'
  | 'brak_kodu_tytulu'
  | 'brak_identyfikatora'
  | 'brak_daty_ustania'
  | 'zcna_brak_danych_czlonka'
  | 'nieprawidlowe_dane';

export interface OdmowaZgloszenia {
  kod: KodOdmowyZgloszenia;
  /** Dla klienta: nazwa dokumentu i co zrobić. */
  komunikat: string;
  /** Dla operatora: gdzie to naprawić. */
  operator: string;
}

export interface ZgloszenieZus {
  rodzaj: RodzajZgloszeniaZus;
  dokument: string;
  kodTytulu: string;
  dataZdarzenia: string;
  termin: { nominalny: string; faktyczny: string; przesuniety: boolean };
  terminPrzekroczony: boolean;
  pola: { nazwa: string; wartosc: string }[];
  uwaga: string;
}

export type WynikZgloszenia = { ok: true; zgloszenie: ZgloszenieZus } | { ok: false; odmowa: OdmowaZgloszenia };

const NAZWY: Record<RodzajZgloszeniaZus, string> = {
  ZUA: 'Zgłoszenie do ubezpieczeń (ZUA)',
  ZWUA: 'Wyrejestrowanie z ubezpieczeń (ZWUA)',
  ZCNA: 'Zgłoszenie członka rodziny (ZCNA)',
};
const REJESTR_SCIEZKA =
  'Rejestr zgłoszeń ZUS (`lib/kadry/zgloszenia/rejestr.ts`): księgowa kadrowa potwierdza termin i kod tytułu i wpisuje `sprawdzila`, potem PR z podpisem.';
const UWAGA =
  'To zestawienie danych do przepisania do e-Płatnika, nie plik do wczytania. Pozostałe pola formularza uzupełnij w e-Płatniku. Termin liczymy z rejestru FaktWay; sprawdź go u księgowej, jeśli masz wątpliwości.';

function odmowa(kod: KodOdmowyZgloszenia, komunikat: string, operator: string): WynikZgloszenia {
  return { ok: false, odmowa: { kod, komunikat, operator } };
}

/** Powód, dla którego zgłoszeń nie wolno przygotowywać, albo `null`. Sprawdzany przed odczytem danych osobowych. */
export function brakRejestruZgloszen(rejestr: RejestrZgloszenZus): OdmowaZgloszenia | null {
  const koniec = 'Przygotuj zgłoszenie w e-Płatniku na podstawie umowy.';
  if (rejestr.sprawdzila === null) {
    return {
      kod: 'niesprawdzone',
      komunikat: `Zgłoszenia ZUA, ZWUA i ZCNA nie są jeszcze potwierdzone przez księgową kadrową, więc nie przygotowujemy z nich danych. ${koniec}`,
      operator: REJESTR_SCIEZKA,
    };
  }
  const dni = rejestr.terminDni.wartosc;
  if (dni === null || !Number.isInteger(dni) || dni < 1) {
    return {
      kod: 'brak_terminu',
      komunikat: `Brakuje w rejestrze terminu zgłoszeń do ZUS, więc nie przygotowujemy danych. ${koniec}`,
      operator: `${REJESTR_SCIEZKA} Uzupełnij terminDni ze źródłem i datą odczytu.`,
    };
  }
  if (!rejestr.kodTytuluPracownik.wartosc?.trim()) {
    return {
      kod: 'brak_kodu_tytulu',
      komunikat: `Brakuje w rejestrze kodu tytułu ubezpieczenia pracownika, więc nie przygotowujemy danych. ${koniec}`,
      operator: `${REJESTR_SCIEZKA} Uzupełnij kodTytuluPracownik ze źródłem i datą odczytu.`,
    };
  }
  return null;
}

function dodajDni(dzien: string, dni: number): Date {
  const [rok, miesiac, d] = dzien.split('-').map(Number);
  return new Date(Date.UTC(rok, miesiac - 1, d + dni));
}

function iso(d: Date): string {
  return d.toISOString().split('T')[0];
}

export function przygotujZgloszenieZus(wejscie: WejscieZgloszeniaZus, rejestr: RejestrZgloszenZus): WynikZgloszenia {
  const brak = brakRejestruZgloszen(rejestr);
  if (brak) return { ok: false, odmowa: brak };
  const nazwa = NAZWY[wejscie.rodzaj];

  if (wejscie.rodzaj === 'ZCNA') {
    return odmowa(
      'zcna_brak_danych_czlonka',
      `${nazwa}: kartoteka FaktWay nie przechowuje jeszcze danych członków rodziny pracownika, więc nie przygotujemy tego zgłoszenia. Wypełnij ZCNA w e-Płatniku.`,
      'Dane członków rodziny to dane osób trzecich: dopisać tabelę i szyfrowanie po decyzji prawnika (plan kadr, sekcja o co czeka na ludzi), potem rozszerzyć ten generator.',
    );
  }

  const { osoba, umowa } = wejscie;
  const { licznik, mianownik } = umowa.etat;
  const dataUstania = wejscie.dataUstania ?? umowa.dataDo ?? null;
  const daty = [wejscie.dzis, umowa.dataRozpoczeciaPracy, ...(dataUstania ? [dataUstania] : [])];
  const zleDane =
    !daty.every(czyDzien) ||
    !Number.isSafeInteger(licznik) ||
    !Number.isSafeInteger(mianownik) ||
    licznik < 1 ||
    mianownik < 1 ||
    licznik > mianownik ||
    (wejscie.rodzaj === 'ZWUA' && dataUstania !== null && dataUstania < umowa.dataRozpoczeciaPracy);
  if (zleDane) {
    return odmowa(
      'nieprawidlowe_dane',
      `${nazwa}: daty w umowie albo wymiar etatu są niepoprawne. Popraw dane umowy w kartotece pracownika i przygotuj zgłoszenie ponownie.`,
      'Błąd danych umowy w kadry_umowy_o_prace (data nieistniejąca, etat poza ułamkiem, ustanie przed początkiem pracy): to nie jest brak po stronie klienta, sprawdź wiersz.',
    );
  }
  const pesel = osoba.pesel?.trim();
  const dokument = osoba.dokument?.rodzaj?.trim() && osoba.dokument.numer?.trim() ? osoba.dokument : null;
  if (!pesel && !dokument) {
    return odmowa(
      'brak_identyfikatora',
      `${nazwa}: brakuje PESEL albo dokumentu tożsamości pracownika. Uzupełnij je w karcie osoby i przygotuj zgłoszenie ponownie.`,
      'Karta osoby (kadry_osoby, pole zaszyfrowane): dane uzupełnia klient, operator ich nie wpisuje.',
    );
  }
  if (wejscie.rodzaj === 'ZWUA' && dataUstania === null) {
    return odmowa(
      'brak_daty_ustania',
      `${nazwa}: nie znamy dnia ustania ubezpieczenia (umowa nie ma daty końca). Podaj dzień ustania i przygotuj zgłoszenie ponownie.`,
      'Dzień ustania podaje klient przy przygotowaniu zgłoszenia; sprawdź, czy ekran przekazuje dataUstania.',
    );
  }

  const dataZdarzenia = wejscie.rodzaj === 'ZUA' ? umowa.dataRozpoczeciaPracy : (dataUstania as string);
  const nominalnaData = dodajDni(dataZdarzenia, rejestr.terminDni.wartosc as number);
  const nominalny = iso(nominalnaData);
  const faktyczny = iso(najblizszyDzienRoboczy(nominalnaData));

  const pola: { nazwa: string; wartosc: string }[] = [
    { nazwa: 'Nazwisko', wartosc: osoba.nazwisko },
    { nazwa: 'Imię', wartosc: osoba.imie },
    pesel
      ? { nazwa: 'PESEL', wartosc: pesel }
      : { nazwa: 'Dokument tożsamości', wartosc: `${dokument!.rodzaj} ${dokument!.numer}` },
    { nazwa: 'Kod tytułu ubezpieczenia', wartosc: rejestr.kodTytuluPracownik.wartosc as string },
  ];
  if (wejscie.rodzaj === 'ZUA') {
    pola.push(
      { nazwa: 'Data powstania obowiązku ubezpieczeń', wartosc: dataZdarzenia },
      { nazwa: 'Wymiar etatu', wartosc: `${licznik}/${mianownik}` },
    );
  } else {
    pola.push({ nazwa: 'Data ustania tytułu ubezpieczenia', wartosc: dataZdarzenia });
  }

  return {
    ok: true,
    zgloszenie: {
      rodzaj: wejscie.rodzaj,
      dokument: nazwa,
      kodTytulu: rejestr.kodTytuluPracownik.wartosc as string,
      dataZdarzenia,
      termin: { nominalny, faktyczny, przesuniety: faktyczny !== nominalny },
      terminPrzekroczony: wejscie.dzis > faktyczny,
      pola,
      uwaga: UWAGA,
    },
  };
}
