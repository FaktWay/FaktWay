/**
 * Profil podatkowy firmy (plan księgowości JDG, krok K2, D3 i D4).
 *
 * Wersje w `tax_profiles` (migracja 00166) po dacie `valid_from`; profil
 * na dany dzień to wersja z największym `valid_from` nie późniejszym niż ten
 * dzień. Status VAT NIE jest częścią profilu: zostaje w
 * `tenants.vat_exemption_basis`, bo czyta go KSeF.
 *
 * Schemat jest jeden dla kreatora i akcji serwerowej. Reguła „forma tylko
 * od 1 stycznia” jest tu (komunikat dla klienta) i w wyzwalaczu bazy (00166),
 * żeby nie dało się jej ominąć zapisem z pominięciem akcji.
 *
 * Stawka ryczałtu pozycji faktury: `invoice_line_items.ryczalt_rate`, gdy
 * klient ją ustawił, a bez niej stawka domyślna z wersji profilu z dnia
 * sprzedaży (`stawkaRyczaltuPozycji`). Ścieżki wystawiania faktury K2 nie
 * rusza: historia wersji daje ten sam wynik bez zapisu przy każdej fakturze.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { formatIsoDatePl } from '@/lib/format/iso-date';
import { isMissingColumnError } from '@/lib/invoices/business-start';
import { czyRachunekNrb } from '@/lib/ksiegowosc/mikrorachunek';
import { bezOdpowiedzi, MIESIAC_WIEKU, NIE_O_TYTULACH_W_BAZIE, ODPOWIEDZI, PYTANIE_O_WIEK, pytaniaUstawien, pytaOWiek, ZLY_MIESIAC_WIEKU, type Odpowiedz, type PoleZus } from '@/lib/ksiegowosc/skladki-pytania';

export const FORMY = ['ryczalt', 'skala', 'liniowy'] as const;
export type Forma = (typeof FORMY)[number];

export const ETAPY_ZUS = ['ulga_na_start', 'preferencyjny', 'maly_zus_plus', 'pelny', 'etat_obok'] as const;
export type EtapZus = (typeof ETAPY_ZUS)[number];

export const NAZWY_FORM: Readonly<Record<Forma, string>> = {
  ryczalt: 'Ryczałt od przychodów ewidencjonowanych',
  skala: 'Skala podatkowa',
  liniowy: 'Podatek liniowy 19 %',
};

export const NAZWY_ETAPOW_ZUS: Readonly<Record<EtapZus, string>> = {
  ulga_na_start: 'Ulga na start',
  preferencyjny: 'Składki preferencyjne',
  maly_zus_plus: 'Mały ZUS plus',
  pelny: 'Pełne składki',
  etat_obok: 'Etat obok działalności',
};

export const OPISY_ETAPOW_ZUS: Readonly<Record<EtapZus, string>> = {
  // To samo co `pierwszyDzienPoUldze` w zus.ts (R-0047-v2).
  ulga_na_start:
    'Bez składek społecznych: przy starcie 1. dnia miesiąca przez 6 miesięcy razem z nim, ' +
    'a w innym dniu przez resztę tego miesiąca i 6 następnych. Składka zdrowotna jest płatna.',
  preferencyjny: 'Składki społeczne od 30 % minimalnego wynagrodzenia, przez 24 miesiące po uldze na start.',
  maly_zus_plus: 'Składki społeczne od podstawy zależnej od dochodu z poprzedniego roku. Program ich nie liczy; składkę zdrowotną i podatek tak.',
  pelny: 'Składki społeczne od 60 % prognozowanego przeciętnego wynagrodzenia.',
  etat_obok:
    'Umowa o pracę co najmniej za minimalne wynagrodzenie, więc z działalności płaci się tylko składkę zdrowotną.',
};

/** Strona MF z pełną listą stawek ryczałtu (odczyt 5.11.2026). */
export const STAWKI_RYCZALTU_ZRODLO = 'https://podatki.gov.pl/podatki-firmowe/pit/stawki-i-limity/';

