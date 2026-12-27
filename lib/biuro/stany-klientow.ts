/**
 * Stany klientów biura dla „Dziś” i tablicy (Z-117), tylko serwer. Niczego nie zapisuje ani nie pamięta: 45 działalności
 * czyta się w 1,7 do 1,9 s (docs/budowa/postep/Z-117.md), a zadanie pozwala zapamiętywać dopiero powyżej 3 s.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { dokumentyInneNizZatwierdzone } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import {
  czytajDaneKlientow, czytajPowiazania, czytajZapisyStarszych, czytajZdrowotneBiura, type DaneNaLiscie, type StarszaSprawa, type ZapisStarszego,
} from '@/lib/biuro/miesiac-klienta-dane';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import { NIEZNANY, prowadziBiuro, type StanFirmy, type StanNaLiscie, type StanyKlientow, type StarszeSprawy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { PROGI, sprawdzonaPozycja } from '@/lib/biuro/wyjatki';
import { shiftMonth } from '@/lib/expenses/month';

const blad = (e: unknown) => console.error('[biuro] stany klientów:', e instanceof Error ? e.message : e);
const alboNull = <T>(odczyt: Promise<T>): Promise<T | null> => odczyt.catch((e: unknown) => (blad(e), null));

// ─── Starsze miesiące ───────────────────────────────────────────

const klucz = (firma: string, miesiac: string) => `${firma}:${miesiac.slice(0, 7)}`;

/** Co biuro zapisało w starszych miesiącach wszystkich firm. `null` w każdej części: nie udało się jej odczytać. */
interface ZapisyBiura {
  /** Miesiące, których koszty czyta już stan firmy, od najnowszego. */
  miesiace: readonly string[];
  zapisy: ReadonlyMap<string, ZapisStarszego> | null;
  zdrowotneBiura: ReadonlySet<string> | null;
  powiazania: ReadonlyMap<string, string> | null;
}

/** Trzy odczyty na całą listę, bez względu na liczbę firm, obok odczytów firm, więc „Dziś” na nie nie czeka. */
async function czytajZapisyBiura(client: SupabaseClient, firmy: readonly string[], miesiac: string): Promise<ZapisyBiura> {
  const miesiace = Array.from({ length: PROGI.miesiaceHistorii }, (_, i) => shiftMonth(miesiac, -i - 1));
  const [zapisy, zdrowotne, powiazania] = await Promise.all([
    alboNull(czytajZapisyStarszych(client, firmy, miesiace)),
    alboNull(czytajZdrowotneBiura(client, firmy, miesiace)),
    alboNull(czytajPowiazania(client, firmy)),
  ]);
  return {
    miesiace,
    zapisy: zapisy && poMiesiacu(zapisy),
    zdrowotneBiura: zdrowotne && new Set(zdrowotne.map((k) => klucz(k.tenant_id, k.miesiac))),
    powiazania: powiazania && new Map(powiazania.map((p) => [p.tenant_id, p.created_at])),
  };
}

const poMiesiacu = (zapisy: readonly ZapisStarszego[]) => new Map(zapisy.map((z) => [klucz(z.tenant_id, z.miesiac), z]));

/** Pytanie bez odpowiedzi i koszt z otwartą kartą mogą być z miesiąca sprzed historii kosztów. Dopiero wtedy jest czwarty odczyt. */
async function zDawnymi(client: SupabaseClient, biuro: ZapisyBiura, wiersze: readonly BiuroStanMiesiacaRow[], dane: readonly (DaneNaLiscie | null)[]): Promise<ZapisyBiura> {
  const dawne = wiersze.flatMap((w, i) =>
    (dane[i]?.starsze.sprawy ?? []).flatMap((s) => (s.klucz === null || biuro.miesiace.includes(s.miesiac) ? [] : [{ firma: w.tenant_id, miesiac: s.miesiac }])),
  );
  if (biuro.zapisy === null || dawne.length === 0) return biuro;
  const zapisy = await alboNull(czytajZapisyStarszych(client, [...new Set(dawne.map((d) => d.firma))], dawne.map((d) => d.miesiac)));
  return { ...biuro, zapisy: zapisy && new Map([...biuro.zapisy, ...poMiesiacu(zapisy)]) };
}

/** Czy pozycja jest jeszcze otwarta; `null`: nie wiadomo, bo nie odczytano „Sprawdzone” albo dnia, od którego biuro prowadzi firmę. */
function otwarta(firma: string, s: StarszaSprawa, { zapisy, powiazania }: ZapisyBiura): boolean | null {
  if (s.klucz === null) return true;
  if (zapisy === null) return null;
  const zapis = zapisy.get(klucz(firma, s.miesiac)) ?? null;
  if (sprawdzonaPozycja({ klucz: s.klucz, doOpisania: s.doOpisania }, zapis?.sprawdzone_wyjatki ?? [])) return false;
  if (!s.bezPytania) return true;
  const powiazanoO = powiazania?.get(firma);
  if (powiazanoO !== undefined) return prowadziBiuro(s.miesiac, powiazanoO, zapis);
  return zapis?.zatwierdzono_o || zapis?.dokumenty_komplet_o ? true : null;
}

/**
 * Czy w zatwierdzonym miesiącu działalności zmieniły się potem dokumenty (Z-149); `null`: nie wiadomo. Tylko przy zdrowotnej z programu
 * biura: gdy liczy ją program, „Dziś” nie przelicza kwot dawnych miesięcy. Sprzedaż mamy tylko z poprzedniego miesiąca.
 * Starszej nie czytamy celowo (opis Z-174), więc jej brak to nie awaria: „co najmniej” stałoby wtedy zawsze i nic by nie mówiło.
 */
