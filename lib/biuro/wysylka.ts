/**
 * „Wyślij klientom” (Z-054): kto dostanie kwoty za miesiąc, kto nie i dlaczego,
 * a potem wysłanie i powiadomienia.
 *
 * Listę firm układa zawsze serwer z `biuro_stan_miesiaca`; przeglądarka oddaje tylko
 * miesiąc i skrót planu, który widziało biuro. O dostępie, zatwierdzeniu i jednym
 * wysłaniu wersji rozstrzyga i tak baza (`biuro_wyslij_kwoty`, 00245): firmy bierze
 * z `auth.uid()`, raz wysłana wersja zachowuje datę, a wpis w dzienniku powstaje tylko przy pierwszym wysłaniu.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { Widok } from '@/lib/biuro/adresy';
import { czyPoprawka, czytajWyslaneKwoty, wyslijKwotyKlientom, type BiuroKwotaRow, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacDoWysylki } from '@/lib/biuro/miesiac-klienta-dane';
import { czytajOsobyBiura, zWidoku } from '@/lib/biuro/osoby';
import { partiami } from '@/lib/biuro/partiami';
import { firmyBezPowiadomieniaOKwotach, firmyZKontemKlienta, powiadomOKwotach } from '@/lib/biuro/powiadomienia';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajKlientowBezDostepu, czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { sprzedazDoSprawdzenia } from '@/lib/biuro/wyjatki';
import { powodPonowienia } from '@/lib/biuro/zatwierdzenie';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { skrot, stabilnyJson } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { readAllByIdInList } from '@/lib/pagination/in-list';

export interface FirmaWysylki {
  tenantId: string;
  nazwa: string;
}

/** Firma, której kwoty idą teraz (Z-145). */
export interface DoWyslania extends FirmaWysylki {
  wersja: number;
  /** Zatwierdzone wiersze tej wersji: dokładnie to, co dostanie klient. */
  kwoty: BiuroKwotaRow[];
  /** Klient ma już inne kwoty za ten miesiąc (`czyPoprawka`). */
  poprawka: boolean;
  /** Ktoś spoza biura ma dostęp do firmy; bez tego kwot nikt nie zobaczy. */
  maKonto: boolean;
}

export interface PlanWysylki {
  miesiac: string;
  /** Zatwierdzone, aktualne i jeszcze niewysłane. */
  doWyslania: DoWyslania[];
  /** Kwoty już u klienta, ale powiadomienia o tej wersji nikt nie dostał. */
  bezPowiadomienia: FirmaWysylki[];
  /** Klienci z aktualnymi kwotami, w tym ci z `bezPowiadomienia`. */
  juzWyslane: number;
  pominieci: { powod: string; firmy: string[] }[];
  /** Klienci biura spoza listy zalogowanego (00257); `null`, gdy nie wiadomo. */
  bezDostepu: number | null;
  spolki: number;
}

/** Firma w oknie „Wyślij klientom”: co dostanie klient i czy to zobaczy. */
export interface PozycjaPodsumowania extends Pick<DoWyslania, 'nazwa' | 'poprawka' | 'maKonto'> {
  /** `poTerminie`: termin już minął; w jego dniu jeszcze nie. */
  skladki: { rodzaj: RodzajKwoty; kwotaGr: number; termin: string; poTerminie: boolean }[];
}

/** Plan dla przeglądarki: nazwy zamiast identyfikatorów i skrót do potwierdzenia. */
export interface Podsumowanie extends Pick<PlanWysylki, 'juzWyslane' | 'pominieci' | 'bezDostepu' | 'spolki'> {
  skrot: string;
  doWyslania: PozycjaPodsumowania[];
  bezPowiadomienia: string[];
}

export interface WynikWyslania {
  /** Wszystkie wysłane, także te z `bezKonta` i `bezPowiadomienia`. */
  wyslane: FirmaWysylki[];
  /** Kwoty są wysłane, ale po stronie klienta nikt nie ma konta, więc nikt ich nie zobaczy. */
  bezKonta: FirmaWysylki[];
  /** Między podsumowaniem a wysłaniem coś się zmieniło; kwoty tych firm nie poszły. */
  niewyslane: { nazwa: string; powod: string }[];
  /** Kwoty są u klienta, a powiadomienie się nie zapisało. */
  bezPowiadomienia: FirmaWysylki[];
  /** Ile zaległych powiadomień udało się teraz wysłać. */
  ponowione: number;
}

