/**
 * Sprzedaż rzeczy używanej w firmie (Z-087; R-0002-v1, R-0040-v1, R-0042-v2):
 * odczyt oznaczeń z `sprzedaz_majatku` (00252) dla składki zdrowotnej. Program
 * nie wie, która sprzedaż jest taka, więc bierze tylko oznaczenia człowieka.
 *
 * Korekta idzie za fakturą pierwotną, także korekta korekty: odczyt dokłada
 * korekty oznaczonych faktur po `parent_invoice_id`. Bez tabeli (przed
 * wgraniem 00252) nie ma oznaczeń; inny błąd bazy rzuca wyjątek, bo kwota bez
 * oznaczeń byłaby za wysoka.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePages } from '@/lib/accounting/read-complete-pages';

/** Źródła wierszy ksiąg, których nie ma w podstawie składki zdrowotnej: id faktur i wpisów ręcznych. */
export interface PozaZdrowotna {
  faktury: ReadonlySet<string>;
  wpisy: ReadonlySet<string>;
}

export const BLAD_ODCZYTU_OZNACZEN =
  'Nie udało się odczytać oznaczeń sprzedaży rzeczy używanych w firmie, więc nie pokazujemy kwot. Strona spróbuje ponownie przy następnym otwarciu.';

/** Najwięcej id w jednym filtrze `in` (długość adresu zapytania). */
const PACZKA = 100;

interface WierszOznaczenia {
  id: string;
  invoice_id: string | null;
  ledger_entry_id: string | null;
}

function czyBrakTabeli(kod: string | undefined): boolean {
  // Przed wgraniem 00252: Postgres 42P01, PostgREST PGRST205.
  return kod === '42P01' || kod === 'PGRST205';
}

/** Oznaczenia firmy bez korekt: to, co stoi na przełącznikach. `null`: tabeli jeszcze nie ma. */
export async function czytajOznaczenia(client: SupabaseClient, tenantId: string): Promise<PozaZdrowotna | null> {
  let bezTabeli = false;
  const wiersze = await readCompletePages<WierszOznaczenia>('sprzedaż majątku: oznaczenia', async (from, to) => {
    const wynik = await client
      .from('sprzedaz_majatku')
      .select('id, invoice_id, ledger_entry_id', { count: 'exact' })
      .eq('tenant_id', tenantId)
      .order('id', { ascending: true })
      .range(from, to);
    if (wynik.error && czyBrakTabeli(wynik.error.code)) {
      bezTabeli = true;
      return { data: [], count: 0, error: null };
    }
    return { data: wynik.data as WierszOznaczenia[] | null, count: wynik.count, error: wynik.error };
  });
  if (bezTabeli) return null;
  const idy = (pole: 'invoice_id' | 'ledger_entry_id') => new Set(wiersze.map((w) => w[pole]).filter((id): id is string => !!id));
  return { faktury: idy('invoice_id'), wpisy: idy('ledger_entry_id') };
}

/** Oznaczenia z korektami, dla silnika; `null`, gdy firma nic nie oznaczyła. */
export async function czytajPozaZdrowotna(client: SupabaseClient, tenantId: string): Promise<PozaZdrowotna | null> {
  const oznaczenia = await czytajOznaczenia(client, tenantId);
  if (!oznaczenia || oznaczenia.faktury.size + oznaczenia.wpisy.size === 0) return null;
  const faktury = new Set(oznaczenia.faktury);
  let kolejka = [...faktury];
  while (kolejka.length > 0) {
    const pierwotne = kolejka.slice(0, PACZKA);
    kolejka = kolejka.slice(PACZKA);
    const korekty = await readCompletePages<{ id: string }>('sprzedaż majątku: korekty', async (from, to) =>
      client
        .from('invoices')
        .select('id', { count: 'exact' })
        .eq('tenant_id', tenantId)
        .in('parent_invoice_id', pierwotne)
        .order('id', { ascending: true })
        .range(from, to),
    );
    for (const { id } of korekty) {
      if (faktury.has(id)) continue;
      faktury.add(id);
      kolejka.push(id);
    }
  }
  return { faktury, wpisy: oznaczenia.wpisy };
}

/** Oznaczenia do przełączników na ekranie; błąd odczytu chowa przełączniki, bo nie wiadomo, co jest oznaczone. */
export async function oznaczeniaDoPrzelacznikow(client: SupabaseClient, tenantId: string): Promise<PozaZdrowotna | null> {
  try {
    return await czytajOznaczenia(client, tenantId);
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'ksiegowosc.sprzedaz-majatku' }, extra: { tenantId } });
    return null;
  }
}
