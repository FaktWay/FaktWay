import type { SupabaseClient } from '@supabase/supabase-js';

import { KeysetPageError, readAllById } from '@/lib/pagination/keyset';
import { PARAMETRY_KADR, type ParametryKadr } from '@/lib/kadry/parametry';
import { KadryOdmowaError, odczytajDaneOsoby } from '@/lib/kadry/osoby';
import type { Rachunek, TytulZlecenia, TypUmowy } from '@/lib/kadry/rachunek/typy';
import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import {
  czyOkres,
  odmowaZus,
  przygotujDeklaracje,
  rokOkresu,
  type Deklaracja,
  type OdmowaZus,
  type PowodOdmowyZus,
  type RachunekZatwierdzony,
  type RodzajDeklaracji,
} from './deklaracja';
import { zbudujKedu, type DaneUbezpieczonego } from './kedu';
import { LIMIT_RACHUNKOW_ROKU, PARAMETRY_ZUS, STRONA_RACHUNKOW, type ParametryZus } from './parametry';

/**
 * Warstwa bazy dla pliku RCA i DRA (plan kadr i płac, K5): czyta zatwierdzone
 * rachunki roku okresu, składa deklarację (`deklaracja.ts`, sumy kontrolne
 * I-7) i buduje plik (`kedu.ts`). Tylko odczyt: nic nie zapisuje, więc
 * ponowienie po dowolnym kroku daje ten sam wynik (I-13: brak efektów).
 *
 * - Zaczyna od wyłącznika `kadry` (I-17): wyłączony albo błąd odczytu to
 *   odmowa przed dotknięciem bazy.
 * - Klient bazy z sesji użytkownika (RLS); zapytania zawsze z `tenant_id`.
 * - Wynik opisowy (`deklaracja`) nie ma danych osobowych (I-11); imię,
 *   nazwisko i PESEL są tylko w tekście pliku.
 */

export class ZusOdmowaError extends Error {
  constructor(
    readonly kod: PowodOdmowyZus,
    readonly komunikat: string,
    readonly operator: string,
  ) {
    super(`${kod}: ${komunikat}`);
    this.name = 'ZusOdmowaError';
  }
}

function zOdmowy(o: OdmowaZus): ZusOdmowaError {
  return new ZusOdmowaError(o.powod, o.komunikat, o.operator);
}

function blad(powod: PowodOdmowyZus): ZusOdmowaError {
  return zOdmowy(odmowaZus(powod));
}

export interface KontekstZus {
  tenantId: string;
}

export interface WejsciePlikuZus {
  /** RRRR-MM */
  okres: string;
  rodzaj: RodzajDeklaracji;
}

export interface WynikPlikuZus {
  xml: string;
  deklaracja: Deklaracja;
}

interface WierszRachunku {
  id: string;
  osoba_id: string;
  koryguje_id: string | null;
  data_przychodu: string;
  wejscie: { typUmowy: TypUmowy; tytul: TytulZlecenia | null };
  wynik: Rachunek;
}

export async function przygotujPlikZus(
  klient: SupabaseClient,
  kontekst: KontekstZus,
  wejscie: WejsciePlikuZus,
  rejestrZus: Readonly<Record<number, ParametryZus>> = PARAMETRY_ZUS,
  rejestrKadr: Readonly<Record<number, ParametryKadr>> = PARAMETRY_KADR,
): Promise<WynikPlikuZus> {
  let wlaczone = false;
  try {
    wlaczone = (await czyKadryWlaczone()) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) throw blad('kadry_wylaczone');

  if (!czyOkres(wejscie.okres)) throw blad('zle_dane_wejscia');
  const rok = rokOkresu(wejscie.okres);

  // PostgREST ucina odpowiedź do 1000 wierszy bez błędu, więc rok czytamy stronami
  // po `id` (lib/pagination/keyset.ts); przekroczenie limitu to odmowa, nie ucięcie.
  let wiersze: WierszRachunku[];
  try {
    wiersze = await readAllById<WierszRachunku>(
      'kadry_rachunki (ZUS)',
      (po, limit) => {
        let q = klient
          .from('kadry_rachunki')
          .select('id, osoba_id, koryguje_id, data_przychodu, wejscie, wynik')
          .eq('tenant_id', kontekst.tenantId)
          .eq('status', 'zatwierdzony')
          .eq('rok', rok);
        if (po) q = q.gt('id', po);
        return q.order('id', { ascending: true }).limit(limit);
      },
      { pageSize: STRONA_RACHUNKOW, maxPages: Math.ceil(LIMIT_RACHUNKOW_ROKU / STRONA_RACHUNKOW) },
    );
  } catch (e) {
    if (e instanceof KeysetPageError && e.reason.startsWith('ponad')) throw blad('za_duzo_rachunkow');
    throw blad('blad_bazy');
  }
  if (wiersze.length > LIMIT_RACHUNKOW_ROKU) throw blad('za_duzo_rachunkow');

  const rachunki: RachunekZatwierdzony[] = wiersze.map((w) => ({
    rachunekId: w.id,
    osobaId: w.osoba_id,
    korygujeId: w.koryguje_id,
    dataPrzychodu: w.data_przychodu,
    typUmowy: w.wejscie.typUmowy,
    tytul: w.wejscie.tytul,
    wynik: w.wynik,
  }));

  const w = przygotujDeklaracje({ ...wejscie, rachunki }, rejestrZus, rejestrKadr);
  if (!w.ok) throw zOdmowy(w.odmowa);
  const deklaracja = w.deklaracja;

  const { data: firma, error: bladFirmy } = await klient.from('tenants').select('nip, name').eq('id', kontekst.tenantId).maybeSingle();
  if (bladFirmy) throw blad('blad_bazy');
  const platnik = firma as { nip?: string; name?: string } | null;
  if (!platnik?.nip || !platnik.name) throw blad('dane_platnika');

  const ids = deklaracja.rca.map((o) => o.osobaId);
  const { data: osoby, error: bladOsob } = await klient.from('kadry_osoby').select('id, imie, nazwisko').eq('tenant_id', kontekst.tenantId).in('id', ids);
  if (bladOsob) throw blad('blad_bazy');
  const imiona = new Map((osoby as { id: string; imie: string; nazwisko: string }[] | null ?? []).map((o) => [o.id, o]));

  const ubezpieczeni: Record<string, DaneUbezpieczonego> = {};
  for (const id of ids) {
    const o = imiona.get(id);
    if (!o) throw blad('blad_bazy');
    try {
      const dane = await odczytajDaneOsoby(klient, { tenantId: kontekst.tenantId }, id);
      ubezpieczeni[id] = { imie: o.imie, nazwisko: o.nazwisko, pesel: dane.pesel ?? null };
    } catch (e) {
      if (e instanceof KadryOdmowaError) {
        throw e.kod === 'brak_klucza' ? blad('brak_klucza') : blad('blad_bazy');
      }
      throw e;
    }
  }

  const plik = zbudujKedu(deklaracja, { nip: platnik.nip, nazwa: platnik.name }, ubezpieczeni, rejestrZus[rok]);
  if (!plik.ok) throw zOdmowy(plik.odmowa);
  return { xml: plik.xml, deklaracja };
}