export const NIEZATWIERDZONY = 'Miesiąc nie jest zatwierdzony.';
export const BRAK_DOSTEPU = 'Nie masz już dostępu do tej firmy.';
export const DO_OBEJRZENIA = 'Po zatwierdzeniu doszła faktura sprzedaży do sprawdzenia, od której może zależeć składka. Obejrzyj ją na stronie klienta.';
const ZMIENIONE_ZATWIERDZENIE = 'Zatwierdzenie zmieniło się tuż przed wysłaniem. Sprawdź miesiąc na stronie klienta.';
export const NIE_SPRAWDZONO = 'Nie udało się sprawdzić, czy zatwierdzone kwoty są aktualne. Spróbuj ponownie za chwilę.';
export const NIE_WIADOMO_CO_MA = 'Nie udało się sprawdzić, jakie kwoty klient dostał wcześniej. Spróbuj ponownie za chwilę.';

type Ocena = { powod: string } | { kwoty: BiuroKwotaRow[]; wersja: number; wyslana: boolean };

/**
 * Ta sama reguła aktualności co na stronie klienta (`powodPonowienia`: kwoty, terminy i biuro), także dla kwot już wysłanych.
 * Faktura odrzucona przez KSeF nie zmienia policzonej kwoty, a przy zdrowotnej z programu blokuje zatwierdzenie, więc blokuje też wysłanie.
 */
async function ocen(w: BiuroStanMiesiacaRow, miesiac: string): Promise<Ocena> {
  if (w.zatwierdzono_o === null) return { powod: NIEZATWIERDZONY };
  const odczyt = await czytajMiesiacDoWysylki(w.tenant_id, miesiac);
  if (!odczyt.ok) return { powod: odczyt.powod === 'brak_dostepu' ? BRAK_DOSTEPU : NIE_SPRAWDZONO };
  const { zatwierdzone, sprzedaz } = odczyt.dane;
  // `powodPonowienia` nie odróżnia awarii odczytu od braku zatwierdzenia, więc obie rozstrzygamy przed nim.
  if (!zatwierdzone.ok) return { powod: NIE_SPRAWDZONO };
  if (zatwierdzone.dane === null) return { powod: NIEZATWIERDZONY };
  const [pierwsza] = zatwierdzone.dane.kwoty;
  const wyslana = pierwsza !== undefined && pierwsza.wyslano_o !== null;
  const powod = powodPonowienia(odczyt.dane) ?? (!sprzedaz.ok ? sprzedaz.komunikat : sprzedazDoSprawdzenia(odczyt.dane).length > 0 ? DO_OBEJRZENIA : null);
  if (powod !== null || pierwsza === undefined) {
    return { powod: `${powod ?? NIEZATWIERDZONY}${wyslana ? ' Klient widzi kwoty wysłane wcześniej.' : ''}` };
  }
  return { kwoty: zatwierdzone.dane.kwoty, wersja: pierwsza.wersja, wyslana };
}

/**
 * Klient z sesji. `null`: nie udało się odczytać listy klientów, powiadomień albo tego, kto ma konto.
 * `tylko`: jedna firma, ze swojej strony (Z-144). Zawęża tę samą listę z bazy, więc firmy spoza niej nie doda.
 * `widok` „moi” (Z-180): bez klientów, których prowadzi ktoś inny. Gdy nie wiadomo, kto kogo prowadzi, planu nie ma.
 */
