import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  KADRY_KLUCZ_ENV,
  KadryKluczError,
  odszyfrujDaneOsobowe,
  walidujPesel,
  zaszyfrujDaneOsobowe,
  type DaneOsobowe,
} from '@/lib/kadry/dane-osobowe';
import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';

/**
 * Zapis i odczyt osób (zleceniobiorców) i ich umów (plan kadr i płac, K2).
 *
 * Każda funkcja zaczyna od wyłącznika `kadry` (I-17): wyłączony albo błąd
 * odczytu to odmowa przed dotknięciem bazy. Klient bazy to klient z sesji
 * użytkownika (RLS: zapis owner i admin, odczyt także księgowa). Audyt
 * (`audit_logs`, I-14) robi wyzwalacz bazy w tej samej transakcji, a w nim są
 * tylko nazwy zmienionych pól, nigdy wartości. Kwoty w groszach (I-1).
 * Tu nie ma logowania, `logAudit` ani zdarzeń pg-boss (test I-11 tego pilnuje).
 */

export type KodOdmowy =
  | 'kadry_wylaczone'
  | 'brak_klucza'
  | 'zly_pesel'
  | 'brak_identyfikatora'
  | 'zle_dane'
  | 'zla_kwota'
  | 'zle_daty'
  | 'prawa_autorskie_tylko_dzielo'
  | 'blad_bazy'
  | 'nie_znaleziono'
  | 'pracownik_istnieje'
  | 'zly_etat'
  | 'brak_daty_konca'
  | 'brak_stanowiska'
  | 'brak_daty_waznosci';

/** Odmowa z wyjściem: `komunikat` dla klienta (co zrobić), `operator` dla wsparcia (ścieżka). */
export class KadryOdmowaError extends Error {
  constructor(
    readonly kod: KodOdmowy,
    readonly komunikat: string,
    readonly operator: string,
  ) {
    super(`${kod}: ${komunikat}`);
    this.name = 'KadryOdmowaError';
  }
}

export interface KontekstKadr {
  tenantId: string;
}

export interface OswiadczeniaUbezpieczeniowe {
  innyTytul: 'brak' | 'etat' | 'inna_umowa' | 'dzialalnosc';
  uczenStudent: boolean;
  emerytRencista: boolean;
}

export interface WejscieOsoby {
  imie: string;
  nazwisko: string;
  dane: DaneOsobowe;
  /** Brak oświadczeń zapisuje NULL; rachunek z takiej osoby odmówi dopiero w K3 (I-9). */
  oswiadczenia?: OswiadczeniaUbezpieczeniowe;
}

export interface WejscieUmowy {
  osobaId: string;
  typ: 'zlecenie' | 'dzielo';
  dataZawarcia: string;
  dataOd: string;
  dataDo?: string;
  numer?: string;
  przedmiot?: string;
  /** Grosze, liczba całkowita (I-1). */
  kwotaUstalonaGr?: number;
  stawkaGodzinowaGr?: number;
  prawaAutorskie?: boolean;
}

const SCIEZKA_KLUCZ = `Operator: ustaw ${KADRY_KLUCZ_ENV} (min. 32 znaki, np. openssl rand -base64 32) w aplikacji i workerze w Coolify, runbook docs/runbooks/rotacja-kluczy.md.`;
const SCIEZKA_BAZA = 'Operator: sprawdź błąd w logach aplikacji i wiersze w tabelach kadry_osoby i kadry_umowy (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';
const SCIEZKA_DANE = 'Operator: brak, to błąd danych wpisanych przez klienta.';

export async function wymagajWlaczonego(): Promise<void> {
  // Błąd odczytu wyłącznika leci dalej: „nie wiem” to nie „tak”.
  if (!(await czyKadryWlaczone())) {
    throw new KadryOdmowaError(
      'kadry_wylaczone',
      'Moduł kadr i płac nie jest jeszcze włączony dla Twojej firmy. Skontaktuj się ze wsparciem FaktWay.',
      'Operator: wiersz kadryEnabled w global_feature_flags włącza się dopiero po warunkach B1-B5 z planu kadr i płac.',
    );
  }
}

function sprawdzDane(wejscie: WejscieOsoby): void {
  const { dane } = wejscie;
  if (!wejscie.imie.trim() || !wejscie.nazwisko.trim()) {
    throw new KadryOdmowaError('zle_dane', 'Uzupełnij imię i nazwisko zleceniobiorcy, potem zapisz ponownie.', SCIEZKA_DANE);
  }
  if (dane.pesel) {
    if (!walidujPesel(dane.pesel)) {
      throw new KadryOdmowaError(
        'zly_pesel',
        'PESEL zleceniobiorcy ma błędną sumę kontrolną. Sprawdź numer w dokumencie osoby i wpisz go ponownie.',
        SCIEZKA_DANE,
      );
    }
  } else if (!dane.dokument?.rodzaj?.trim() || !dane.dokument.numer?.trim()) {
    throw new KadryOdmowaError(
      'brak_identyfikatora',
      'Podaj PESEL zleceniobiorcy albo rodzaj i numer jego dokumentu tożsamości (dla cudzoziemca bez PESEL), potem zapisz ponownie.',
      SCIEZKA_DANE,
    );
  }
}

function sprawdzGrosze(nazwa: string, wartosc: number | undefined): void {
  if (wartosc === undefined) return;
  if (!Number.isSafeInteger(wartosc) || wartosc < 0) {
    throw new KadryOdmowaError(
      'zla_kwota',
      `Kwota „${nazwa}” w umowie musi być liczbą całkowitą groszy, nie mniejszą niż zero. Popraw kwotę i zapisz ponownie.`,
      SCIEZKA_DANE,
    );
  }
}

