import type { SupabaseClient } from '@supabase/supabase-js';

import { KeysetPageError, readAllById } from '@/lib/pagination/keyset';
import { KadryOdmowaError, odczytajDaneOsoby } from '@/lib/kadry/osoby';
import type { Rachunek, TytulZlecenia, TypUmowy } from '@/lib/kadry/rachunek/typy';
import { czyKadryWlaczone } from '@/lib/kadry/wylacznik';
import type { RachunekZatwierdzony } from '@/lib/kadry/zus/deklaracja';
import { LIMIT_RACHUNKOW_ROKU, STRONA_RACHUNKOW } from '@/lib/kadry/zus/parametry';
import { PARAMETRY_PIT, brakujacySchematPit, type ParametryPit, type RodzajDokumentuPit } from './parametry';
import { czyRok, odmowaPit, przygotujDokumentyRoczne, type DokumentyRoczne, type OdmowaPit, type PowodOdmowyPit, type RodzajDokumentuRocznego } from './roczne';
import { zbudujPit11, zbudujPit4r, type DanePodatnika } from './xml';

/**
 * Warstwa bazy dla PIT-11 i PIT-4R (plan kadr i płac, K6): czyta zatwierdzone
 * rachunki roku, składa dokumenty (`roczne.ts`, sumy kontrolne I-8) i buduje
 * pliki (`xml.ts`). Tylko odczyt: nic nie zapisuje, więc ponowienie po
 * dowolnym kroku daje ten sam wynik (I-13: brak efektów).
 *
 * - Zaczyna od wyłącznika `kadry` (I-17): wyłączony albo błąd odczytu to
 *   odmowa przed dotknięciem bazy.
 * - Klient bazy z sesji użytkownika (RLS); zapytania zawsze z `tenant_id`.
 * - PIT-4R nie czyta kart osób (I-11); PIT-11 czyta tylko osoby z rachunków
 *   roku, a dane osobowe są wyłącznie w tekście pliku.
 * - Odczyt rachunków jak w `zus/plik.ts` (stronami po `id`, limit roku jako
 *   odmowa); wspólna funkcja odczytu to osobny refaktor, nie ten krok.
 */

export class PitOdmowaError extends Error {
  constructor(
    readonly kod: PowodOdmowyPit,
    readonly komunikat: string,
    readonly operator: string,
  ) {
    super(`${kod}: ${komunikat}`);
    this.name = 'PitOdmowaError';
  }
}

function zOdmowy(o: OdmowaPit): PitOdmowaError {
  return new PitOdmowaError(o.powod, o.komunikat, o.operator);
}

function blad(powod: PowodOdmowyPit): PitOdmowaError {
  return zOdmowy(odmowaPit(powod));
}

export interface KontekstPit {
  tenantId: string;
}

export interface WejsciePlikuPit {
  rok: number;
  rodzaj: RodzajDokumentuRocznego;
  dokument: RodzajDokumentuPit;
  /** Tylko dla `pit11`: jeden plik zamiast plików wszystkich osób roku. */
  osobaId?: string;
}

export interface PlikPit {
  /** `null` dla PIT-4R (plik płatnika, nie osoby). */
  osobaId: string | null;
  xml: string;
}

export interface WynikPlikowPit {
  pliki: PlikPit[];
  /** Opis bez danych osobowych (I-11). */
  dokumenty: DokumentyRoczne;
}

interface WierszRachunku {
  id: string;
  osoba_id: string;
  koryguje_id: string | null;
  data_przychodu: string;
  wejscie: { typUmowy: TypUmowy; tytul: TytulZlecenia | null };
  wynik: Rachunek;
}

export async function przygotujPlikiPit(
  klient: SupabaseClient,
  kontekst: KontekstPit,
  wejscie: WejsciePlikuPit,
  rejestr: Readonly<Record<number, ParametryPit>> = PARAMETRY_PIT,
): Promise<WynikPlikowPit> {
  let wlaczone = false;
  try {
    wlaczone = (await czyKadryWlaczone()) === true;
  } catch {
    wlaczone = false;
  }
  if (!wlaczone) throw blad('kadry_wylaczone');

  const { rok, dokument } = wejscie;
  if (!czyRok(rok) || (dokument !== 'pit11' && dokument !== 'pit4r')) throw blad('zle_dane_wejscia');
  const brakSchematu = brakujacySchematPit(rejestr, rok, dokument);
  if (brakSchematu) throw blad(brakSchematu);

  // PostgREST ucina odpowiedź do 1000 wierszy bez błędu, więc rok czytamy stronami
  // po `id` (lib/pagination/keyset.ts); przekroczenie limitu to odmowa, nie ucięcie.
  // Rok z daty przychodu wybiera kolumna `rok`; korekta z innego roku wychodzi w `roczne.ts`
  // przez odwołanie do rachunku spoza wczytanych.
  let wiersze: WierszRachunku[];
  try {
    wiersze = await readAllById<WierszRachunku>(
      'kadry_rachunki (PIT)',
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

  const w = przygotujDokumentyRoczne({ rok, rodzaj: wejscie.rodzaj, rachunki });
  if (!w.ok) throw zOdmowy(w.odmowa);
  const dokumenty = w.dokumenty;

  const { data: firma, error: bladFirmy } = await klient.from('tenants').select('nip, name, tax_office_code').eq('id', kontekst.tenantId).maybeSingle();
  if (bladFirmy) throw blad('blad_bazy');
  const f = firma as { nip?: string | null; name?: string | null; tax_office_code?: string | null } | null;
  if (!f?.nip || !f.name || !f.tax_office_code) throw blad('dane_platnika');
  const platnik = { nip: f.nip, nazwa: f.name, kodUrzedu: f.tax_office_code };

  if (dokument === 'pit4r') {
    const plik = zbudujPit4r(dokumenty, platnik, rejestr);
    if (!plik.ok) throw zOdmowy(plik.odmowa);
    return { pliki: [{ osobaId: null, xml: plik.xml }], dokumenty };
  }

  const wybrane = wejscie.osobaId ? dokumenty.pit11.filter((p) => p.osobaId === wejscie.osobaId) : dokumenty.pit11;
  if (wybrane.length === 0) throw blad('brak_rachunkow');

  const ids = wybrane.map((p) => p.osobaId);
  const { data: osoby, error: bladOsob } = await klient.from('kadry_osoby').select('id, imie, nazwisko').eq('tenant_id', kontekst.tenantId).in('id', ids);
  if (bladOsob) throw blad('blad_bazy');
  const imiona = new Map(((osoby as { id: string; imie: string; nazwisko: string }[] | null) ?? []).map((o) => [o.id, o]));

  const pliki: PlikPit[] = [];
  for (const p of wybrane) {
    const o = imiona.get(p.osobaId);
    if (!o) throw blad('blad_bazy');
    let podatnik: DanePodatnika;
    try {
      const dane = await odczytajDaneOsoby(klient, { tenantId: kontekst.tenantId }, p.osobaId);
      podatnik = { imie: o.imie, nazwisko: o.nazwisko, pesel: dane.pesel ?? null };
    } catch (e) {
      if (e instanceof KadryOdmowaError) throw e.kod === 'brak_klucza' ? blad('brak_klucza') : blad('blad_bazy');
      throw e;
    }
    const plik = zbudujPit11(dokumenty, p, platnik, podatnik, rejestr);
    if (!plik.ok) throw zOdmowy(plik.odmowa);
    pliki.push({ osobaId: p.osobaId, xml: plik.xml });
  }
  return { pliki, dokumenty };
}
