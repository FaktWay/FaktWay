/**
 * Pole „dzień wykonania zamówienia” na stronie faktury zaliczkowej (Z-107): czy zaliczki obejmują całą cenę
 * (`WartoscZamowienia` z faktury), jaki dzień jest zapisany i z czym można go połączyć. O zapisie rozstrzyga
 * `zaliczki_wykonanie_zapisz` (00279); tu jest tylko to, co widać.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { readCompletePagesByKey } from '@/lib/accounting/read-complete-pages';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { isReceiptInvoiceColumns } from '@/lib/invoices/receipt-invoice';
import { czytajDniWykonania, wartoscZamowieniaGr } from '@/lib/ksiegowosc/zaliczki';
import { toGrosze } from '@/lib/xml/invoice-calculator';

export interface ZaliczkaZamowienia {
  id: string;
  /** Numer i dzień otrzymania, np. „ZAL/2 z 04.01.2027”. */
  nazwa: string;
  bruttoGr: number;
  /** Dzień otrzymania zaliczki: wcześniejszego dnia wykonania baza nie przyjmie. */
  otrzymana: string;
}

export type StanWykonania =
  /** Przyjęta faktura rozliczająca ma pierwszeństwo, pola nie ma. */
  | { rodzaj: 'rozliczona'; numer: string }
  /** Zapisany dzień, wspólny dla `zaliczki`. */
  | { rodzaj: 'zapisany'; dzien: string; zaliczki: ZaliczkaZamowienia[] }
  /** `inne`: zaliczki tego nabywcy na zamówienie o tej samej wartości; puste przy zaliczce na całą cenę. */
  | { rodzaj: 'bez_dnia'; ta: ZaliczkaZamowienia; wartoscGr: number; inne: ZaliczkaZamowienia[] }
  | { rodzaj: 'bez_wartosci' }
  /** Zaliczka w walucie obcej: dnia kursu nie wskazuje żadna reguła, więc księga daje brak, a nie przychód. */
  | { rodzaj: 'waluta'; waluta: string };

interface Wiersz {
  id: string;
  internal_number: string | null;
  ksef_number: string | null;
  issue_date: string;
  sale_date: string | null;
  gross_total: number | string | null;
  buyer_nip: string | null;
  vat_ue: string | null;
  nazwa: string | null;
  wartosc: unknown;
  fp: string | boolean | null;
  fp_paragon: unknown;
  ksef_environment: string | null;
  currency: string | null;
}
const KOLUMNY =
  'id, internal_number, ksef_number, issue_date, sale_date, gross_total, buyer_nip, vat_ue:buyer_data->>vatUeNumber, nazwa:buyer_data->>name, ksef_environment, currency, ' +
  'wartosc:fa3_data->advanceEnvelope->totalContractAmount, fp:fa3_data->ksefMarkers->>fp, fp_paragon:fa3_data->receipt';