export async function ulozPlan(client: SupabaseClient, miesiac: string, tylko?: string, widok?: Widok): Promise<PlanWysylki | null> {
  const rpc = client as unknown as KlientRpc;
  const [stan, bezDostepu, osoby] = await Promise.all([czytajStanMiesiaca(rpc, miesiac), tylko === undefined ? czytajKlientowBezDostepu(rpc) : 0, widok === 'moi' ? czytajOsobyBiura(rpc) : []]);
  if (!stan.ok || osoby === null) return null;
  const wiersze = tylko === undefined ? zWidoku(stan.wiersze, osoby, widok ?? null) : stan.wiersze.filter((w) => w.tenant_id === tylko);
  // Spółce kwot się nie wysyła: składek właściciela dla niej nie liczymy.
  const dzialalnosci = wiersze.filter((w) => w.rodzaj === 'dzialalnosc');
  const oceny = await partiami(dzialalnosci, async (w) => {
    const ocena = await ocen(w, miesiac);
    // Przy kwotach już wysłanych „poprawka” jest potrzebna dopiero w powiadomieniu.
    const poprawka = 'powod' in ocena || ocena.wyslana ? false : await czyPoprawka(client, ocena.kwoty);
    return { firma: { tenantId: w.tenant_id, nazwa: w.nazwa }, poprawka, ocena: poprawka === null ? { powod: NIE_WIADOMO_CO_MA } : ocena };
  });

  const doWyslania: Omit<DoWyslania, 'maKonto'>[] = [];
  const pominieci = new Map<string, string[]>();
  if (tylko !== undefined && wiersze.length === 0) pominieci.set(BRAK_DOSTEPU, ['Ten klient']);
  const wyslane: (FirmaWysylki & { wersja: number })[] = [];
  for (const { firma, ocena, poprawka } of oceny) {
    if ('powod' in ocena) pominieci.set(ocena.powod, [...(pominieci.get(ocena.powod) ?? []), firma.nazwa]);
    else if (ocena.wyslana) wyslane.push({ ...firma, wersja: ocena.wersja });
    else doWyslania.push({ ...firma, wersja: ocena.wersja, kwoty: ocena.kwoty, poprawka: poprawka === true });
  }
  // Zaległe powiadomienie tylko o kwotach aktualnych: o nieaktualnych klient dostanie je z poprawioną wersją.
  let bez: Set<string>;
  let zKontem: Set<string>;
  try {
    [bez, zKontem] = await Promise.all([
      firmyBezPowiadomieniaOKwotach(miesiac, new Map(wyslane.map((f) => [f.tenantId, f.wersja]))),
      firmyZKontemKlienta(doWyslania.map((f) => f.tenantId)),
    ]);
  } catch (e) {
    console.error('[biuro] konta i powiadomienia klientów:', e instanceof Error ? e.message : e);
    return null;
  }
  return {
    miesiac,
    doWyslania: doWyslania.map((f) => ({ ...f, maKonto: zKontem.has(f.tenantId) })),
    bezPowiadomienia: wyslane.filter((f) => bez.has(f.tenantId)).map(({ tenantId, nazwa }) => ({ tenantId, nazwa })),
    juzWyslane: wyslane.length,
    pominieci: [...pominieci].map(([powod, firmy]) => ({ powod, firmy })),
    bezDostepu,
    spolki: wiersze.length - dzialalnosci.length,
  };
}

/**
 * Czy żadnej firmy z planu „Moi” nie prowadzi już ktoś inny (Z-180). Plan układa się kilka sekund, a w tym czasie
 * ktoś mógł wziąć klienta. Nieudany odczyt to też „nie”.
 */
export async function nadalWWidoku(client: SupabaseClient, plan: PlanWysylki, widok: Widok | undefined): Promise<boolean> {
  if (widok !== 'moi') return true;
  const osoby = await czytajOsobyBiura(client as unknown as KlientRpc);
  const firmy = [...plan.doWyslania, ...plan.bezPowiadomienia].map((f) => ({ tenant_id: f.tenantId }));
  return osoby !== null && zWidoku(firmy, osoby, widok).length === firmy.length;
}

/** Skrót firm i wersji do wysłania: biuro potwierdza dokładnie to, co widziało. */
export function skrotPlanu({ miesiac, doWyslania }: Pick<PlanWysylki, 'miesiac' | 'doWyslania'>): string {
  return skrot(stabilnyJson({ miesiac, firmy: doWyslania.map((f) => `${f.tenantId}:${f.wersja}`).sort() }));
}

export function podsumowanie(plan: PlanWysylki): Podsumowanie {
  const { juzWyslane, pominieci, bezDostepu, spolki } = plan;
  const dzis = todayInWarsaw();
  const doWyslania = plan.doWyslania.map(({ nazwa, poprawka, maKonto, kwoty }) => ({
    nazwa, poprawka, maKonto,
    skladki: kwoty.map((k) => ({ rodzaj: k.rodzaj, kwotaGr: k.kwota_gr, termin: k.termin, poTerminie: dzis > k.termin })),
  }));
  return { skrot: skrotPlanu(plan), doWyslania, bezPowiadomienia: plan.bezPowiadomienia.map((f) => f.nazwa), juzWyslane, pominieci, bezDostepu, spolki };
}

