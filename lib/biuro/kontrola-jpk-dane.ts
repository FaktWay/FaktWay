/**
 * Faktury firmy z numerem KSeF do porównania z plikiem JPK_V7M (Z-024, Z-088).
 *
 * Czytamy: sprzedaż wystawioną od pierwszego dnia poprzedniego miesiąca do 15.
 * dnia miesiąca po miesiącu pliku; zakupy z numerem KSeF z miesiąca pliku;
 * każdą fakturę, której numer jest w pliku, choćby z dawnego miesiąca; korekty
 * wystawione do dziś, bo mogą dotyczyć tych faktur. 15. dzień to termin faktury
 * z art. 106i ust. 1 ustawy o VAT. Faktury spóźnionej, której nie ma też w pliku,
 * ten odczyt nie widzi: pokaże ją kontrola pliku za miesiąc wystawienia.
 *
 * Nic w aplikacji jeszcze tego nie woła. Pierwsza będzie trasa wgrania pliku
 * z ekranu kontroli (Z-032), która ma już odczytany plik.
 *
 * Klient z sesji użytkownika: o tym, czyje faktury widać, decyduje RLS. Błąd
 * odczytu rzuca, bo lista niepełna wyglądałaby jak lista różnic. Faktury bez
 * znanego środowiska KSeF zatrzymują odczyt tak samo jak eksport
 * (`AcceptedInvoiceEnvironmentIncompleteError`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { klucz, poczatekOdczytu, type FakturaKsef, type FakturyFirmy, type KwotyGr, type TrescFaktury } from '@/lib/biuro/kontrola-jpk';
import { shiftMonth } from '@/lib/expenses/month';
import { outgoingRowToPln } from '@/lib/exports/currency-guard';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import { KOLUMNA_NUMERU_Z_ORYGINALU, numerDokumentu } from '@/lib/import/numer-z-importu';
import type { PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { isReceiptInvoiceColumns } from '@/lib/invoices/receipt-invoice';
import { fetchSettledAdvancesTotals, type SettledAdvanceTotals } from '@/lib/invoices/settled-advances';
import { AcceptedInvoiceEnvironmentIncompleteError, assertAcceptedInvoiceEnvironmentComplete } from '@/lib/ksef/accounting-provenance';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { readAllById } from '@/lib/pagination/keyset';

const KOLUMNY =
  `id, direction, ksef_number, internal_number, issue_date, sale_date, net_total, vat_total, currency, origin, ${KOLUMNA_NUMERU_Z_ORYGINALU}, invoice_kind, invoice_type, advance_invoice_ids, ` +
  'buyer_nip, buyer_name:buyer_data->>name, seller_nip, seller_name:seller_data->>name, inbox_seller_name:fa3_data->seller->>name, ' +
  'amounts_unknown:fa3_data->>lineAmountTotalsUnknown, margin:fa3_data->annotations->>marginScheme, fx_rate:fa3_data->exchangeRate, fx_lines:fa3_data->lines, ' +
  'receipt:fa3_data->receipt, ksef_fp:fa3_data->ksefMarkers->>fp, ksef_environment, parent_invoice_id, ' +
  'file_type:fa3_data->parsed->>invoiceTypeCode, metadata_type:fa3_data->>invoiceType, file_lines:fa3_data->parsed->lines, ' +
  'annotations:fa3_data->annotations, annotation_problems:fa3_data->annotationProblems, sale_dates:fa3_data->saleDates, ' +
  'seller_country:seller_data->address->>countryCode, buyer_country:buyer_data->address->>countryCode';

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
  numer_z_oryginalu: string | null;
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
  ksef_environment: string | null;
  parent_invoice_id: string | null;
  /** `RodzajFaktury` z pliku FA(3); import zapisuje uproszczoną (UPR) w `invoice_type` jako VAT. */
  file_type: string | null;
  /** Rodzaj z metadanych skrzynki KSeF, której `invoice_type` to zawsze VAT. */
  metadata_type: string | null;
  file_lines: unknown;
  annotations: unknown;
  annotation_problems: unknown;
  sale_dates: unknown;
  seller_country: string | null;
  buyer_country: string | null;
}

const NIEZNANE: KwotyGr = { nettoGr: null, vatGr: null };