const numer = (w: Pick<Wiersz, 'internal_number' | 'ksef_number'>) => (w.internal_number ?? w.ksef_number ?? '').trim() || 'bez numeru';
/** Ten sam nabywca jak w `zaliczki_wykonanie_zapisz`: NIP, bez niego numer VAT UE, bez niego nazwa; bez żadnego z nich nabywca nie jest wspólny. */
function nabywca(w: Wiersz): string {
  const nip = (w.buyer_nip ?? '').replace(/\D/g, '');
  const ue = (w.vat_ue ?? '').replace(/\s/g, '').toUpperCase();
  const nazwa = (w.nazwa ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return nip ? `nip:${nip}` : ue ? `ue:${ue}` : nazwa ? `nazwa:${nazwa}` : `faktura:${w.id}`;
}
const waluta = (w: Wiersz) => (w.currency ?? 'PLN').trim().toUpperCase() || 'PLN';
function zaliczka(w: Wiersz): ZaliczkaZamowienia {
  const otrzymana = w.sale_date ?? w.issue_date;
  return { id: w.id, nazwa: `${numer(w)} z ${formatIsoDatePl(otrzymana)}`, bruttoGr: toGrosze(Number(w.gross_total ?? 0)), otrzymana };
}

/** Przyjęte faktury zaliczkowe albo rozliczające firmy. */
function przyjete<T extends { id: string }>(client: SupabaseClient, tenantId: string, rodzaj: 'advance' | 'final', kolumny: string): Promise<T[]> {
  return readCompletePagesByKey<T>(`dzień wykonania: faktury ${rodzaj}`, async ({ afterId, limit, count, head }) => {
    let q = client
      .from('invoices')
      .select(kolumny, count ? { count: 'exact', head } : undefined)
      .eq('tenant_id', tenantId)
      .eq('direction', 'outgoing')
      .eq('invoice_kind', rodzaj)
      .eq('ksef_status', 'accepted');
    if (afterId !== null) q = q.gt('id', afterId);
    const w = await q.order('id', { ascending: true }).limit(limit);
    return { data: w.data as T[] | null, count: w.count, error: w.error };
  });
}

/** `null`: to nie przyjęta zaliczka albo zaliczka do paragonu (jej przychód jest w raporcie kasy). */
async function stan(client: SupabaseClient, tenantId: string, invoiceId: string): Promise<StanWykonania | null> {
  const wiersze = await przyjete<Wiersz>(client, tenantId, 'advance', KOLUMNY);
  const ta = wiersze.find((w) => w.id === invoiceId);
  if (!ta || isReceiptInvoiceColumns(ta.fp_paragon, ta.fp)) return null;

  type Rozliczajaca = Pick<Wiersz, 'id' | 'internal_number' | 'ksef_number'> & { advance_invoice_ids: string[] | null };
  const rozliczenia = await przyjete<Rozliczajaca>(client, tenantId, 'final', 'id, internal_number, ksef_number, advance_invoice_ids');
  const dni = await czytajDniWykonania(client, tenantId);
  const zapisany = dni.get(invoiceId);
  const zamowienie = zapisany ? wiersze.filter((w) => dni.get(w.id)?.zamowienie === zapisany.zamowienie) : [ta];
  const rozliczajaca = rozliczenia.find((r) => zamowienie.some((w) => r.advance_invoice_ids?.includes(w.id)));
  if (rozliczajaca) return { rodzaj: 'rozliczona', numer: numer(rozliczajaca) };
  if (zapisany) return { rodzaj: 'zapisany', dzien: zapisany.dzien, zaliczki: zamowienie.map(zaliczka) };

  if (waluta(ta) !== 'PLN') return { rodzaj: 'waluta', waluta: waluta(ta) };
  const wartoscGr = wartoscZamowieniaGr(ta.wartosc);
  if (wartoscGr === null) return { rodzaj: 'bez_wartosci' };
  const rozliczone = new Set(rozliczenia.flatMap((r) => r.advance_invoice_ids ?? []));
  const inne = wiersze.filter(
    (w) =>
      w.id !== ta.id && waluta(w) === 'PLN' && w.ksef_environment === ta.ksef_environment && nabywca(w) === nabywca(ta) && wartoscZamowieniaGr(w.wartosc) === wartoscGr &&
      toGrosze(Number(w.gross_total ?? 0)) < wartoscGr && !rozliczone.has(w.id) && !dni.has(w.id) && !isReceiptInvoiceColumns(w.fp_paragon, w.fp),
  );
  const zTa = zaliczka(ta);
  return { rodzaj: 'bez_dnia', ta: zTa, wartoscGr, inne: zTa.bruttoGr >= wartoscGr ? [] : inne.map(zaliczka) };
}

/** Awaria odczytu chowa pole, a nie całą fakturę: księgi i tak czytają dzień osobno. */
export async function stanWykonania(client: SupabaseClient, tenantId: string, invoiceId: string): Promise<StanWykonania | null> {
  try {
    return await stan(client, tenantId, invoiceId);
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'ksiegowosc.wykonanie-zamowienia' }, extra: { tenantId } });
    return null;
  }
}