export async function zapiszOsobe(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieOsoby,
): Promise<{ osobaId: string }> {
  await wymagajWlaczonego();
  sprawdzDane(wejscie);
  const osobaId = randomUUID();
  let szyfrogram: string;
  try {
    szyfrogram = zaszyfrujDaneOsobowe(wejscie.dane, { tenantId: kontekst.tenantId, osobaId });
  } catch (error) {
    if (error instanceof KadryKluczError) {
      throw new KadryOdmowaError(
        'brak_klucza',
        'Nie możemy teraz bezpiecznie zapisać danych zleceniobiorcy. Nic nie zostało zapisane, spróbuj później albo napisz do wsparcia FaktWay.',
        SCIEZKA_KLUCZ,
      );
    }
    throw error;
  }
  const o = wejscie.oswiadczenia;
  const { error } = await klient.from('kadry_osoby').insert({
    id: osobaId,
    tenant_id: kontekst.tenantId,
    imie: wejscie.imie.trim(),
    nazwisko: wejscie.nazwisko.trim(),
    dane_osobowe_enc: szyfrogram,
    inny_tytul: o?.innyTytul ?? null,
    uczen_student: o?.uczenStudent ?? null,
    emeryt_rencista: o?.emerytRencista ?? null,
  });
  if (error) {
    throw new KadryOdmowaError('blad_bazy', 'Nie udało się zapisać zleceniobiorcy. Spróbuj ponownie za chwilę.', SCIEZKA_BAZA);
  }
  return { osobaId };
}

export async function odczytajDaneOsoby(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  osobaId: string,
): Promise<DaneOsobowe> {
  await wymagajWlaczonego();
  const { data, error } = await klient
    .from('kadry_osoby')
    .select('dane_osobowe_enc')
    .eq('tenant_id', kontekst.tenantId)
    .eq('id', osobaId)
    .maybeSingle();
  if (error) {
    throw new KadryOdmowaError('blad_bazy', 'Nie udało się odczytać zleceniobiorcy. Spróbuj ponownie za chwilę.', SCIEZKA_BAZA);
  }
  const szyfrogram = (data as { dane_osobowe_enc?: string } | null)?.dane_osobowe_enc;
  if (!szyfrogram) {
    throw new KadryOdmowaError('nie_znaleziono', 'Nie znaleziono tego zleceniobiorcy w Twojej firmie.', SCIEZKA_BAZA);
  }
  try {
    return odszyfrujDaneOsobowe(szyfrogram, { tenantId: kontekst.tenantId, osobaId });
  } catch (blad) {
    if (blad instanceof KadryKluczError) {
      throw new KadryOdmowaError('brak_klucza', 'Nie możemy teraz bezpiecznie odczytać danych zleceniobiorcy. Spróbuj później albo napisz do wsparcia FaktWay.', SCIEZKA_KLUCZ);
    }
    throw new KadryOdmowaError(
      'blad_bazy',
      'Dane zleceniobiorcy są nieczytelne (zmiana klucza?). Napisz do wsparcia FaktWay, nie wpisuj ich ponownie.',
      `Operator: szyfrogram nie otwiera się kluczem z ${KADRY_KLUCZ_ENV} ani _PREVIOUS (rotacja bez klucza poprzedniego?), runbook docs/runbooks/rotacja-kluczy.md.`,
    );
  }
}

export async function zapiszUmowe(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieUmowy,
): Promise<{ umowaId: string }> {
  await wymagajWlaczonego();
  sprawdzGrosze('kwota ustalona', wejscie.kwotaUstalonaGr);
  sprawdzGrosze('stawka godzinowa', wejscie.stawkaGodzinowaGr);
  if (wejscie.prawaAutorskie && wejscie.typ !== 'dzielo') {
    throw new KadryOdmowaError(
      'prawa_autorskie_tylko_dzielo',
      'Oznaczenie praw autorskich dotyczy tylko umowy o dzieło. Zdejmij oznaczenie albo zmień typ umowy.',
      SCIEZKA_DANE,
    );
  }
  if (wejscie.dataDo && wejscie.dataDo < wejscie.dataOd) {
    throw new KadryOdmowaError('zle_daty', 'Data końca umowy jest wcześniejsza niż data początku. Popraw daty i zapisz ponownie.', SCIEZKA_DANE);
  }
  const umowaId = randomUUID();
  const { error } = await klient.from('kadry_umowy').insert({
    id: umowaId,
    tenant_id: kontekst.tenantId,
    osoba_id: wejscie.osobaId,
    typ: wejscie.typ,
    numer: wejscie.numer ?? null,
    przedmiot: wejscie.przedmiot ?? null,
    data_zawarcia: wejscie.dataZawarcia,
    data_od: wejscie.dataOd,
    data_do: wejscie.dataDo ?? null,
    kwota_ustalona_gr: wejscie.kwotaUstalonaGr ?? null,
    stawka_godzinowa_gr: wejscie.stawkaGodzinowaGr ?? null,
    prawa_autorskie: wejscie.prawaAutorskie ?? null,
  });
  if (error) {
    throw new KadryOdmowaError('blad_bazy', 'Nie udało się zapisać umowy. Sprawdź, czy zleceniobiorca jest w Twojej firmie, i spróbuj ponownie.', SCIEZKA_BAZA);
  }
  return { umowaId };
}
