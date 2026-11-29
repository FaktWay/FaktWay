import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { KadryOdmowaError, wymagajWlaczonego, type KontekstKadr } from '@/lib/kadry/osoby';

/**
 * Kartoteka pracownika i umowa o pracę (plan kadr i płac, K9).
 *
 * Osoba (imię, nazwisko, zaszyfrowane dane osobowe) powstaje przez
 * `zapiszOsobe` z K2; tu dochodzi kartoteka pracownika (oświadczenia
 * podatkowe) i umowa o pracę. Każda funkcja zaczyna od wyłącznika `kadry`
 * (I-17). Klient bazy to klient z sesji użytkownika (RLS: zapis owner i admin).
 * Audyt robi wyzwalacz bazy (00302) w tej samej transakcji, tylko nazwy pól
 * (I-14). Tu nie ma logowania, `logAudit` ani zdarzeń pg-boss (test I-11).
 * Kwoty w groszach, wymiar etatu jako ułamek całkowity (I-1).
 *
 * Bez liczenia: żadnych stawek, progów ani płacy minimalnej (I-4); porównanie
 * z płacą minimalną i rachunek należą do listy płac (K10). Brak oświadczenia
 * zapisuje NULL, a `ocenGotowoscKartoteki` zamienia go w brak z wyjściem (I-9).
 */

export type KosztyUzyskania = 'zwykle' | 'podwyzszone';
export type RodzajUmowyOPrace = 'probna' | 'okreslony' | 'nieokreslony';

export interface OswiadczeniaPodatkowe {
  kosztyUzyskania: KosztyUzyskania;
  /** Czy pracownik złożył informację PIT-2 u tego pracodawcy (zmniejszenie zaliczki). */
  pit2Zlozony: boolean;
}

export interface WejsciePracownika {
  osobaId: string;
  /** Brak oświadczeń zapisuje NULL; lista płac (K10) wtedy odmówi (I-9). */
  oswiadczenia?: OswiadczeniaPodatkowe;
}

export interface WymiarEtatu {
  licznik: number;
  mianownik: number;
}

export interface WejscieUmowyOPrace {
  pracownikId: string;
  rodzaj: RodzajUmowyOPrace;
  numer?: string;
  stanowisko: string;
  miejscePracy?: string;
  dataZawarcia: string;
  dataRozpoczeciaPracy: string;
  /** Wymagana dla próbnej i określonej, niedozwolona dla nieokreślonej. */
  dataDo?: string;
  etat: WymiarEtatu;
  /** Grosze, liczba całkowita dodatnia (I-1). */
  wynagrodzenieZasadniczeGr: number;
}

const SCIEZKA_BAZA = 'Operator: sprawdź błąd w logach aplikacji i wiersze w tabelach kadry_pracownicy i kadry_umowy_o_prace (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';
const SCIEZKA_DANE = 'Operator: brak, to błąd danych wpisanych przez klienta.';
const SCIEZKA_OSWIADCZENIA = 'Operator: brak, klient uzupełnia oświadczenia w kartotece pracownika (tabela kadry_pracownicy, kolumny koszty_uzyskania i pit2_zlozony).';
const SCIEZKA_UMOWA = 'Operator: brak, klient dodaje umowę o pracę w kartotece pracownika (tabela kadry_umowy_o_prace).';

const WZORZEC_DATY = /^\d{4}-\d{2}-\d{2}$/;

function poprawnaData(dzien: string): boolean {
  if (!WZORZEC_DATY.test(dzien)) return false;
  const [rok, miesiac, dzienMiesiaca] = dzien.split('-').map(Number);
  // Sprawdzenie, czy dzień istnieje w kalendarzu (bez strefy: to nie jest „dziś”, tylko wpisany napis).
  const d = new Date(Date.UTC(rok, miesiac - 1, dzienMiesiaca));
  return d.getUTCFullYear() === rok && d.getUTCMonth() === miesiac - 1 && d.getUTCDate() === dzienMiesiaca;
}