/**
 * Stawki domyślne do wyboru, w punktach bazowych (1200 = 12 %). Opisy to
 * skrót grup z podatki.gov.pl („Stawki i limity”, 15.12.2025), bez
 * podpowiadania, która pasuje: tę decyzję podejmuje klient (D4, D8).
 * 12,5 % nie jest stawką do wyboru: dotyczy nadwyżki ponad próg w grupie 8,5 %.
 */
export const STAWKI_RYCZALTU: readonly { pb: number; etykieta: string; opis: string }[] = [
  { pb: 1700, etykieta: '17 %', opis: 'Wolne zawody.' },
  {
    pb: 1500,
    etykieta: '15 %',
    opis: 'Niektóre usługi niematerialne, m.in. pośrednictwo w sprzedaży hurtowej, reklama, fotografia, usługi kulturalne i rozrywkowe.',
  },
  {
    pb: 1400,
    etykieta: '14 %',
    opis: 'Opieka zdrowotna, usługi architektoniczne i inżynierskie, badania i analizy techniczne, specjalistyczne projektowanie.',
  },
  {
    pb: 1200,
    etykieta: '12 %',
    opis: 'Niektóre usługi informatyczne, m.in. oprogramowanie, doradztwo w zakresie sprzętu, zarządzanie sieciami i systemami.',
  },
  { pb: 1000, etykieta: '10 %', opis: 'Kupno i sprzedaż nieruchomości na własny rachunek.' },
  {
    pb: 850,
    etykieta: '8,5 %',
    opis:
      'M.in. usługi bez innej stawki i edukacja. Przy najmie, zakwaterowaniu, wynajmie nieruchomości i B+R do 100 000 zł przychodu, od nadwyżki 12,5 %.',
  },
  { pb: 550, etykieta: '5,5 %', opis: 'M.in. działalność wytwórcza, roboty budowlane, przewóz ładunków powyżej 2 ton.' },
  { pb: 300, etykieta: '3 %', opis: 'M.in. handel i gastronomia (bez napojów powyżej 1,5 % alkoholu).' },
];

const STAWKI_PB = new Set(STAWKI_RYCZALTU.map((s) => s.pb));

const DZIEN = /^\d{4}-\d{2}-\d{2}$/;
/** Najwcześniejsza data wersji: parametry modułu zaczynają się od 2026 r. (CHECK w 00166). */
export const PROFIL_OD_MIN = '2026-01-01';

function czyDataKalendarzowa(wpis: string): boolean {
  if (!DZIEN.test(wpis)) return false;
  const [r, m, d] = wpis.split('-').map(Number);
  const data = new Date(Date.UTC(r!, m! - 1, d!));
  return data.getUTCFullYear() === r && data.getUTCMonth() === m! - 1 && data.getUTCDate() === d;
}

const data = z
  .string()
  .refine(czyDataKalendarzowa, { message: 'Data w formacie DD.MM.RRRR.' });

