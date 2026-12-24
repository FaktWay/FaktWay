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

import { czytajWyslaneKwoty, wyslijKwotyKlientom } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacDoWysylki } from '@/lib/biuro/miesiac-klienta-dane';
import { firmyBezPowiadomieniaOKwotach, powiadomOKwotach } from '@/lib/biuro/powiadomienia';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajKlientowBezDostepu, czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { sprzedazDoSprawdzenia } from '@/lib/biuro/wyjatki';
import { powodPonowienia } from '@/lib/biuro/zatwierdzenie';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { skrot, stabilnyJson } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { readAllByIdInList } from '@/lib/pagination/in-list';

export interface FirmaWysylki {
  tenantId: string;
  nazwa: string;
}

export interface PlanWysylki {
  miesiac: string;
  /** Zatwierdzone, aktualne i jeszcze niewysłane. */
  doWyslania: (FirmaWysylki & { wersja: number })[];
  /** Kwoty już u klienta, ale powiadomienia o tej wersji nikt nie dostał. */
  bezPowiadomienia: FirmaWysylki[];
  /** Klienci z aktualnymi kwotami, w tym ci z `bezPowiadomienia`. */
  juzWyslane: number;
  pominieci: { powod: string; firmy: string[] }[];
  /** Klienci biura spoza listy zalogowanego (00257); `null`, gdy nie wiadomo. */
  bezDostepu: number | null;
  spolki: number;
}

/** Plan dla przeglądarki: nazwy zamiast identyfikatorów i skrót do potwierdzenia. */
export interface Podsumowanie extends Pick<PlanWysylki, 'juzWyslane' | 'pominieci' | 'bezDostepu' | 'spolki'> {
  skrot: string;
  doWyslania: string[];
  bezPowiadomienia: string[];
}

export interface WynikWyslania {
  wyslane: FirmaWysylki[];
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

/** Tyle firm czytamy naraz: jedna firma to kilkanaście zapytań do bazy. */
const NARAZ = 5;

async function partiami<T, W>(lista: readonly T[], praca: (element: T) => Promise<W>): Promise<W[]> {
  const wyniki: W[] = [];
  for (let i = 0; i < lista.length; i += NARAZ) wyniki.push(...(await Promise.all(lista.slice(i, i + NARAZ).map(praca))));
  return wyniki;
}

type Ocena = { powod: string } | { wersja: number; wyslana: boolean };

/**
 * Ta sama reguła aktualności co na stronie klienta (`powodPonowienia`: kwoty, terminy i biuro), także dla kwot już wysłanych.
 * Faktura odrzucona przez KSeF i korekta bez przyczyny nie zmieniają policzonej kwoty, a blokują zatwierdzenie, więc blokują też wysłanie.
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
  return { wersja: pierwsza.wersja, wyslana };
}

/** Klient z sesji. `null`: listy klientów albo powiadomień nie udało się odczytać. */
export async function ulozPlan(client: SupabaseClient, miesiac: string): Promise<PlanWysylki | null> {
  const rpc = client as unknown as KlientRpc;
  const [stan, bezDostepu] = await Promise.all([czytajStanMiesiaca(rpc, miesiac), czytajKlientowBezDostepu(rpc)]);
  if (!stan.ok) return null;
  // Spółce kwot się nie wysyła: składek właściciela dla niej nie liczymy.
  const dzialalnosci = stan.wiersze.filter((w) => w.rodzaj === 'dzialalnosc');
  const oceny = await partiami(dzialalnosci, async (w) => ({ firma: { tenantId: w.tenant_id, nazwa: w.nazwa }, ocena: await ocen(w, miesiac) }));

  const doWyslania: PlanWysylki['doWyslania'] = [];
  const pominieci = new Map<string, string[]>();
  const wyslane: PlanWysylki['doWyslania'] = [];
  for (const { firma, ocena } of oceny) {
    if ('powod' in ocena) pominieci.set(ocena.powod, [...(pominieci.get(ocena.powod) ?? []), firma.nazwa]);
    else (ocena.wyslana ? wyslane : doWyslania).push({ ...firma, wersja: ocena.wersja });
  }
  // Zaległe powiadomienie tylko o kwotach aktualnych: o nieaktualnych klient dostanie je z poprawioną wersją.
  let bez: Set<string>;
  try {
    bez = await firmyBezPowiadomieniaOKwotach(miesiac, new Map(wyslane.map((f) => [f.tenantId, f.wersja])));
  } catch (e) {
    console.error('[biuro] powiadomienia o kwotach:', e instanceof Error ? e.message : e);
    return null;
  }
  return {
    miesiac,
    doWyslania,
    bezPowiadomienia: wyslane.filter((f) => bez.has(f.tenantId)).map(({ tenantId, nazwa }) => ({ tenantId, nazwa })),
    juzWyslane: wyslane.length,
    pominieci: [...pominieci].map(([powod, firmy]) => ({ powod, firmy })),
    bezDostepu,
    spolki: stan.wiersze.length - dzialalnosci.length,
  };
}

/** Skrót firm i wersji do wysłania: biuro potwierdza dokładnie to, co widziało. */
export function skrotPlanu({ miesiac, doWyslania }: Pick<PlanWysylki, 'miesiac' | 'doWyslania'>): string {
  return skrot(stabilnyJson({ miesiac, firmy: doWyslania.map((f) => `${f.tenantId}:${f.wersja}`).sort() }));
}

export function podsumowanie(plan: PlanWysylki): Podsumowanie {
  const { juzWyslane, pominieci, bezDostepu, spolki } = plan;
  const nazwy = (firmy: readonly FirmaWysylki[]) => firmy.map((f) => f.nazwa);
  return { skrot: skrotPlanu(plan), doWyslania: nazwy(plan.doWyslania), bezPowiadomienia: nazwy(plan.bezPowiadomienia), juzWyslane, pominieci, bezDostepu, spolki };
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

  const zawiadom = async (firma: FirmaWysylki) => {
    const kwoty = await czytajWyslaneKwoty(client, firma.tenantId, miesiac);
    const wersja = kwoty.ok ? kwoty.kwoty[0]?.wersja : undefined;
    return { firma, ok: wersja !== undefined && (await powiadomOKwotach(firma.tenantId, miesiac, wersja)).status === 'zapisane' };
  };
  const nowe = await partiami(wyslane, zawiadom);
  const zalegle = await partiami(bezPowiadomienia, zawiadom);
  return {
    wyslane,
    niewyslane,
    bezPowiadomienia: [...nowe, ...zalegle].filter((z) => !z.ok).map((z) => z.firma),
    ponowione: zalegle.filter((z) => z.ok).length,
  };
}