/**
 * Czy firmy z planu mają nadal te same ostatnie wersje. Plan dużego biura układa się kilka sekund i ktoś mógł w tym czasie
 * zatwierdzić poprawkę, a baza wysyła zawsze ostatnią wersję. Błąd odczytu rzuca.
 */
export async function wersjeBezZmian(client: SupabaseClient, { miesiac, doWyslania }: PlanWysylki): Promise<boolean> {
  const wiersze = await readAllByIdInList<{ id: string; tenant_id: string; wersja: number }>('wersje kwot', doWyslania.map((f) => f.tenantId), (firmy, afterId, limit) => {
    let q = client.from('biuro_kwoty').select('id, tenant_id, wersja').eq('miesiac', `${miesiac}-01`).in('tenant_id', firmy);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return doWyslania.every((f) => Math.max(0, ...wiersze.filter((w) => w.tenant_id === f.tenantId).map((w) => w.wersja)) === f.wersja);
}

/**
 * Wysyła kwoty firm z planu i zawiadamia ich klientów. `null`: baza nie potwierdziła wysłania.
 *
 * Ponowienie jest bezpieczne po każdym kroku: wysłanej wersji baza nie wysyła drugi raz, a powiadomienie
 * ma klucz z numerem wersji. Praca urwana po wysłaniu zostawia firmę w `bezPowiadomienia` następnego planu.
 * Między `wersjeBezZmian` a wysłaniem zostaje ułamek sekundy: wersja zatwierdzona wtedy przez to biuro
 * wyjdzie zamiast poprzedniej, więc numer do powiadomienia czytamy dopiero po wysłaniu.
 */
export async function wyslijWedlugPlanu(client: SupabaseClient, { miesiac, doWyslania, bezPowiadomienia }: PlanWysylki): Promise<WynikWyslania | null> {
  const wynik = await wyslijKwotyKlientom(client, doWyslania.map((f) => f.tenantId), miesiac);
  if (!wynik.ok) return null;
  const wyslane: FirmaWysylki[] = [];
  const niewyslane: WynikWyslania['niewyslane'] = [];
  for (const { tenantId, nazwa } of doWyslania) {
    const stan = wynik.wyniki.get(tenantId.toLowerCase());
    // Także wersja, którą chwilę wcześniej wysłało drugie kliknięcie: klient ma ją raz.
    if (stan === 'wyslano') wyslane.push({ tenantId, nazwa });
    else niewyslane.push({ nazwa, powod: stan === 'brak_dostepu' ? BRAK_DOSTEPU : ZMIENIONE_ZATWIERDZENIE });
  }

  const bezKonta = new Set(doWyslania.filter((f) => !f.maKonto).map((f) => f.tenantId));
  const zawiadom = async (firma: FirmaWysylki) => {
    const wyslaneKwoty = await czytajWyslaneKwoty(client, firma.tenantId, miesiac);
    const kwoty = wyslaneKwoty.ok ? wyslaneKwoty.kwoty : [];
    const poprawka = await czyPoprawka(client, kwoty);
    // Bez pewności, czy to poprawka, wpisu nie ma: zostaje zaległy, a nie z nieprawdziwym tekstem.
    const wynik = kwoty[0] === undefined || poprawka === null ? null : await powiadomOKwotach(firma.tenantId, miesiac, kwoty[0].wersja, poprawka);
    const zapisane = wynik?.status === 'zapisane' ? wynik : null;
    // Firma bez konta nie ma komu ponawiać, także gdy zapis padł. Kto dołączył po ułożeniu planu, dostał wpis (`nowe`) i już się tu nie liczy.
    // Zero nowych wpisów przy koncie klienta znaczy, że ten sam wpis dodało drugie kliknięcie.
    const nikt = bezKonta.has(firma.tenantId) && !zapisane?.nowe;
    return { firma, ok: nikt || zapisane !== null, bezKonta: nikt };
  };
  const nowe = await partiami(wyslane, zawiadom);
  const zalegle = await partiami(bezPowiadomienia, zawiadom);
  return {
    wyslane,
    niewyslane,
    bezKonta: nowe.filter((z) => z.bezKonta).map((z) => z.firma),
    bezPowiadomienia: [...nowe, ...zalegle].filter((z) => !z.ok).map((z) => z.firma),
    ponowione: zalegle.filter((z) => z.ok).length,
  };
}