/** Wejście kreatora i akcji. `nrsZus` z kreatora może mieć spacje. */
export const profilSchema = z
  .object({
    validFrom: data.refine((v) => v >= PROFIL_OD_MIN, { message: 'Ustawienia działają od 1 stycznia 2026 r.' }),
    forma: z.enum(FORMY, { message: 'Brak formy opodatkowania.' }),
    stawkaDomyslna: z.number().int().nullable(),
    zusEtap: z.enum(ETAPY_ZUS, { message: 'Brak rodzaju składek ZUS.' }),
    zusOd: data.nullable(),
    chorobowe: z.boolean(),
    /** Odpowiedzi na pytania przy składkach (Z-099, Z-111, Z-150, `skladki-pytania.ts`); `null` to brak odpowiedzi. */
    inneOsoby: z.enum(ODPOWIEDZI).nullish(),
    wylaczenieUlg: z.enum(ODPOWIEDZI).nullish(),
    wyzszaPodstawa: z.enum(ODPOWIEDZI).nullish(),
    inneTytuly: z.enum(ODPOWIEDZI).nullish(),
    najnizszaPensja: z.enum(ODPOWIEDZI).nullish(),
    /** Miesiąc ukończenia 55 albo 60 lat (RRRR-MM) albo `nie_wiem` (Z-150). Bez płci i daty urodzenia. */
    miesiacWieku: z.string().refine((v) => v === 'nie_wiem' || MIESIAC_WIEKU.test(v), { message: ZLY_MIESIAC_WIEKU }).nullish(),
    /** Przychody 8,5 % z progiem (najem, dzierżawa, zakwaterowanie, B+R): ponad 100 tys. zł w roku 12,5 % (00168, K4). */
    najem: z.boolean().default(false),
    nrsZus: z
      .string()
      .nullable()
      .transform((v) => {
        const cyfry = v?.replace(/\s/g, '') ?? '';
        return cyfry === '' ? null : cyfry;
      }),
  })
  .superRefine((p, ctx) => {
    if (p.forma === 'ryczalt' && (p.stawkaDomyslna === null || !STAWKI_PB.has(p.stawkaDomyslna))) {
      ctx.addIssue({ code: 'custom', path: ['stawkaDomyslna'], message: 'Przy ryczałcie potrzebna jest stawka.' });
    }
    if (p.forma !== 'ryczalt' && p.stawkaDomyslna !== null) {
      ctx.addIssue({ code: 'custom', path: ['stawkaDomyslna'], message: 'Stawka dotyczy tylko ryczałtu.' });
    }
    if ((p.zusEtap === 'ulga_na_start' || p.zusEtap === 'preferencyjny') && p.zusOd === null) {
      ctx.addIssue({ code: 'custom', path: ['zusOd'], message: 'Ulga na start i składki preferencyjne biegną od daty, która jest potrzebna.' });
    }
    for (const pytanie of pytaniaUstawien(p.zusEtap, p.forma)) {
      if (!p[pytanie.pole]) ctx.addIssue({ code: 'custom', path: [pytanie.pole], message: bezOdpowiedzi(pytanie) });
    }
    if (pytaOWiek(p.zusEtap) && !p.miesiacWieku) ctx.addIssue({ code: 'custom', path: ['miesiacWieku'], message: bezOdpowiedzi(PYTANIE_O_WIEK) });
    if (p.najem && p.forma !== 'ryczalt') {
      ctx.addIssue({ code: 'custom', path: ['najem'], message: 'Próg najmu dotyczy tylko ryczałtu.' });
    }
    if (p.nrsZus !== null && !czyRachunekNrb(p.nrsZus)) {
      ctx.addIssue({ code: 'custom', path: ['nrsZus'], message: 'To nie jest poprawny numer rachunku (26 cyfr).' });
    }
  });

export type ProfilWejscie = z.input<typeof profilSchema>;
export type Profil = z.output<typeof profilSchema>;

/** Wejście akcji zapisu: profil plus potwierdzenie zakresu v1 (plan, D1 i „Poza v1”). */
export type ZapisProfiluWejscie = ProfilWejscie & { zakresV1?: boolean };

export const ZAKRES_V1_WSTEP = 'Moduł księgowości FaktWay liczy na razie tylko jednoosobową działalność, która:';
// Warunek o innych osobach zostaje obok pytania z Z-099: pytanie zatrzymuje tylko składki społeczne, a „tak” zaznacza też firma,
// która dziś nikogo nie zgłasza, ale miała co najmniej 10 ubezpieczonych.
export const ZAKRES_V1_WARUNKI = [
  'nie zgłasza do ZUS innych osób (pracowników, zleceniobiorców ani osób współpracujących),',
  'płaci zaliczki na podatek dochodowy albo ryczałt co miesiąc,',
  'jeśli jest czynnym podatnikiem VAT, rozlicza VAT co miesiąc (JPK_V7M),',
  'nie była w tym roku zawieszona.',
];
export const ZAKRES_V1_SKUTEK =
  'Jeśli Twoja firma nie spełnia któregoś z tych warunków, kwoty z modułu byłyby błędne. Nie zapisuj wtedy ustawień i rozlicz się z księgową. Pozostałe funkcje FaktWay (faktury, KSeF, eksporty) działają bez zmian.';