/** Kwoty w złotych tak, jak stoją w ewidencji; czego nie da się ustalić, to `null`, nigdy zero. */
function kwoty(w: WierszFaktury, zaliczki: SettledAdvanceTotals | undefined): KwotyGr {
  if (w.margin || w.amounts_unknown === 'true') return NIEZNANE;
  const nettoGr = groszeZBazy(w.net_total);
  const vatGr = groszeZBazy(w.vat_total);
  if (w.currency?.trim().toUpperCase() !== 'PLN') {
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

// ─── Treść do oceny ─────────────────────────────────────────────

type RodzajDokumentu = Pick<WierszFaktury, 'invoice_kind' | 'invoice_type' | 'file_type' | 'metadata_type'>;

/** Skrzynka zapisuje korektę tylko w metadanych („Kor”, „KorZal”, „VatCorrective”). */
const czyKorekta = (w: RodzajDokumentu): boolean =>
  w.invoice_kind === 'correction' || [w.invoice_type, w.file_type].some((t) => /^KOR/i.test(t ?? '')) || /kor|corr/i.test(w.metadata_type ?? '');
/** Ten sam warunek w zapytaniu; zgodność obu pilnuje test „korektę poznaje tak samo zapytanie i kod”. */
const FILTR_KOREKT = 'invoice_kind.eq.correction,invoice_type.ilike.KOR*,fa3_data->parsed->>invoiceTypeCode.ilike.KOR*,fa3_data->>invoiceType.ilike.*kor*,fa3_data->>invoiceType.ilike.*corr*';

const obiekt = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
/** Bez kodu kraju nie wiemy, czy firma jest polska. */
const polskaFirma = (nip: string | null, kraj: string | null) => (nip ?? '').replace(/\D/g, '').length === 10 && kraj?.trim().toUpperCase() === 'PL';

/**
 * Treść z dokumentu FaktWay albo z pliku FA(3) z importu; `null`, gdy zapis jej nie ma (skrzynka KSeF,
 * import sprzed odczytu adnotacji, JPK_FA, CSV). Brak dnia dostawy to co innego: `dostawa: 'brak'`.
 */
function tresc(w: WierszFaktury): TrescFaktury | null {
  const wlasna = w.origin === 'app';
  const rodzajFaktway = ({ correction: 'KOR', advance: 'ZAL', final: 'ROZ' } as Record<string, string>)[w.invoice_kind];
  const rodzaj = (rodzajFaktway ?? (wlasna ? w.invoice_type : w.file_type))?.trim().toUpperCase();
  const pozycje = wlasna ? w.fx_lines : w.file_lines;
  const stawki = Array.isArray(pozycje) ? pozycje.map((p) => obiekt(p)?.vatRate) : [];
  // `buildInvoiceAnnotations` zapisuje metodę kasową jako `cashMethod: 1` i z tego samego pola generator FA(3) robi P_16.
  // Faktura z FaktWay bez adnotacji ma je wszystkie na „nie”; plik z importu musi je mieć odczytane.
  const adnotacje = obiekt(w.annotations) ?? (wlasna ? {} : null);
  if (!rodzaj || !adnotacje || stawki.length === 0 || !stawki.every((s) => typeof s === 'string')) return null;
  if (Array.isArray(w.annotation_problems) && w.annotation_problems.length > 0) return null;
  if (!wlasna && adnotacje.cashMethod !== 1 && adnotacje.cashMethod !== 2) return null;
  const daty = obiekt(w.sale_dates);
  return {
    rodzaj,
    dostawa: daty?.unclear || daty?.period ? 'niejasna' : w.sale_date ? { dzien: w.sale_date } : 'brak',
    stawki: [...new Set(stawki as string[])],
    waluta: w.currency?.trim().toUpperCase() || 'nieznana',
    polskieFirmy: polskaFirma(w.seller_nip, w.seller_country) && polskaFirma(w.buyer_nip, w.buyer_country),
    metodaKasowa: adnotacje.cashMethod === 1,
    marza: Boolean(w.margin),
    doParagonu: isReceiptInvoiceColumns(w.receipt, w.ksef_fp),
  };
}

// ─── Odczyt ─────────────────────────────────────────────────────

/** Dwa zapisy każdego numeru po 36 znaków mieszczą się w adresie zapytania. */
const NUMEROW_NARAZ = 50;
const paczki = <T>(lista: readonly T[]): T[][] => Array.from({ length: Math.ceil(lista.length / NUMEROW_NARAZ) }, (_, i) => lista.slice(i * NUMEROW_NARAZ, (i + 1) * NUMEROW_NARAZ));

/** Faktury korygowane spoza listy: korekta z FaktWay zna swoją fakturę po `parent_invoice_id`. */
async function numeryKorygowanych(client: SupabaseClient, tenantId: string, environment: string, wiersze: readonly WierszFaktury[]): Promise<Map<string, string | null>> {
  // Gdy poprawiana faktura sama jest korektą, nie wiemy, której faktury dotyczy ta zmiana.
  const numer = (r: RodzajDokumentu & { ksef_number: string | null }) => (czyKorekta(r) ? null : r.ksef_number);
  const znane = new Map(wiersze.map((w) => [w.id, numer(w)]));
  const brakuje = [...new Set(wiersze.flatMap((w) => (czyKorekta(w) && w.parent_invoice_id && !znane.has(w.parent_invoice_id) ? [w.parent_invoice_id] : [])))];
  for (const ids of paczki(brakuje)) {
    const { data, error } = await client
      .from('invoices')
      .select('id, ksef_number, invoice_kind, invoice_type, file_type:fa3_data->parsed->>invoiceTypeCode, metadata_type:fa3_data->>invoiceType')
      .eq('tenant_id', tenantId)
      .eq('ksef_status', 'accepted')
      .eq('ksef_environment', environment)
      .in('id', ids);
    if (error) throw new Error(`Nie można odczytać faktur, których dotyczą korekty: ${error.message}`);
    for (const r of (data ?? []) as unknown as (RodzajDokumentu & { id: string; ksef_number: string | null })[]) znane.set(r.id, numer(r));
  }
  return znane;
}

/**
 * @param miesiac miesiąc pliku, `RRRR-MM`
 * @param plik odczytany plik: jego numery KSeF decydują, które dawne faktury doczytać
 * @param dzis dzień w Polsce, do którego czytamy korekty
 */
export async function czytajFakturyFirmy(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  plik: Pick<PlikJpkV7m, 'sprzedaz' | 'zakupy'>,
  dzis: string = todayInWarsaw(),
): Promise<FakturyFirmy> {
  const environment = requireConfiguredKsefEnvironment();
  const od = poczatekOdczytu(miesiac);
  const doDnia = `${shiftMonth(miesiac, 1)}-15`;
  const miesiacZNumeru = miesiac.replace('-', '');

  const firma = await client.from('tenants').select('nip').eq('id', tenantId).maybeSingle();
  if (firma.error || !firma.data) throw new Error(`Nie można odczytać firmy do kontroli JPK: ${firma.error?.message ?? 'brak dostępu'}`);

  // Firma ma najwyżej jedno biuro (UNIQUE na `tenant_id` w 00243).
  const klient = await client.from('biuro_klienci').select('rodzaj').eq('tenant_id', tenantId).maybeSingle();
  if (klient.error) throw new Error(`Nie można odczytać rodzaju klienta do kontroli JPK: ${klient.error.message}`);

  const przyjete = () => client.from('invoices').select(KOLUMNY).eq('tenant_id', tenantId).eq('ksef_status', 'accepted').not('ksef_number', 'is', null);
  type Zapytanie = ReturnType<typeof przyjete>;
  const odczytane = new Map<string, WierszFaktury>();
  const czytaj = async (co: string, zawez: (q: Zapytanie) => Zapytanie) => {
    const strony = await readAllById<WierszFaktury>(`${co} do kontroli JPK`, (afterId, limit) => {
      let zapytanie = zawez(przyjete());
      if (afterId) zapytanie = zapytanie.gt('id', afterId);
      return zapytanie.order('id', { ascending: true }).limit(limit).returns<WierszFaktury[]>();
    });
    for (const w of strony) odczytane.set(w.id, w);
  };

  await czytaj('sprzedaż', (q) => q.eq('ksef_environment', environment).eq('direction', 'outgoing').gte('issue_date', od).lte('issue_date', doDnia));
  // Numer KSeF ma na początku 10 znaków identyfikatora, a po nich dzień nadania.
  await czytaj('zakupy', (q) => q.eq('ksef_environment', environment).eq('direction', 'incoming').like('ksef_number', `__________-${miesiacZNumeru}%`));

  const mamy = new Set([...odczytane.values()].map((w) => klucz(w.ksef_number)));
  const zPliku = new Set([...plik.sprzedaz, ...plik.zakupy].flatMap((w) => (w.oznaczenie.rodzaj === 'numer' ? [klucz(w.oznaczenie.numer)] : [])));
  for (const numery of paczki([...zPliku].filter((n) => !mamy.has(n)))) {
    // Schemat dopuszcza numer z dodatkową kreską i bez niej, a baza trzyma go tak, jak przyszedł.
    const zapisy = numery.flatMap((n) => [n, n.replace(/-([0-9A-F]{6})([0-9A-F]{6})-/, '-$1-$2-')]);
    await czytaj('faktury z pliku', (q) => q.in('ksef_number', zapisy));
  }
  // Tu bez filtra środowiska: numer z pliku przy fakturze o nieznanym środowisku to nie „numer, którego firma nie ma”.
  if ([...odczytane.values()].some((w) => w.ksef_environment !== environment)) throw new AcceptedInvoiceEnvironmentIncompleteError();

  const najwczesniej = [...odczytane.values()].reduce((dzien, w) => (w.issue_date < dzien ? w.issue_date : dzien), od);
  await czytaj('korekty', (q) => q.eq('ksef_environment', environment).gte('issue_date', najwczesniej).lte('issue_date', dzis).or(FILTR_KOREKT));

  // Faktura bez środowiska wypadłaby z odczytów wyżej bez słowa, więc kontrola obejmuje te same faktury.
  // Pole `wybor` ta funkcja ma od Z-072; z niego korzysta też odczyt po okresie VAT w `lib/exports/data-fetcher.ts`.
  await assertAcceptedInvoiceEnvironmentComplete(client, {
    tenantId, periodStart: najwczesniej, periodEnd: dzis, direction: 'both', environment,
    wybor: {
      filtry: [`issue_date.gte.${najwczesniej},ksef_number.like.__________-${miesiacZNumeru}*`],
      nalezy: (r) => {
        const dane = obiekt(r.fa3_data);
        const rodzaj = { ...r, file_type: (obiekt(dane?.parsed)?.invoiceTypeCode as string | undefined) ?? null, metadata_type: (dane?.invoiceType as string | undefined) ?? null };
        if (czyKorekta(rodzaj) && r.issue_date >= najwczesniej && r.issue_date <= dzis) return true;
        return r.direction === 'outgoing' ? r.issue_date >= od && r.issue_date <= doDnia : (r.ksef_number ?? '').slice(11, 17) === miesiacZNumeru;
      },
    },
  });

  const wiersze = [...odczytane.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const korygowane = await numeryKorygowanych(client, tenantId, environment, wiersze);
  const zaliczki = await fetchSettledAdvancesTotals(client, tenantId, wiersze.filter((w) => w.direction === 'outgoing'));

  const faktury = wiersze.map((w): FakturaKsef => {
    const sprzedaz = w.direction === 'outgoing';
    return {
      kierunek: sprzedaz ? 'sprzedaz' : 'zakupy',
      numerKsef: w.ksef_number,
      numerDokumentu: numerDokumentu(w),
      kontrahent: sprzedaz ? w.buyer_name : (w.seller_name ?? w.inbox_seller_name),
      nipKontrahenta: sprzedaz ? w.buyer_nip : w.seller_nip,
      dataWystawienia: w.issue_date,
      dataSprzedazy: dataSprzedazy(w),
      ...kwoty(w, zaliczki.get(w.id)),
      tresc: tresc(w),
      korekta: czyKorekta(w),
      korygowanyNumerKsef: czyKorekta(w) && w.parent_invoice_id ? (korygowane.get(w.parent_invoice_id) ?? null) : null,
    };
  });
  const rodzaj = (klient.data as Pick<BiuroKlientRow, 'rodzaj'> | null)?.rodzaj;
  return {
    nip: (firma.data as { nip: string | null }).nip, miesiac, faktury,
    rodzaj: rodzaj === 'spolka' || rodzaj === 'dzialalnosc' ? rodzaj : null,
  };
}
