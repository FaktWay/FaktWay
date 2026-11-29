import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import { KadryOdmowaError, wymagajWlaczonego, type KontekstKadr } from '@/lib/kadry/osoby';
import { ostatniDzienOkresu, pierwszyDzienOkresu } from '@/lib/kadry/place/okres';
import { czyDzien } from '@/lib/kadry/rachunek/data-przychodu';
import { PARAMETRY_PLAC, type ParametryPlac } from '@/lib/kadry/place/parametry';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import type { DotychczasPracownika, OdmowaListy, Potracenie, RodzajPotracenia, WejsciePlacy } from '@/lib/kadry/place/typy';

/**
 * Lista płac i potrącenia, warstwa zapisu (plan kadr i płac, K10).
 *
 * Każda funkcja zaczyna od wyłącznika `kadry` (I-17). Klient bazy to klient
 * z sesji użytkownika (RLS: zapis owner i admin). Audyt robią wyzwalacze bazy
 * (00303) w tej samej transakcji, bez kwot i danych osobowych (I-14). Tu nie
 * ma logowania, `logAudit` ani zdarzeń pg-boss (test I-11). Kwoty liczy
 * wyłącznie silnik `lib/kadry/place/silnik.ts` (I-4, I-12).
 *
 * Ponowienie od zera (protokół napraw, punkt 5), po każdym kroku `przygotujListePlac`:
 *  1. nagłówek: INSERT albo UPDATE istniejącego szkicu (unikalny indeks na
 *     okres, błąd 23505 czytany jako „już jest”); drugi bieg odnawia znacznik
 *     czasu przeliczenia, więc zatwierdzenie starego szkicu odrzuci wyzwalacz;
 *  2. odczyt danych i sum narastających po zapisie nagłówka (zatwierdzenie
 *     innej listy po tym odczycie zrobi z szkicu nieaktualny, wyzwalacz to łapie);
 *  3. pozycje: UPSERT po (lista, pracownik), czyli bez dubli.
 * `zatwierdzListePlac` ma warunek statusu w UPDATE i jest bezpieczne przy ponowieniu.
 */

const SCIEZKA_BAZA = 'Operator: sprawdź błąd w logach aplikacji i wiersze w tabelach kadry_listy_plac i kadry_listy_plac_pozycje (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';
const SCIEZKA_DANE = 'Operator: brak, to błąd danych wpisanych przez klienta.';
const RODZAJE: readonly RodzajPotracenia[] = ['alimenty', 'egzekucja', 'zaliczka_pieniezna', 'kara_porzadkowa'];

export interface WejscieListy {
  /** RRRR-MM. */
  okres: string;
  /** RRRR-MM-DD, w tym samym roku co okres. */
  dataWyplaty: string;
  /** Stopa składki wypadkowej płatnika (pb) z zawiadomienia ZUS; `null` = lista odmówi. */
  stopaWypadkowaPb: number | null;
}

export type WynikPrzygotowania =
  | { ok: true; listaId: string; pozycji: number; ostrzezenia: string[] }
  | { ok: false; listaId: string; odmowy: Array<{ pracownikId: string; odmowa: OdmowaListy }> };

interface Wiersz { [klucz: string]: unknown }

function blad(kod: ConstructorParameters<typeof KadryOdmowaError>[0], komunikat: string, operator: string): KadryOdmowaError {
  return new KadryOdmowaError(kod, komunikat, operator);
}

function czyOkres(okres: unknown): okres is string {
  return typeof okres === 'string' && czyDzien(pierwszyDzienOkresu(okres));
}