export async function zapiszPracownika(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejsciePracownika,
): Promise<{ pracownikId: string }> {
  await wymagajWlaczonego();
  const pracownikId = randomUUID();
  const o = wejscie.oswiadczenia;
  const { error } = await klient.from('kadry_pracownicy').insert({
    id: pracownikId,
    tenant_id: kontekst.tenantId,
    osoba_id: wejscie.osobaId,
    koszty_uzyskania: o?.kosztyUzyskania ?? null,
    pit2_zlozony: o?.pit2Zlozony ?? null,
  });
  if (error) {
    if (error.code === '23505') {
      throw new KadryOdmowaError(
        'pracownik_istnieje',
        'Ta osoba ma już kartotekę pracownika. Otwórz istniejącą kartotekę i uzupełnij w niej dane zamiast zakładać drugą.',
        SCIEZKA_DANE,
      );
    }
    throw new KadryOdmowaError(
      'blad_bazy',
      'Nie udało się zapisać kartoteki pracownika. Sprawdź, czy osoba jest w Twojej firmie, i spróbuj ponownie.',
      SCIEZKA_BAZA,
    );
  }
  return { pracownikId };
}

function sprawdzUmowe(wejscie: WejscieUmowyOPrace): string[] {
  if (!wejscie.stanowisko.trim()) {
    throw new KadryOdmowaError('brak_stanowiska', 'Wpisz stanowisko w umowie o pracę, potem zapisz ponownie.', SCIEZKA_DANE);
  }
  const kwota = wejscie.wynagrodzenieZasadniczeGr;
  if (!Number.isSafeInteger(kwota) || kwota <= 0) {
    throw new KadryOdmowaError(
      'zla_kwota',
      'Wynagrodzenie zasadnicze w umowie o pracę musi być dodatnią liczbą całkowitą groszy. Popraw kwotę i zapisz ponownie.',
      SCIEZKA_DANE,
    );
  }
  const { licznik, mianownik } = wejscie.etat;
  if (!Number.isSafeInteger(licznik) || !Number.isSafeInteger(mianownik) || mianownik <= 0 || licznik <= 0 || licznik > mianownik) {
    throw new KadryOdmowaError(
      'zly_etat',
      'Wymiar etatu w umowie o pracę to ułamek liczb całkowitych, od jednej części do całości (np. 1/2 albo 1/1). Popraw wymiar i zapisz ponownie.',
      SCIEZKA_DANE,
    );
  }
  for (const dzien of [wejscie.dataZawarcia, wejscie.dataRozpoczeciaPracy, ...(wejscie.dataDo ? [wejscie.dataDo] : [])]) {
    if (!poprawnaData(dzien)) {
      throw new KadryOdmowaError('zle_daty', 'Daty w umowie o pracę wpisz w formacie rok-miesiąc-dzień z istniejącego dnia kalendarza. Popraw daty i zapisz ponownie.', SCIEZKA_DANE);
    }
  }
  if (wejscie.rodzaj === 'nieokreslony') {
    if (wejscie.dataDo) {
      throw new KadryOdmowaError('zle_daty', 'Umowa o pracę na czas nieokreślony nie ma daty końca. Usuń datę końca albo zmień rodzaj umowy.', SCIEZKA_DANE);
    }
  } else {
    if (!wejscie.dataDo) {
      throw new KadryOdmowaError('brak_daty_konca', 'Umowa o pracę na okres próbny albo na czas określony wymaga daty końca. Wpisz datę końca albo zmień rodzaj umowy.', SCIEZKA_DANE);
    }
    if (wejscie.dataDo < wejscie.dataRozpoczeciaPracy) {
      throw new KadryOdmowaError('zle_daty', 'Data końca umowy o pracę jest wcześniejsza niż początek pracy. Popraw daty i zapisz ponownie.', SCIEZKA_DANE);
    }
  }
  const ostrzezenia: string[] = [];
  if (wejscie.dataRozpoczeciaPracy < wejscie.dataZawarcia) {
    ostrzezenia.push('Praca zaczyna się przed zawarciem umowy. Sprawdź daty w umowie; zapisaliśmy je tak, jak je wpisano.');
  }
  return ostrzezenia;
}

