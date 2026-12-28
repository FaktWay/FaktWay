/**
 * Paczka miesiąca biura od strony ekranu (Z-181): kto do niej wejdzie, stan zlecenia i odczyty klientem z sesji.
 * O dostępie rozstrzyga baza (00298); przeglądarka podaje tylko, których klientów widzi albo zaznaczyła.
 */

import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { BiuroKlientRow, BiuroRow } from '@/lib/biuro/db-types';
import { klienciPaczki, type KlientDoZlecenia, type KlientPaczkiRow, type PaczkaRow } from '@/lib/biuro/paczka-miesiaca';
import type { StanFirmy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { czytajStanyKlientow } from '@/lib/biuro/stany-klientow';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { skrot, stabilnyJson } from '@/lib/ksiegowosc/ten-miesiac-dane';

export interface PlanPaczki {
  klienci: KlientDoZlecenia[];
  podsumowanie: PodsumowaniePaczki;
}

/** To, co widzi okno przed zleceniem; `skrot` wraca przy zleceniu, więc biuro potwierdza dokładnie tę listę. */
export interface PodsumowaniePaczki {
  skrot: string;
  wchodza: string[];
  pominieci: { powod: string; firmy: string[] }[];
  /** Klienci z ekranu, do których zalogowany nie ma już dostępu: nie wejdą i nie znamy ich nazw. */
  bezDostepu: number;
}

/** `zdanie`: patrz `klienciPaczki`. `null`: nie udało się odczytać listy klientów. */
export async function ulozPaczke(
  client: SupabaseClient,
  miesiac: string,
  firmy: readonly string[],
  zdanie: (w: BiuroStanMiesiacaRow, s: StanFirmy) => string,
  teraz: Date,
): Promise<PlanPaczki | null> {
  const lista = await czytajStanMiesiaca(client as unknown as KlientRpc, miesiac);
  if (!lista.ok) return null;
  const wybrane = new Set(firmy);
  const wiersze = lista.wiersze.filter((w) => wybrane.has(w.tenant_id));
  const klienci = klienciPaczki(wiersze, await czytajStanyKlientow(client, wiersze, miesiac, teraz), zdanie);
  const nazwa = new Map(wiersze.map((w) => [w.tenant_id, w.nazwa]));
  const pominieci = new Map<string, string[]>();
  for (const { tenant_id, powod } of klienci) if (powod !== null) pominieci.set(powod, [...(pominieci.get(powod) ?? []), nazwa.get(tenant_id)!]);
  return {
    klienci,
    podsumowanie: {
      skrot: skrot(stabilnyJson({ miesiac, klienci })),
      wchodza: klienci.filter((k) => k.powod === null).map((k) => nazwa.get(k.tenant_id)!),
      pominieci: [...pominieci].map(([powod, nazwy]) => ({ powod, firmy: nazwy })),
      bezDostepu: wybrane.size - wiersze.length,
    },
  };
}

export interface BiuroDoWyboru {
  id: string;
  nazwa: string;
}

/**
 * Plik leży w katalogu jednego biura, więc osoba z dwóch biur wybiera, dla którego jest paczka. Oddaje firmy wybranego
 * biura albo listę biur do wyboru. Firmy spoza `moi_klienci_biura` zostają: policzy je `ulozPaczke` jako „bez dostępu”.
 */
export async function firmyJednegoBiura(client: SupabaseClient, firmy: readonly string[], biuro: string | undefined): Promise<{ firmy: string[] } | { biura: BiuroDoWyboru[] }> {
  const { data, error } = await client.rpc('moi_klienci_biura', {});
  if (error) throw new Error(`moi_klienci_biura: ${error.message}`);
  const biuroFirmy = new Map((data as Pick<BiuroKlientRow, 'tenant_id' | 'biuro_id'>[]).map((k) => [k.tenant_id, k.biuro_id]));
  const wybrane = [...new Set(firmy.flatMap((f) => biuroFirmy.get(f) ?? []))];
  if (wybrane.length <= 1) return { firmy: [...firmy] };
  if (biuro !== undefined && wybrane.includes(biuro)) return { firmy: firmy.filter((f) => (biuroFirmy.get(f) ?? biuro) === biuro) };
  const biura = await client.from('biura').select('id, nazwa').in('id', wybrane).order('nazwa');
  if (biura.error) throw new Error(`biura: ${biura.error.message}`);
  return { biura: (biura.data as Pick<BiuroRow, 'id' | 'nazwa'>[]).map(({ id, nazwa }) => ({ id, nazwa })) };
}

export interface GotowaPaczka {
  id: string;
  miesiac: string;
  gotowych: number;
  wszystkich: number;
  /** Do kiedy da się pobrać. */
  wygasa: string;
  pliki: { nr: number; rozmiar: number }[];
}

/** Paczki tej osoby, tak jak pokazuje je ekran. */
export interface StanPaczek {
  /** `utknela`: od kilku minut żadne zadanie nie wzięło zlecenia, więc mogło nie wejść do kolejki. Wzięte (`trwa`) nie utyka. */
  trwa: { id: string; miesiac: string; gotowych: number; wszystkich: number; utknela: boolean } | null;
  /** Ostatnie zlecenie, gdy się nie udało; `powody`: dlaczego nie weszli klienci. */
  blad: { miesiac: string; powod: string; powody: { powod: string; ile: number }[] } | null;
  /** Do pobrania, od najnowszej; z tego samego miesiąca tylko najnowsza. Nowe zlecenie nie chowa wcześniejszych. */
  gotowe: GotowaPaczka[];
}

export const BEZ_PACZEK: StanPaczek = { trwa: null, blad: null, gotowe: [] };

/** Tyle zlecenie czeka na zadanie, zanim ekran zaproponuje wysłanie zadania jeszcze raz. */
const UTKNELA_MS = 5 * 60 * 1000;
/** Tyle nieudane zlecenie stoi na ekranie: w następnym tygodniu nie ma już o czym mówić. */
const BLAD_WIDOCZNY_MS = 24 * 3600 * 1000;
/** Jedna osoba ma naraz jedno zlecenie, a plik żyje dobę, więc więcej ostatnich nie trzeba. */
const OSTATNICH = 20;

/** Klient z sesji: RLS oddaje tylko zlecenia tej osoby. Błąd odczytu rzuca. */
export async function czytajStanPaczek(client: SupabaseClient, teraz: Date): Promise<StanPaczek> {
  const { data, error } = await client
    .from('biuro_paczki')
    .select('id, miesiac, stan, utworzono_o, wygasa_o, pliki, blad')
    .order('utworzono_o', { ascending: false })
    .limit(OSTATNICH);
  if (error) throw new Error(`biuro_paczki: ${error.message}`);
  const paczki = data as Pick<PaczkaRow, 'id' | 'miesiac' | 'stan' | 'utworzono_o' | 'wygasa_o' | 'pliki' | 'blad'>[];
  /** Zlecenie ma najwyżej 1000 klientów (`biuro_zlec_paczke`), czyli jedną stronę odpowiedzi. */
  const klienci = async (id: string) => {
    const wynik = await client.from('biuro_paczki_klienci').select('stan, powod').eq('paczka_id', id).limit(1000);
    if (wynik.error) throw new Error(`biuro_paczki_klienci: ${wynik.error.message}`);
    return (wynik.data as Pick<KlientPaczkiRow, 'stan' | 'powod'>[]).filter((k) => k.stan !== 'pominiety');
  };
  const minelo = (kiedy: string) => teraz.getTime() - Date.parse(kiedy);

  const [ostatnia] = paczki;
  const wynik: StanPaczek = { trwa: null, blad: null, gotowe: [] };
  if (ostatnia?.stan === 'czeka' || ostatnia?.stan === 'trwa') {
    const lista = await klienci(ostatnia.id);
    const gotowych = lista.filter((k) => k.stan !== 'czeka').length;
    wynik.trwa = { id: ostatnia.id, miesiac: ostatnia.miesiac.slice(0, 7), gotowych, wszystkich: lista.length, utknela: ostatnia.stan === 'czeka' && minelo(ostatnia.utworzono_o) > UTKNELA_MS };
  }
  if (ostatnia?.stan === 'blad' && ostatnia.wygasa_o !== null && minelo(ostatnia.wygasa_o) <= BLAD_WIDOCZNY_MS) {
    const powody = new Map<string, number>();
    for (const { powod } of await klienci(ostatnia.id)) if (powod !== null) powody.set(powod, (powody.get(powod) ?? 0) + 1);
    wynik.blad = { miesiac: ostatnia.miesiac.slice(0, 7), powod: ostatnia.blad ?? '', powody: [...powody].map(([powod, ile]) => ({ powod, ile })) };
  }
  const miesiace = new Set<string>();
  for (const p of paczki) {
    if (p.stan !== 'gotowa' || p.wygasa_o === null || minelo(p.wygasa_o) >= 0 || miesiace.has(p.miesiac)) continue;
    miesiace.add(p.miesiac);
    const lista = await klienci(p.id);
    wynik.gotowe.push({
      id: p.id, miesiac: p.miesiac.slice(0, 7), wygasa: p.wygasa_o,
      gotowych: lista.filter((k) => k.stan === 'gotowy').length, wszystkich: lista.length,
      pliki: p.pliki.map((plik) => ({ nr: plik.nr, rozmiar: plik.rozmiar ?? 0 })),
    });
  }
  return wynik;
}
