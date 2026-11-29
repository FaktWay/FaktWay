import type { SupabaseClient } from '@supabase/supabase-js';

import { KadryOdmowaError, odczytajDaneOsoby, wymagajWlaczonego, type KontekstKadr } from '@/lib/kadry/osoby';
import { REJESTR_ZGLOSZEN_ZUS, type RejestrZgloszenZus } from './rejestr';
import { brakRejestruZgloszen, przygotujZgloszenieZus, type RodzajZgloszeniaZus, type WynikZgloszenia } from './zus';

/**
 * Przygotowanie zgłoszenia ZUS z danych w bazie (plan kadr i płac, K11).
 * Kolejność: wyłącznik (I-17), potem rejestr (niepotwierdzony = odmowa BEZ
 * odczytu danych osobowych, I-11), dopiero potem umowa, kartoteka, osoba i
 * odszyfrowanie PESEL. Klient bazy to klient z sesji (RLS: owner, admin,
 * accountant czytają). Nic nie zapisujemy ani nie logujemy: wynik wraca do
 * ekranu, a PESEL nie trafia do logów, audytu ani zdarzeń (test I-11).
 */
const SCIEZKA_BAZA =
  'Operator: sprawdź błąd w logach aplikacji i wiersze w tabelach kadry_umowy_o_prace, kadry_pracownicy i kadry_osoby (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.';

export interface WejscieDlaUmowy {
  umowaId: string;
  rodzaj: RodzajZgloszeniaZus;
  dzis: string;
  dataUstania?: string;
}

function nieZnaleziono(co: string): KadryOdmowaError {
  return new KadryOdmowaError('nie_znaleziono', `Nie znaleziono ${co} w Twojej firmie. Odśwież stronę i wybierz umowę jeszcze raz.`, SCIEZKA_BAZA);
}

function bladOdczytu(): KadryOdmowaError {
  return new KadryOdmowaError('blad_bazy', 'Nie udało się odczytać danych do zgłoszenia. Spróbuj ponownie za chwilę.', SCIEZKA_BAZA);
}

export async function przygotujZgloszenieDlaUmowy(
  klient: SupabaseClient,
  kontekst: KontekstKadr,
  wejscie: WejscieDlaUmowy,
  rejestr: RejestrZgloszenZus = REJESTR_ZGLOSZEN_ZUS,
): Promise<WynikZgloszenia> {
  await wymagajWlaczonego();
  const brak = brakRejestruZgloszen(rejestr);
  if (brak) return { ok: false, odmowa: brak };

  const u = await klient
    .from('kadry_umowy_o_prace')
    .select('pracownik_id, rodzaj, data_rozpoczecia_pracy, data_do, etat_licznik, etat_mianownik')
    .eq('tenant_id', kontekst.tenantId)
    .eq('id', wejscie.umowaId)
    .maybeSingle();
  if (u.error) throw bladOdczytu();
  const umowa = u.data as {
    pracownik_id: string;
    rodzaj: 'probna' | 'okreslony' | 'nieokreslony';
    data_rozpoczecia_pracy: string;
    data_do: string | null;
    etat_licznik: number;
    etat_mianownik: number;
  } | null;
  if (!umowa) throw nieZnaleziono('tej umowy o pracę');

  const p = await klient
    .from('kadry_pracownicy')
    .select('osoba_id')
    .eq('tenant_id', kontekst.tenantId)
    .eq('id', umowa.pracownik_id)
    .maybeSingle();
  if (p.error) throw bladOdczytu();
  const osobaId = (p.data as { osoba_id?: string } | null)?.osoba_id;
  if (!osobaId) throw nieZnaleziono('kartoteki pracownika');

  const o = await klient
    .from('kadry_osoby')
    .select('imie, nazwisko')
    .eq('tenant_id', kontekst.tenantId)
    .eq('id', osobaId)
    .maybeSingle();
  if (o.error) throw bladOdczytu();
  const osoba = o.data as { imie: string; nazwisko: string } | null;
  if (!osoba) throw nieZnaleziono('osoby pracownika');
  const dane = await odczytajDaneOsoby(klient, kontekst, osobaId);

  return przygotujZgloszenieZus(
    {
      rodzaj: wejscie.rodzaj,
      dzis: wejscie.dzis,
      osoba: { imie: osoba.imie, nazwisko: osoba.nazwisko, pesel: dane.pesel, dokument: dane.dokument },
      umowa: {
        rodzaj: umowa.rodzaj,
        dataRozpoczeciaPracy: umowa.data_rozpoczecia_pracy,
        dataDo: umowa.data_do,
        etat: { licznik: umowa.etat_licznik, mianownik: umowa.etat_mianownik },
      },
      dataUstania: wejscie.dataUstania,
    },
    rejestr,
  );
}