export async function zapiszUmoweOPrace(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieUmowyOPrace,
): Promise<{ umowaId: string; ostrzezenia: string[] }> {
  await wymagajWlaczonego();
  const ostrzezenia = sprawdzUmowe(wejscie);
  const umowaId = randomUUID();
  const { error } = await klient.from('kadry_umowy_o_prace').insert({
    id: umowaId,
    tenant_id: kontekst.tenantId,
    pracownik_id: wejscie.pracownikId,
    rodzaj: wejscie.rodzaj,
    numer: wejscie.numer ?? null,
    stanowisko: wejscie.stanowisko.trim(),
    miejsce_pracy: wejscie.miejscePracy ?? null,
    data_zawarcia: wejscie.dataZawarcia,
    data_rozpoczecia_pracy: wejscie.dataRozpoczeciaPracy,
    data_do: wejscie.dataDo ?? null,
    etat_licznik: wejscie.etat.licznik,
    etat_mianownik: wejscie.etat.mianownik,
    wynagrodzenie_zasadnicze_gr: wejscie.wynagrodzenieZasadniczeGr,
  });
  if (error) {
    throw new KadryOdmowaError(
      'blad_bazy',
      'Nie udało się zapisać umowy o pracę. Sprawdź, czy pracownik jest w Twojej firmie, i spróbuj ponownie.',
      SCIEZKA_BAZA,
    );
  }
  return { umowaId, ostrzezenia };
}

export type KodBrakuKartoteki = 'brak_kosztow' | 'brak_pit2' | 'brak_umowy' | 'umowa_nie_obowiazuje';

export interface BrakKartoteki {
  kod: KodBrakuKartoteki;
  /** Dla klienta: nazwa dokumentu i co zrobić. */
  komunikat: string;
  /** Dla wsparcia: ścieżka naprawy. */
  operator: string;
}

export interface KartotekaDoOceny {
  /** `null` albo brak pól = brak oświadczeń (kolumny NULL). */
  oswiadczenia: OswiadczeniaPodatkowe | null;
}

export interface UmowaDoOceny {
  rodzaj: RodzajUmowyOPrace;
  dataRozpoczeciaPracy: string;
  dataDo: string | null;
  etat: WymiarEtatu;
  wynagrodzenieZasadniczeGr: number;
}

/**
 * Czy kartoteka wystarcza do listy płac na dany dzień (`naDzien`, RRRR-MM-DD).
 * Czysta funkcja, bez kwot: brak oświadczenia albo obowiązującej umowy to
 * brak z komunikatem, nigdy wartość domyślna (I-9).
 */
export function ocenGotowoscKartoteki(
  kartoteka: KartotekaDoOceny,
  umowa: UmowaDoOceny | null,
  naDzien: string,
): { gotowa: boolean; braki: BrakKartoteki[] } {
  const braki: BrakKartoteki[] = [];
  const o = kartoteka.oswiadczenia;
  if (!o || (o.kosztyUzyskania !== 'zwykle' && o.kosztyUzyskania !== 'podwyzszone')) {
    braki.push({
      kod: 'brak_kosztow',
      komunikat: 'Brakuje oświadczenia pracownika o kosztach uzyskania przychodu. Uzupełnij je w kartotece pracownika, potem przygotuj listę płac.',
      operator: SCIEZKA_OSWIADCZENIA,
    });
  }
  if (!o || typeof o.pit2Zlozony !== 'boolean') {
    braki.push({
      kod: 'brak_pit2',
      komunikat: 'Brakuje informacji, czy pracownik złożył PIT-2. Podaj ją w kartotece pracownika, potem przygotuj listę płac.',
      operator: SCIEZKA_OSWIADCZENIA,
    });
  }
  if (!umowa) {
    braki.push({
      kod: 'brak_umowy',
      komunikat: 'Pracownik nie ma umowy o pracę w kartotece. Dodaj umowę, potem przygotuj listę płac.',
      operator: SCIEZKA_UMOWA,
    });
  } else if (umowa.dataRozpoczeciaPracy > naDzien || (umowa.dataDo !== null && umowa.dataDo < naDzien)) {
    braki.push({
      kod: 'umowa_nie_obowiazuje',
      komunikat: `Umowa o pracę nie obowiązuje w dniu ${naDzien}. Dodaj umowę obejmującą ten dzień albo sprawdź daty w istniejącej umowie.`,
      operator: SCIEZKA_UMOWA,
    });
  }
  return { gotowa: braki.length === 0, braki };
}
