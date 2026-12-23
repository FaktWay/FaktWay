/**
 * Faktury firmy z numerem KSeF do porównania z plikiem JPK_V7M (Z-024).
 *
 * Klient z sesji użytkownika: o tym, czyje faktury widać, decyduje RLS. Błąd
 * odczytu rzuca, bo lista niepełna wyglądałaby jak lista różnic. Faktury bez
 * znanego środowiska KSeF zatrzymują odczyt tak samo jak eksport
 * (`AcceptedInvoiceEnvironmentIncompleteError`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { poczatekOdczytu, type FakturaKsef, type FakturyFirmy, type KwotyGr } from '@/lib/biuro/kontrola-jpk';
import { monthRange } from '@/lib/expenses/month';
import { outgoingRowToPln } from '@/lib/exports/currency-guard';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import { isReceiptInvoiceColumns } from '@/lib/invoices/receipt-invoice';
import { fetchSettledAdvancesTotals, type SettledAdvanceTotals } from '@/lib/invoices/settled-advances';
import { assertAcceptedInvoiceEnvironmentComplete } from '@/lib/ksef/accounting-provenance';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { readAllById } from '@/lib/pagination/keyset';

const KOLUMNY =
  'id, direction, ksef_number, internal_number, issue_date, sale_date, net_total, vat_total, currency, origin, invoice_kind, invoice_type, advance_invoice_ids, ' +
  'buyer_nip, buyer_name:buyer_data->>name, seller_nip, seller_name:seller_data->>name, inbox_seller_name:fa3_data->seller->>name, ' +
  'amounts_unknown:fa3_data->>lineAmountTotalsUnknown, margin:fa3_data->annotations->>marginScheme, fx_rate:fa3_data->exchangeRate, fx_lines:fa3_data->lines, ' +
  'receipt:fa3_data->receipt, ksef_fp:fa3_data->ksefMarkers->>fp';

interface WierszFaktury {
  id: string;
  direction: 'outgoing' | 'incoming';
  ksef_number: string;
  internal_number: string | null;
  issue_date: string;
  sale_date: string | null;
  net_total: number | string | null;
  vat_total: number | string | null;
  currency: string | null;
  origin: string;
  invoice_kind: string;
  invoice_type: string | null;
  advance_invoice_ids: string[] | null;
  buyer_nip: string | null;
  buyer_name: string | null;
  seller_nip: string | null;
  seller_name: string | null;
  /** Skrzynka KSeF nie wypełnia `seller_data`: sprzedawca stoi w metadanych. */
  inbox_seller_name: string | null;
  /** „true”: import nie umiał ustalić kwot, a w kolumnach stoją zera z parsera (`imported-invoice-row.ts`). */
  amounts_unknown: string | null;
  margin: string | null;
  fx_rate: unknown;
  fx_lines: unknown;
  receipt: unknown;
  ksef_fp: string | null;
}

const NIEZNANE: KwotyGr = { nettoGr: null, vatGr: null };