export const ZAKRES_V1_ETYKIETA = 'Moje rozliczenie mieści się w zakresie modułu';
export const ZAKRES_V1_ODMOWA =
  'Potwierdź, że Twoje rozliczenie mieści się w zakresie modułu. Jeśli nie, rozlicz się z księgową: moduł policzyłby błędne kwoty.';

export interface WersjaProfilu extends Profil {
  id: string;
  /** W bazie jest „nie” na wcześniejsze, węższe pytanie o inne tytuły (00297). `inneTytuly` to wtedy brak odpowiedzi, a pole służy tylko historii ustawień. */
  dawneNieOTytulach?: true;
}

/** Wiersz `tax_profiles` (lokalny typ do czasu typów z produkcji po 00166). */
interface WierszProfilu {
  id: string;
  valid_from: string;
  forma: Forma;
  stawka_domyslna: number | null;
  zus_etap: EtapZus;
  zus_od: string | null;
  chorobowe: boolean;
  nrs_zus: string | null;
  najem?: boolean | null;
  zus_inne_osoby?: Odpowiedz | null;
  zus_wylaczenie_ulg?: Odpowiedz | null;
  zus_wyzsza_podstawa?: Odpowiedz | null;
  zus_najnizsza_pensja?: Odpowiedz | null;
  zus_inne_tytuly?: Odpowiedz | typeof NIE_O_TYTULACH_W_BAZIE | null;
  zus_miesiac_wieku?: string | null;
}

export const KOLUMNY_PROFILU =
  'id, valid_from, forma, stawka_domyslna, zus_etap, zus_od, chorobowe, nrs_zus, najem, zus_inne_osoby, zus_wylaczenie_ulg, zus_wyzsza_podstawa, zus_najnizsza_pensja, zus_inne_tytuly, zus_miesiac_wieku';
/** Przed wgraniem 00294 nie ma odpowiedzi o innych tytułach i o wieku: odczyt bez nich, czyli „bez odpowiedzi”. */
const KOLUMNY_PROFILU_PRZED_00294 =
  'id, valid_from, forma, stawka_domyslna, zus_etap, zus_od, chorobowe, nrs_zus, najem, zus_inne_osoby, zus_wylaczenie_ulg, zus_wyzsza_podstawa, zus_najnizsza_pensja';
/** Przed wgraniem 00272 nie ma odpowiedzi o podstawie i o pensji: odczyt bez nich, czyli „bez odpowiedzi”. */
const KOLUMNY_PROFILU_PRZED_00272 =
  'id, valid_from, forma, stawka_domyslna, zus_etap, zus_od, chorobowe, nrs_zus, najem, zus_inne_osoby, zus_wylaczenie_ulg';
/** Przed wgraniem 00253 nie ma odpowiedzi przy składkach: odczyt bez nich, czyli „bez odpowiedzi”. */
const KOLUMNY_PROFILU_PRZED_00253 = 'id, valid_from, forma, stawka_domyslna, zus_etap, zus_od, chorobowe, nrs_zus, najem';
/** Przed wgraniem 00168 kolumny `najem` nie ma: odczyt bez niej, najem = false. */
const KOLUMNY_PROFILU_PRZED_00168 = 'id, valid_from, forma, stawka_domyslna, zus_etap, zus_od, chorobowe, nrs_zus';

/** Wersja z bazy ma zawsze odpowiedź albo jawny brak (`null`), nigdy pominięte pole (Z-099). */
export type WersjaZBazy = WersjaProfilu & Record<PoleZus, Odpowiedz | null> & { miesiacWieku: string | null };

