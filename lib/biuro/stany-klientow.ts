/**
 * Stany klientów biura dla „Dziś” i tablicy (Z-117), tylko serwer. Niczego nie zapisuje ani nie pamięta: 45 działalności
 * czyta się w 1,7 do 1,9 s (docs/budowa/postep/Z-117.md), a zadanie pozwala zapamiętywać dopiero powyżej 3 s.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { czytajDaneKlientow, czytajSprawdzoneMiesiecy, type DaneNaLiscie, type OdczytStarszych } from '@/lib/biuro/miesiac-klienta-dane';
import { stanFirmy } from '@/lib/biuro/stan-klienta';
import { NIEZNANY, type StanFirmy, type StanNaLiscie, type StanyKlientow, type StarszeSprawy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { sprawdzonaOdpowiedz } from '@/lib/biuro/wyjatki';

const blad = (e: unknown) => console.error('[biuro] stany klientów:', e instanceof Error ? e.message : e);

/** Klucze sprawdzone w miesiącu firmy; `null`: nie udało się ich odczytać. */
type Sprawdzone = ((firma: string, miesiac: string) => readonly string[]) | null;

/** Pyta tylko o firmy i miesiące, w których jest pozycja do obejrzenia. */
async function czytajSprawdzone(client: SupabaseClient, wiersze: readonly BiuroStanMiesiacaRow[], dane: readonly (DaneNaLiscie | null)[]): Promise<Sprawdzone> {
  const pozycje = wiersze.flatMap((w, i) => (dane[i]?.starsze.sprawy ?? []).flatMap((s) => (s.klucz === null ? [] : [{ firma: w.tenant_id, miesiac: s.miesiac }])));
  try {
    const zapisy = await czytajSprawdzoneMiesiecy(client, [...new Set(pozycje.map((p) => p.firma))], pozycje.map((p) => p.miesiac));
    const klucze = new Map(zapisy.map((z) => [`${z.tenant_id}:${z.miesiac.slice(0, 7)}`, z.sprawdzone_wyjatki]));
    return (firma, miesiac) => klucze.get(`${firma}:${miesiac}`) ?? [];
  } catch (e) {
    blad(e);
    return null;
  }
}

/** Bez odczytanego „Sprawdzone” nie wiadomo, czy pozycja jest otwarta, więc jej nie liczymy, a liczba jest niepełna. */
function policzStarsze(firma: string, { sprawy, niepelne }: OdczytStarszych, sprawdzone: Sprawdzone): StarszeSprawy {
  const pytania = sprawy.filter((s) => s.klucz === null);
  const pozycje = sprawy.filter((s) => s.klucz !== null);
  const otwarte = sprawdzone === null ? [] : pozycje.filter((s) => !sprawdzonaOdpowiedz(s.klucz!, sprawdzone(firma, s.miesiac)));
  return {
    pytania: pytania.length,
    doObejrzenia: otwarte.length,
    najstarszyMiesiac: [...pytania, ...otwarte].map((s) => s.miesiac).sort()[0] ?? null,
    niepelne: niepelne || (sprawdzone === null && pozycje.length > 0),
  };
}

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
  const dane = await czytajDaneKlientow(client, wiersze, miesiac, teraz).catch((e: unknown): (DaneNaLiscie | null)[] => {
    blad(e);
    return [];
  });
  const sprawdzone = await czytajSprawdzone(client, wiersze, dane);
  return Object.fromEntries(wiersze.map((w, i) => [w.tenant_id, albo<StanNaLiscie>(dane[i] ?? null, (d) => ({ ...stanFirmy(d, teraz), starsze: policzStarsze(w.tenant_id, d.starsze, sprawdzone) }), NIEZNANY)]));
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