function doPonownego(firma: string, miesiac: string, { rodzaj, koszty, starsze }: DaneNaLiscie, { miesiace, zapisy, zdrowotneBiura }: ZapisyBiura): boolean | null {
  if (rodzaj === 'spolka') return false;
  if (zapisy === null) return null;
  const zapis = zapisy.get(klucz(firma, miesiac));
  if (!zapis?.zatwierdzono_o) return false;
  if (zdrowotneBiura === null) return null;
  if (!zdrowotneBiura.has(klucz(firma, miesiac))) return false;
  if (!koszty.ok) return null;
  const zMiesiaca = koszty.dane.historia.filter((k) => k.dataWystawienia.slice(0, 7) === miesiac);
  const poprzedni = miesiac === miesiace[0];
  if (dokumentyInneNizZatwierdzone(zMiesiaca, poprzedni ? starsze.fakturyPoprzedniego : null, zapis.zatwierdzone_dokumenty, zapis.zatwierdzono_o)) return true;
  return poprzedni && starsze.fakturyPoprzedniego === null ? null : false;
}

/** Czego nie wiadomo, tego nie liczymy, a liczba jest wtedy niepełna. */
function policzStarsze(firma: string, dane: DaneNaLiscie, biuro: ZapisyBiura): StarszeSprawy {
  const sprawy = dane.starsze.sprawy.map((s) => ({ ...s, otwarta: otwarta(firma, s, biuro) }));
  const otwarte = sprawy.filter((s) => s.otwarta);
  // Jedna sprawa na miesiąc, i tylko gdy z tego miesiąca nic innego się nie liczy: po kliknięciu biuro i tak otwiera ten sam miesiąc.
  const miesiace = biuro.miesiace.filter((m) => !otwarte.some((s) => s.miesiac === m)).map((miesiac) => ({ miesiac, zmienione: doPonownego(firma, miesiac, dane, biuro) }));
  const zmienione = miesiace.filter((m) => m.zmienione);
  const pytania = otwarte.filter((s) => s.klucz === null).length;
  return {
    pytania,
    doObejrzenia: otwarte.length - pytania,
    doPonownego: zmienione.length,
    najstarszyMiesiac: [...otwarte, ...zmienione].map((s) => s.miesiac).sort()[0] ?? null,
    niepelne: dane.starsze.niepelne || sprawy.some((s) => s.otwarta === null) || miesiace.some((m) => m.zmienione === null),
  };
}

// ─── Stany ──────────────────────────────────────────────────────

function albo<T>(dane: DaneNaLiscie | null, policz: (dane: DaneNaLiscie) => T, nieznany: T): T {
  if (dane === null) return nieznany;
  try {
    return policz(dane);
  } catch (e) {
    blad(e);
    return nieznany;
  }
}

/**
 * Klient z sesji i wiersze z `czytajStanMiesiaca`. Obietnica nigdy się nie odrzuca, bo strona oddaje ją
 * przeglądarce przed wynikiem: firma, której nie udało się odczytać, ma stan `nieznany`, a pozostałe swój.
 */
export async function czytajStanyKlientow(client: SupabaseClient, wiersze: readonly BiuroStanMiesiacaRow[], miesiac: string, teraz: Date): Promise<StanyKlientow> {
  if (wiersze.length === 0) return {};
  const [dane, zapisy] = await Promise.all([
    czytajDaneKlientow(client, wiersze, miesiac, teraz).catch((e: unknown): (DaneNaLiscie | null)[] => {
      blad(e);
      return [];
    }),
    czytajZapisyBiura(client, wiersze.map((w) => w.tenant_id), miesiac),
  ]);
  const biuro = await zDawnymi(client, zapisy, wiersze, dane);
  return Object.fromEntries(wiersze.map((w, i) => [w.tenant_id, albo<StanNaLiscie>(dane[i] ?? null, (d) => ({ ...stanFirmy(d, teraz), starsze: policzStarsze(w.tenant_id, d, biuro) }), NIEZNANY)]));
}

export interface NastepnyGotowy {
  /** `null`: nie ma dokąd iść. */
  tenantId: string | null;
  /** Ilu działalności nie udało się po drodze sprawdzić. */
  niesprawdzone: number;
}

/**
 * Następna działalność, której miesiąc można zatwierdzić (Z-173): w kolejności listy, od firmy `po` w dół i dalej od początku,
 * bez niej samej. Stan liczy ten sam kod co lista, po kilka firm naraz i tylko do pierwszej gotowej. Niczego nie zapisuje.
 */
export async function nastepnyGotowy(client: SupabaseClient, wiersze: readonly BiuroStanMiesiacaRow[], miesiac: string, teraz: Date, po: unknown): Promise<NastepnyGotowy> {
  const nr = wiersze.findIndex((w) => w.tenant_id === po);
  const kolejka = [...wiersze.slice(nr + 1), ...wiersze.slice(0, Math.max(nr, 0))].filter((w) => w.rodzaj === 'dzialalnosc');
  const stan = (dane: DaneNaLiscie | null) => albo<StanFirmy>(dane, (d) => stanFirmy(d, teraz), NIEZNANY).stan;
  try {
    const stany = (await czytajDaneKlientow(client, kolejka, miesiac, teraz, (partia) => partia.some((d) => stan(d) === 'gotowy'))).map(stan);
    return { tenantId: kolejka[stany.indexOf('gotowy')]?.tenant_id ?? null, niesprawdzone: stany.filter((s) => s === 'nieznany').length };
  } catch (e) {
    blad(e);
    return { tenantId: null, niesprawdzone: kolejka.length };
  }
}