export function zWiersza(w: WierszProfilu): WersjaZBazy {
  const tytuly = w.zus_inne_tytuly ?? null;
  return {
    id: w.id,
    validFrom: w.valid_from,
    forma: w.forma,
    stawkaDomyslna: w.stawka_domyslna,
    zusEtap: w.zus_etap,
    zusOd: w.zus_od,
    chorobowe: w.chorobowe,
    najem: w.najem === true,
    inneOsoby: w.zus_inne_osoby ?? null,
    wylaczenieUlg: w.zus_wylaczenie_ulg ?? null,
    wyzszaPodstawa: w.zus_wyzsza_podstawa ?? null,
    najnizszaPensja: w.zus_najnizsza_pensja ?? null,
    inneTytuly: tytuly === NIE_O_TYTULACH_W_BAZIE ? 'nie' : tytuly === 'nie' ? null : tytuly,
    ...(tytuly === 'nie' ? { dawneNieOTytulach: true as const } : {}),
    miesiacWieku: w.zus_miesiac_wieku ?? null,
    nrsZus: w.nrs_zus,
  };
}

export function doWiersza(tenantId: string, p: Profil) {
  // Pytanie, które nie stoi przy etapie i formie, nie ma odpowiedzi.
  const pytania = pytaniaUstawien(p.zusEtap, p.forma);
  const odpowiedz = (pole: PoleZus) => (pytania.some((q) => q.pole === pole) ? (p[pole] ?? null) : null);
  const tytuly = odpowiedz('inneTytuly');
  return {
    tenant_id: tenantId,
    valid_from: p.validFrom,
    forma: p.forma,
    stawka_domyslna: p.stawkaDomyslna,
    zus_etap: p.zusEtap,
    zus_od: p.zusOd,
    chorobowe: p.chorobowe,
    najem: p.najem,
    zus_inne_osoby: odpowiedz('inneOsoby'),
    zus_wylaczenie_ulg: odpowiedz('wylaczenieUlg'),
    zus_wyzsza_podstawa: odpowiedz('wyzszaPodstawa'),
    zus_najnizsza_pensja: odpowiedz('najnizszaPensja'),
    zus_inne_tytuly: tytuly === 'nie' ? NIE_O_TYTULACH_W_BAZIE : tytuly,
    zus_miesiac_wieku: pytaOWiek(p.zusEtap) ? (p.miesiacWieku ?? null) : null,
    nrs_zus: p.nrsZus,
  };
}

/** Wersja obowiązująca w dniu (RRRR-MM-DD); `null`, gdy żadna jeszcze nie działa. */
export function wersjaNa(wersje: readonly WersjaProfilu[], dzien: string): WersjaProfilu | null {
  let znaleziona: WersjaProfilu | null = null;
  for (const w of wersje) {
    if (w.validFrom <= dzien && (znaleziona === null || w.validFrom > znaleziona.validFrom)) znaleziona = w;
  }
  return znaleziona;
}

const PIERWSZY_STYCZNIA = /-01-01$/;

/**
 * Ta sama reguła co wyzwalacz 00166: wersja zmieniająca formę względem
 * sąsiedniej musi zaczynać się 1 stycznia. `null` = wolno zapisać; odmowa
 * mówi, od kiedy nowa forma może obowiązywać albo którą wersję poprawić.
 */
export function sprawdzZmianeFormy(wersje: readonly WersjaProfilu[], nowa: Partial<Profil> & Pick<Profil, 'validFrom' | 'forma'>): string | null {
  const inne = wersje.filter((w) => w.validFrom !== nowa.validFrom);
  const poprzednia = inne
    .filter((w) => w.validFrom < nowa.validFrom)
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom))[0];
  const nastepna = inne
    .filter((w) => w.validFrom > nowa.validFrom)
    .sort((a, b) => a.validFrom.localeCompare(b.validFrom))[0];

  if (poprzednia && poprzednia.forma !== nowa.forma && !PIERWSZY_STYCZNIA.test(nowa.validFrom)) {
    const odStycznia = `${Number(nowa.validFrom.slice(0, 4)) + 1}-01-01`;
    return (
      `Forma opodatkowania zmienia się tylko od 1 stycznia, więc ${NAZWY_FORM[nowa.forma].toLowerCase()} ` +
      `może obowiązywać od ${formatIsoDatePl(odStycznia)}. ` +
      `Jeśli forma od początku była inna, wystarczy poprawić wersję od ${formatIsoDatePl(poprzednia.validFrom)}.`
    );
  }
  if (nastepna && nastepna.forma !== nowa.forma && !PIERWSZY_STYCZNIA.test(nastepna.validFrom)) {
    const od = formatIsoDatePl(nastepna.validFrom);
    return (
      `Forma opodatkowania zmienia się tylko od 1 stycznia, a od ${od} obowiązuje ` +
      `${NAZWY_FORM[nastepna.forma].toLowerCase()}. ` +
      `Wcześniejsza wersja może mieć tę samą formę albo wersję od ${od} można poprawić.`
    );
  }
  return null;
}