function sprawdzWejscie(w: WejscieListy): void {
  const rokOkresu = czyOkres(w.okres) ? w.okres.split('-')[0] : null;
  if (!rokOkresu || !czyDzien(w.dataWyplaty) || w.dataWyplaty.split('-')[0] !== rokOkresu) {
    throw blad(
      'zle_daty',
      'Okres wpisz jako rok i miesiąc, a datę wypłaty jako istniejący dzień z tego samego roku. Wypłata w innym roku niż okres wymaga potwierdzenia przez księgową kadrową. Popraw dane i przygotuj listę ponownie.',
      SCIEZKA_DANE,
    );
  }
  if (w.stopaWypadkowaPb !== null && (!Number.isSafeInteger(w.stopaWypadkowaPb) || w.stopaWypadkowaPb < 0)) {
    throw blad('zle_dane', 'Stopa składki wypadkowej musi być liczbą całkowitą punktów bazowych, nie mniejszą od zera. Popraw ją i przygotuj listę ponownie.', SCIEZKA_DANE);
  }
}

function liczba(wartosc: unknown): number {
  return Number(wartosc);
}

async function odczytaj(zapytanie: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<Wiersz[]> {
  const { data, error } = await zapytanie;
  if (error) {
    throw blad('blad_bazy', 'Nie udało się odczytać danych do listy płac. Spróbuj ponownie za chwilę.', SCIEZKA_BAZA);
  }
  return Array.isArray(data) ? (data as Wiersz[]) : [];
}

/** PostgREST tnie odpowiedź do 1000 wierszy; ucięte pozycje po cichu zaniżyłyby sumy narastające (limity składek, próg podatkowy). */
const STRONA = 1000;
const MAKS_STRON = 200;

async function odczytajWszystko(
  budujZapytanie: (od: number, doIdx: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<Wiersz[]> {
  const wszystkie: Wiersz[] = [];
  for (let strona = 0; strona < MAKS_STRON; strona++) {
    const wiersze = await odczytaj(budujZapytanie(strona * STRONA, strona * STRONA + STRONA - 1));
    wszystkie.push(...wiersze);
    if (wiersze.length < STRONA) return wszystkie;
  }
  // Fail-closed: nie liczymy z niepełnych danych.
  throw blad('blad_bazy', 'Do listy płac jest zbyt wiele rekordów, żeby policzyć ją bezpiecznie. Zgłoś to wsparciu.', SCIEZKA_BAZA);
}

interface NaglowekListy { id: string; okres: string; status: string; koryguje_id: string | null }

async function nagłówki(klient: SupabaseClient, tenantId: string): Promise<NaglowekListy[]> {
  const wiersze = await odczytaj(klient.from('kadry_listy_plac').select('id, okres, status, koryguje_id').eq('tenant_id', tenantId));
  return wiersze as unknown as NaglowekListy[];
}

/** Sumy narastające pracownika z zatwierdzonych list tego roku sprzed okresu; lista skorygowana ustępuje korekcie (I-5, I-6). */
function sumyNarastajace(
  listy: NaglowekListy[],
  pozycje: Wiersz[],
  okres: string,
): Map<string, DotychczasPracownika> {
  const rok = okres.split('-')[0];
  const zatwierdzone = listy.filter((l) => l.status === 'zatwierdzona');
  const skorygowane = new Set(zatwierdzone.map((l) => l.koryguje_id).filter((id): id is string => id !== null));
  const wliczone = new Set(
    zatwierdzone.filter((l) => l.okres.split('-')[0] === rok && l.okres < okres && !skorygowane.has(l.id)).map((l) => l.id),
  );
  const wynik = new Map<string, DotychczasPracownika>();
  for (const p of pozycje) {
    if (!wliczone.has(String(p.lista_id))) continue;
    const klucz = String(p.pracownik_id);
    const biezace = wynik.get(klucz) ?? { podstawaLimituSpolecznychGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 };
    wynik.set(klucz, {
      podstawaLimituSpolecznychGr: biezace.podstawaLimituSpolecznychGr + liczba(p.podstawa_spoleczna_gr),
      podstawaZaliczkiGr: biezace.podstawaZaliczkiGr + liczba(p.podstawa_zaliczki_gr),
      przychodZwolnionyGr: biezace.przychodZwolnionyGr + liczba(p.zwolniony_z_pit_gr),
    });
  }
  return wynik;
}

/**
 * Sumy narastające liczą tylko listy zatwierdzone w FaktWay. Gdy za wcześniejszy
 * miesiąc roku nie ma zatwierdzonej listy, a umowa na liście trwała już wtedy
 * (firma zaczyna w FaktWay w środku roku), sumy zaniżają limit składek emerytalnej
 * i rentowej, próg podatkowy i limit ulgi dla młodych. Miejsca na sumy początkowe
 * jeszcze nie ma: ostrzeżenie wskazuje brakujące miesiące, a pytanie do księgowej
 * kadrowej o sposób wprowadzenia sum początkowych zostaje otwarte (opis PR).
 */
function ostrzezeniaSum(listy: NaglowekListy[], okres: string, umowyOd: string[]): string[] {
  const [rok, miesiac] = okres.split('-');
  const zatwierdzone = new Set(listy.filter((l) => l.status === 'zatwierdzona').map((l) => l.okres));
  const brakujace: string[] = [];
  for (let m = 1; m < Number(miesiac); m++) {
    const kod = `${rok}-${String(m).padStart(2, '0')}`;
    if (zatwierdzone.has(kod)) continue;
    if (umowyOd.some((od) => od <= ostatniDzienOkresu(kod))) brakujace.push(kod);
  }
  if (brakujace.length === 0) return [];
  return [
    `Sumy narastające od początku roku nie obejmują miesięcy bez zatwierdzonej listy w FaktWay: ${brakujace.join(', ')}. Limit składek emerytalnej i rentowej, próg podatkowy i limit ulgi dla młodych mogą być zaniżone, sprawdź je z księgową kadrową przed zatwierdzeniem.`,
  ];
}

export async function przygotujListePlac(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieListy,
  rejestr: Readonly<Record<number, ParametryPlac>> = PARAMETRY_PLAC,
): Promise<WynikPrzygotowania> {
  await wymagajWlaczonego();
  sprawdzWejscie(wejscie);
  const { okres } = wejscie;

  // 1. Nagłówek: istniejący szkic jest odnawiany, zatwierdzona lista to odmowa.
  const pierwsze = (await nagłówki(klient, kontekst.tenantId)).find((l) => l.okres === okres && l.koryguje_id === null);
  if (pierwsze?.status === 'zatwierdzona') {
    throw blad(
      'zle_dane',
      'Lista płac za ten okres jest już zatwierdzona i nie można jej przeliczyć. Zatwierdzoną listę poprawia się listą korygującą, którą dodaje operator.',
      'Operator: lista korygująca (koryguje_id) dla najpóźniejszego zatwierdzonego okresu roku; wyzwalacz w 00303 odrzuca pozostałe przypadki.',
    );
  }
  const dane = { data_wyplaty: wejscie.dataWyplaty, stopa_wypadkowa_pb: wejscie.stopaWypadkowaPb };
  let listaId = pierwsze?.id ?? randomUUID();
  if (pierwsze) {
    const { error } = await klient.from('kadry_listy_plac').update(dane).eq('id', listaId).eq('tenant_id', kontekst.tenantId).eq('status', 'szkic');
    if (error) throw blad('blad_bazy', 'Nie udało się odnowić szkicu listy płac. Spróbuj ponownie.', SCIEZKA_BAZA);
  } else {
    const { error } = await klient.from('kadry_listy_plac').insert({ id: listaId, tenant_id: kontekst.tenantId, okres, ...dane });
    if (error) {
      if (error.code !== '23505') throw blad('blad_bazy', 'Nie udało się zapisać listy płac. Spróbuj ponownie.', SCIEZKA_BAZA);
      // Ktoś (albo poprzedni bieg tego samego zadania) zdążył zapisać nagłówek: bierzemy jego szkic.
      const istniejacy = (await nagłówki(klient, kontekst.tenantId)).find((l) => l.okres === okres && l.koryguje_id === null);
      if (!istniejacy || istniejacy.status !== 'szkic') throw blad('blad_bazy', 'Nie udało się zapisać listy płac. Spróbuj ponownie.', SCIEZKA_BAZA);
      listaId = istniejacy.id;
    }
  }

  // 2. Odczyt danych po zapisie nagłówka.
  const listy = await nagłówki(klient, kontekst.tenantId);
  const zatwierdzoneId = listy.filter((l) => l.status === 'zatwierdzona').map((l) => l.id);
  const [pracownicy, umowy, potracenia, pozycjeSum] = await Promise.all([
    odczytajWszystko((od, doIdx) =>
      klient.from('kadry_pracownicy').select('id, koszty_uzyskania, pit2_zlozony, ulga_dla_mlodych').eq('tenant_id', kontekst.tenantId).order('id').range(od, doIdx),
    ),
    odczytajWszystko((od, doIdx) =>
      klient
        .from('kadry_umowy_o_prace')
        .select('id, pracownik_id, data_rozpoczecia_pracy, data_do, etat_licznik, etat_mianownik, wynagrodzenie_zasadnicze_gr')
        .eq('tenant_id', kontekst.tenantId)
        .order('id')
        .range(od, doIdx),
    ),
    odczytajWszystko((od, doIdx) =>
      klient.from('kadry_potracenia').select('pracownik_id, rodzaj, kwota_gr, obowiazuje_od, obowiazuje_do').eq('tenant_id', kontekst.tenantId).order('id').range(od, doIdx),
    ),
    odczytajWszystko((od, doIdx) =>
      klient
        .from('kadry_listy_plac_pozycje')
        .select('lista_id, pracownik_id, podstawa_spoleczna_gr, podstawa_zaliczki_gr, zwolniony_z_pit_gr')
        .eq('tenant_id', kontekst.tenantId)
        .in('lista_id', [...zatwierdzoneId, listaId])
        .order('id')
        .range(od, doIdx),
    ),
  ]);
  const dotychczas = sumyNarastajace(listy, pozycjeSum, okres);
  const pierwszyDzien = pierwszyDzienOkresu(okres);
  const ostatniDzien = ostatniDzienOkresu(okres);

  // 3. Liczenie: pracownik wchodzi na listę, gdy umowa dotyka okresu (początek nie po końcu okresu, koniec nie przed jego początkiem).
  const wiersze: Wiersz[] = [];
  const odmowy: Array<{ pracownikId: string; odmowa: OdmowaListy }> = [];
  for (const p of pracownicy) {
    const pracownikId = String(p.id);
    const dotykajace = umowy
      .filter((u) => String(u.pracownik_id) === pracownikId)
      .filter((u) => {
        const dod = u.data_do === null || u.data_do === undefined ? null : String(u.data_do);
        return String(u.data_rozpoczecia_pracy) <= ostatniDzien && (dod === null || dod >= pierwszyDzien);
      })
      .sort((a, b) => String(b.data_rozpoczecia_pracy).localeCompare(String(a.data_rozpoczecia_pracy)));
    const u = dotykajace[0];
    if (!u) continue;
    const wymiar: WejsciePlacy = {
      okres,
      dataWyplaty: wejscie.dataWyplaty,
      wynagrodzenieGr: liczba(u.wynagrodzenie_zasadnicze_gr),
      dodatkiGr: 0,
      etat: { licznik: liczba(u.etat_licznik), mianownik: liczba(u.etat_mianownik) },
      umowaOd: String(u.data_rozpoczecia_pracy),
      umowaDo: u.data_do === null || u.data_do === undefined ? null : String(u.data_do),
      koszty: p.koszty_uzyskania === 'zwykle' || p.koszty_uzyskania === 'podwyzszone' ? p.koszty_uzyskania : null,
      pit2Zlozony: typeof p.pit2_zlozony === 'boolean' ? p.pit2_zlozony : null,
      ulgaDlaMlodych: typeof p.ulga_dla_mlodych === 'boolean' ? p.ulga_dla_mlodych : null,
      stopaWypadkowaPb: wejscie.stopaWypadkowaPb,
      dotychczas: dotychczas.get(pracownikId) ?? { podstawaLimituSpolecznychGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 },
      potracenia: potracenia
        .filter((x) => String(x.pracownik_id) === pracownikId && String(x.obowiazuje_od) <= okres && (x.obowiazuje_do === null || String(x.obowiazuje_do) >= okres))
        .map((x): Potracenie => ({ rodzaj: x.rodzaj as RodzajPotracenia, kwotaGr: liczba(x.kwota_gr) })),
    };
    const wynik = policzPozycje(wymiar, rejestr);
    if (!wynik.ok) {
      odmowy.push({ pracownikId, odmowa: wynik.odmowa });
      continue;
    }
    const z = wynik.pozycja;
    wiersze.push({
      tenant_id: kontekst.tenantId,
      lista_id: listaId,
      pracownik_id: pracownikId,
      umowa_id: u.id,
      brutto_gr: z.bruttoGr,
      netto_gr: z.nettoGr,
      do_wyplaty_gr: z.doWyplatyGr,
      zaliczka_gr: z.zaliczkaGr,
      podstawa_spoleczna_gr: z.podstawaSpolecznaGr,
      podstawa_zaliczki_gr: z.podstawaZaliczkiGr,
      zwolniony_z_pit_gr: z.zwolnionyZPitGr,
      koszt_pracodawcy_gr: z.kosztPracodawcyGr,
      wejscie: wymiar,
      wynik: z,
    });
  }
  if (odmowy.length > 0) return { ok: false, listaId, odmowy };

  // 4. Pozycje bez dubli. Pozycja pracownika, który już nie powinien być na liście, blokuje zapis (nie ma DELETE z sesji).
  const obecne = new Set(wiersze.map((w) => String(w.pracownik_id)));
  const zbedne = pozycjeSum.filter((x) => String(x.lista_id) === listaId && !obecne.has(String(x.pracownik_id)));
  if (zbedne.length > 0) {
    throw blad(
      'zle_dane',
      'W szkicu listy płac jest pozycja pracownika, który po zmianach w kartotece nie powinien już być na liście. Zgłoś to wsparciu, żeby usunęło szkic i przygotowało listę od nowa.',
      'Operator: usuń szkic listy (DELETE na kadry_listy_plac_pozycje i kadry_listy_plac przez service_role, tylko szkic), potem klient przygotowuje listę ponownie.',
    );
  }
  if (wiersze.length > 0) {
    const { error } = await klient.from('kadry_listy_plac_pozycje').upsert(wiersze, { onConflict: 'lista_id,pracownik_id' });
    if (error) throw blad('blad_bazy', 'Nie udało się zapisać pozycji listy płac. Spróbuj ponownie.', SCIEZKA_BAZA);
  }
  return { ok: true, listaId, pozycji: wiersze.length, ostrzezenia: ostrzezeniaSum(listy, okres, wiersze.map((w) => String((w.wejscie as WejsciePlacy).umowaOd))) };
}

export async function zatwierdzListePlac(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  listaId: string,
): Promise<{ zatwierdzona: true; juzBylo: boolean }> {
  await wymagajWlaczonego();
  const { data, error } = await klient
    .from('kadry_listy_plac')
    .update({ status: 'zatwierdzona' })
    .eq('id', listaId)
    .eq('tenant_id', kontekst.tenantId)
    .eq('status', 'szkic')
    .select('id');
  if (error) {
    if (error.code === '23514') {
      // Komunikaty strażnika bazy są napisane dla klienta i mówią, co zrobić (przelicz szkic, zatwierdzaj po kolei).
      throw blad('zle_dane', `Nie zatwierdziliśmy listy płac: ${error.message}.`, 'Operator: powód w komunikacie strażnika (00303); zwykle wystarczy przeliczyć szkic i zatwierdzić go ponownie.');
    }
    throw blad('blad_bazy', 'Nie udało się zatwierdzić listy płac. Spróbuj ponownie.', SCIEZKA_BAZA);
  }
  if (Array.isArray(data) && data.length > 0) return { zatwierdzona: true, juzBylo: false };
  const istnieje = (await odczytaj(klient.from('kadry_listy_plac').select('id, status').eq('id', listaId).eq('tenant_id', kontekst.tenantId)))[0];
  if (!istnieje) throw blad('nie_znaleziono', 'Nie znaleźliśmy tej listy płac w Twojej firmie. Odśwież stronę i wybierz listę ponownie.', SCIEZKA_DANE);
  if (istnieje.status === 'zatwierdzona') return { zatwierdzona: true, juzBylo: true };
  throw blad('blad_bazy', 'Nie udało się zatwierdzić listy płac. Spróbuj ponownie.', SCIEZKA_BAZA);
}

export interface WejsciePotracenia {
  pracownikId: string;
  rodzaj: RodzajPotracenia;
  /** Miesięczna kwota w groszach, liczba całkowita dodatnia (I-1). */
  kwotaGr: number;
  /** RRRR-MM. */
  obowiazujeOd: string;
  /** RRRR-MM albo brak (bezterminowo). */
  obowiazujeDo?: string;
  /** Oznaczenie tytułu (np. numer sprawy), tylko w tabeli, nigdy w audycie. */
  tytul?: string;
}

export async function zapiszPotracenie(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejsciePotracenia,
): Promise<{ potracenieId: string }> {
  await wymagajWlaczonego();
  if (!Number.isSafeInteger(wejscie.kwotaGr) || wejscie.kwotaGr <= 0) {
    throw blad('zla_kwota', 'Kwota potrącenia musi być dodatnią liczbą całkowitą groszy. Popraw kwotę i zapisz ponownie.', SCIEZKA_DANE);
  }
  if (!RODZAJE.includes(wejscie.rodzaj)) {
    throw blad('zle_dane', 'Wybierz rodzaj potrącenia z listy: alimenty, egzekucja, zaliczka pieniężna albo kara porządkowa.', SCIEZKA_DANE);
  }
  if (!czyOkres(wejscie.obowiazujeOd) || (wejscie.obowiazujeDo !== undefined && (!czyOkres(wejscie.obowiazujeDo) || wejscie.obowiazujeDo < wejscie.obowiazujeOd))) {
    throw blad('zle_daty', 'Okres obowiązywania potrącenia wpisz jako rok i miesiąc; koniec nie może być przed początkiem. Popraw okres i zapisz ponownie.', SCIEZKA_DANE);
  }
  const potracenieId = randomUUID();
  const { error } = await klient.from('kadry_potracenia').insert({
    id: potracenieId,
    tenant_id: kontekst.tenantId,
    pracownik_id: wejscie.pracownikId,
    rodzaj: wejscie.rodzaj,
    kwota_gr: wejscie.kwotaGr,
    obowiazuje_od: wejscie.obowiazujeOd,
    obowiazuje_do: wejscie.obowiazujeDo ?? null,
    tytul: wejscie.tytul ?? null,
  });
  if (error) throw blad('blad_bazy', 'Nie udało się zapisać potrącenia. Sprawdź, czy pracownik jest w Twojej firmie, i spróbuj ponownie.', SCIEZKA_BAZA);
  return { potracenieId };
}

export async function zapiszUlgeDlaMlodych(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  pracownikId: string,
  ulga: boolean,
): Promise<void> {
  await wymagajWlaczonego();
  const { error } = await klient.from('kadry_pracownicy').update({ ulga_dla_mlodych: ulga }).eq('id', pracownikId).eq('tenant_id', kontekst.tenantId);
  if (error) throw blad('blad_bazy', 'Nie udało się zapisać oświadczenia o uldze dla młodych. Spróbuj ponownie.', SCIEZKA_BAZA);
}