/** Kwoty w złotych tak, jak stoją w ewidencji; czego nie da się ustalić, to `null`, nigdy zero. */
function kwoty(w: WierszFaktury, zaliczki: SettledAdvanceTotals | undefined): KwotyGr {
  if (w.margin || w.amounts_unknown === 'true') return NIEZNANE;
  const nettoGr = groszeZBazy(w.net_total);
  const vatGr = groszeZBazy(w.vat_total);
  if (w.currency?.trim().toUpperCase() !== 'PLN') {
    // Skrzynka KSeF podaje VAT zawsze w złotych, a netto w walucie faktury.
    if (w.origin === 'ksef_inbox' && w.direction === 'incoming') return { nettoGr: null, vatGr };
    // Kurs i pozycje, z których liczymy złote, mają na pewno tylko zwykłe faktury wystawione w FaktWay. Zaliczki,
    // rozliczenia i korekty w walucie nie mają reguły przeliczenia, a brak waluty nie znaczy, że to złote.
    if (w.origin !== 'app' || w.direction !== 'outgoing' || w.invoice_kind !== 'regular') return NIEZNANE;
    try {
      const wZlotych = outgoingRowToPln(w);
      return { nettoGr: groszeZBazy(wZlotych.net_total), vatGr: groszeZBazy(wZlotych.vat_total) };
    } catch {
      return NIEZNANE;
    }
  }
  if (!zaliczki || nettoGr === null || vatGr === null) return { nettoGr, vatGr };
  // Faktura rozliczeniowa ma w bazie pełną wartość zamówienia, a w ewidencji resztę po zaliczkach.
  const nettoZaliczek = groszeZBazy(zaliczki.net);
  const vatZaliczek = groszeZBazy(zaliczki.vat);
  return nettoZaliczek === null || vatZaliczek === null ? NIEZNANE : { nettoGr: nettoGr - nettoZaliczek, vatGr: vatGr - vatZaliczek };
}

/**
 * Tylko zwykła faktura idzie do miesiąca sprzedaży; faktura do paragonu, korekta,
 * zaliczka i rozliczenie do miesiąca wystawienia, tak jak w `lib/exports/okres-vat.ts`.
 */
function dataSprzedazy(w: WierszFaktury): string | null {
  const zwykla = w.direction === 'outgoing' && w.invoice_kind === 'regular' && !['KOR', 'ZAL', 'ROZ'].includes((w.invoice_type ?? '').toUpperCase());
  return zwykla && !isReceiptInvoiceColumns(w.receipt, w.ksef_fp) ? w.sale_date : null;
}

/** @param miesiac miesiąc pliku, `RRRR-MM`; czytamy też cały miesiąc poprzedni. */
export async function czytajFakturyFirmy(client: SupabaseClient, tenantId: string, miesiac: string): Promise<FakturyFirmy> {
  const environment = requireConfiguredKsefEnvironment();
  const od = poczatekOdczytu(miesiac);
  const doDnia = monthRange(miesiac).to;

  const firma = await client.from('tenants').select('nip').eq('id', tenantId).maybeSingle();
  if (firma.error || !firma.data) throw new Error(`Nie można odczytać firmy do kontroli JPK: ${firma.error?.message ?? 'brak dostępu'}`);

  await assertAcceptedInvoiceEnvironmentComplete(client, { tenantId, periodStart: od, periodEnd: doDnia, direction: 'both', environment });
  const wiersze = await readAllById<WierszFaktury>('faktury do kontroli JPK', (afterId, limit) => {
    let zapytanie = client
      .from('invoices')
      .select(KOLUMNY)
      .eq('tenant_id', tenantId)
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .not('ksef_number', 'is', null)
      .gte('issue_date', od)
      .lte('issue_date', doDnia);
    if (afterId) zapytanie = zapytanie.gt('id', afterId);
    return zapytanie.order('id', { ascending: true }).limit(limit).returns<WierszFaktury[]>();
  });
  const zaliczki = await fetchSettledAdvancesTotals(client, tenantId, wiersze.filter((w) => w.direction === 'outgoing'));

  const faktury = wiersze.map((w): FakturaKsef => {
    const sprzedaz = w.direction === 'outgoing';
    return {
      kierunek: sprzedaz ? 'sprzedaz' : 'zakupy',
      numerKsef: w.ksef_number,
      numerDokumentu: w.internal_number,
      kontrahent: sprzedaz ? w.buyer_name : (w.seller_name ?? w.inbox_seller_name),
      nipKontrahenta: sprzedaz ? w.buyer_nip : w.seller_nip,
      dataWystawienia: w.issue_date,
      dataSprzedazy: dataSprzedazy(w),
      ...kwoty(w, zaliczki.get(w.id)),
    };
  });
  return { nip: (firma.data as { nip: string | null }).nip, miesiac, faktury };
}