/**
 * Domyślny początek pierwszej wersji: 1 stycznia bieżącego roku, a gdy
 * działalność ruszyła później w tym roku, dzień startu.
 */
export function domyslnyPoczatek(dzis: string, startDzialalnosci: string | null): string {
  const poczatekRoku = `${dzis.slice(0, 4)}-01-01`;
  const od = startDzialalnosci && startDzialalnosci > poczatekRoku ? startDzialalnosci : poczatekRoku;
  return od < PROFIL_OD_MIN ? PROFIL_OD_MIN : od;
}

/**
 * Stawka ryczałtu pozycji w punktach bazowych: ta zapisana na pozycji
 * (`invoice_line_items.ryczalt_rate`, NUMERIC w procentach), a bez niej
 * domyślna z wersji profilu z dnia sprzedaży. `null` poza ryczałtem.
 */
export function stawkaRyczaltuPozycji(
  stawkaPozycji: number | string | null,
  wersja: WersjaProfilu | null,
): number | null {
  if (wersja?.forma !== 'ryczalt') return null;
  if (stawkaPozycji !== null && stawkaPozycji !== '') {
    const procent = Number(stawkaPozycji);
    if (Number.isFinite(procent)) return Math.round(procent * 100);
  }
  return wersja.stawkaDomyslna;
}

/** Komunikat, gdy na dany dzień nie ma profilu (fail-closed, bez trybu rozkazującego). */
export function komunikatBrakuProfilu(dzien: string): string {
  const [r, m, d] = dzien.split('-');
  return (
    `Bez ustawień podatkowych na ${d}.${m}.${r} nie liczymy podatku ani składek. ` +
    'Ustawienia są w Księgowości, w zakładce „Ustawienia podatkowe”.'
  );
}

function czyBrakTabeli(kod: string | undefined): boolean {
  // Przed wgraniem 00166: Postgres 42P01, PostgREST PGRST205.
  return kod === '42P01' || kod === 'PGRST205';
}

/**
 * Wersje profilu firmy rosnąco po `valid_from`, klientem z sesji (RLS).
 * Przed wgraniem 00166 brak tabeli to „brak profilu”, a nie awaria; każdy
 * inny błąd rzuca.
 */
export async function czytajWersjeProfilu(client: SupabaseClient, tenantId: string): Promise<WersjaZBazy[]> {
  const czytaj = (kolumny: string) =>
    client.from('tax_profiles').select(kolumny).eq('tenant_id', tenantId).order('valid_from', { ascending: true });
  let { data: wiersze, error } = await czytaj(KOLUMNY_PROFILU);
  // Odczyt przed migracjami 00294, 00272 i 00253 (odpowiedzi) oraz 00168 (najem); zapis i tak ich wymaga (migracja przed wdrożeniem).
  for (const kolumny of [KOLUMNY_PROFILU_PRZED_00294, KOLUMNY_PROFILU_PRZED_00272, KOLUMNY_PROFILU_PRZED_00253, KOLUMNY_PROFILU_PRZED_00168]) {
    if (error && isMissingColumnError(error.code)) ({ data: wiersze, error } = await czytaj(kolumny));
  }
  if (error) {
    if (czyBrakTabeli(error.code)) return [];
    throw new Error(`Nie można odczytać ustawień podatkowych: ${error.message}`);
  }
  return ((wiersze ?? []) as unknown as WierszProfilu[]).map(zWiersza);
}
