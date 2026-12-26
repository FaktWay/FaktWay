/**
 * Faktury firmy z numerem KSeF do porównania z plikiem JPK_V7M (Z-024, Z-088).
 *
 * Czytamy: sprzedaż wystawioną od pierwszego dnia poprzedniego miesiąca do 15.
 * dnia miesiąca po miesiącu pliku; zakupy z numerem KSeF z miesiąca pliku;
 * każdą fakturę, której numer jest w pliku, choćby z dawnego miesiąca; korekty
 * wystawione do dziś, bo mogą dotyczyć tych faktur. 15. dzień to termin faktury
 * z art. 106i ust. 1 ustawy o VAT. Do oceny korekt z miesiąca pliku i z samego
 * pliku czytamy też faktury, które one poprawiają, i dawniejsze korekty tych
 * faktur: idą do `kontekst`, poza listę do porównania (Z-092). Faktury spóźnionej, której nie ma też w pliku,
 * ten odczyt nie widzi: pokaże ją kontrola pliku za miesiąc wystawienia.
 *
 * Woła to trasa wgrania pliku z ekranu kontroli (`kontrola-jpk-plik.ts`), która ma już odczytany plik.
 *
 * Klient z sesji użytkownika: o tym, czyje faktury widać, decyduje RLS. Błąd
 * odczytu rzuca, bo lista niepełna wyglądałaby jak lista różnic. Faktury bez
 * znanego środowiska KSeF zatrzymują odczyt tak samo jak eksport
 * (`AcceptedInvoiceEnvironmentIncompleteError`).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { dzienNumeru, klucz, poczatekOdczytu, type FakturaKsef, type FakturyFirmy, type KwotyGr, type TrescFaktury } from '@/lib/biuro/kontrola-jpk';
import { celeKorekt, czyKorekta, paczki, zapisyNumeru, type WierszKorekty } from '@/lib/biuro/korygowane-faktury';
import { pozycjeZFaktway, pozycjeZPliku, zmianaPozycji, type PozycjaKorekty, type ZmianaPozycji } from '@/lib/biuro/pozycje-korekty';
import { shiftMonth } from '@/lib/expenses/month';
import { outgoingRowToPln } from '@/lib/exports/currency-guard';
import { correctionStatesOf, dniPozycji } from '@/lib/exports/data-fetcher';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { groszeZBazy } from '@/lib/import/bank/ekran';
import type { CorrectionLine } from '@/lib/import/fa3-parser';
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
  'seller_country:seller_data->address->>countryCode, buyer_country:buyer_data->address->>countryCode, ' +
  'corrected:fa3_data->parsed->correctedInvoices, correction_lines:fa3_data->parsed->correctionLines, corrected_period:fa3_data->parsed->>correctedPeriod, correction_type, ' +
  'lines_before:special_data->correctionData->linesBefore, lines_after:special_data->correctionData->linesAfter, inbox_content:fa3_data->inboxContent';

interface WierszFaktury extends WierszKorekty {
  ksef_number: string;
  internal_number: string | null;
  issue_date: string;
  sale_date: string | null;
  net_total: number | string | null;
  vat_total: number | string | null;
  currency: string | null;
  origin: string;
  numer_z_oryginalu: string | null;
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
  file_lines: unknown;
  annotations: unknown;
  annotation_problems: unknown;
  sale_dates: unknown;
  seller_country: string | null;
  buyer_country: string | null;
  /** Pozycje korekty z pliku (`CorrectionLine`), a przy korekcie z FaktWay jej rodzaj i pozycje przed korektą i po niej. */
  correction_lines: unknown;
  corrected_period: string | null;
  correction_type: string | null;
  lines_before: unknown;
  lines_after: unknown;
  /** Treść z oryginału faktury ze skrzynki KSeF (`lib/ksef/inbox-content.ts`); jej pola trafiają do pól wyżej w `zTresciaSkrzynki`. */
  inbox_content: unknown;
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

/** Ten sam warunek co `czyKorekta`, w zapytaniu; zgodność obu pilnuje test „korektę poznaje tak samo zapytanie i kod”. */
const FILTR_KOREKT = 'invoice_kind.eq.correction,invoice_type.ilike.KOR*,fa3_data->parsed->>invoiceTypeCode.ilike.KOR*,fa3_data->>invoiceType.ilike.*kor*,fa3_data->>invoiceType.ilike.*corr*';

const obiekt = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
/** Bez kodu kraju nie wiemy, czy firma jest polska. */
const polskaFirma = (nip: string | null, kraj: string | null) => (nip ?? '').replace(/\D/g, '').length === 10 && kraj?.trim().toUpperCase() === 'PL';

/** Skrzynka KSeF ma w kolumnach same metadane, więc pola z pliku bierze z `inboxContent`. Inne faktury bez zmian. */
function zTresciaSkrzynki(w: WierszFaktury): WierszFaktury {
  const t = w.origin === 'ksef_inbox' ? obiekt(w.inbox_content) : null;
  if (!t) return w;
  const tekst = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    ...w,
    file_type: tekst(t.invoiceTypeCode), file_lines: t.lines, corrected: t.correctedInvoices ?? null, correction_lines: t.correctionLines ?? null, corrected_period: tekst(t.correctedPeriod),
    annotations: t.annotations ?? null, annotation_problems: t.annotationProblems ?? null, sale_dates: t.saleDates ?? null,
    margin: tekst(obiekt(t.annotations)?.marginScheme), ksef_fp: obiekt(t.ksefMarkers)?.fp === true ? 'true' : null,
    seller_country: tekst(obiekt(t.seller)?.countryCode), buyer_country: tekst(obiekt(t.buyer)?.countryCode),
  };
}

/**
 * Z-158: ostatni dzień dostawy faktury zbiorczej, gdy miesiąc jest pewny; inaczej `null`. Pewny jest tylko, gdy import potwierdził,
 * że odczytał wszystkie daty (`dniPozycji`), a one, razem z dniem z nagłówka, są z jednego miesiąca. Pozycja bez swojego dnia
 * ma dzień z nagłówka, a gdy i jego nie ma, dzień wystawienia, tak jak w `fa3ImportContent`.
 * Skrzynka zapisuje dzień z nagłówka w `headerDay` (`null`: faktura go nie ma); bez tego pola program go nie zna.
 */
function ostatniZDni(w: WierszFaktury, daty: Record<string, unknown>, ilePozycji: number): string | null {
  const dni = dniPozycji(daty);
  if (!dni) return null;
  const naglowek = w.origin === 'ksef_inbox' ? daty.headerDay : w.sale_date;
  if (naglowek !== null && typeof naglowek !== 'string') return null;
  const wszystkie = [...dni, ...(naglowek ? [naglowek] : dni.length < ilePozycji ? [w.issue_date] : [])].sort();
  const ostatni = wszystkie[wszystkie.length - 1];
  return wszystkie[0].slice(0, 7) === ostatni.slice(0, 7) ? ostatni : null;
}

/**
 * Treść z dokumentu FaktWay albo z pliku FA(3) z importu i ze skrzynki KSeF (`lib/ksef/inbox-content.ts`); `null`,
 * gdy zapis jej nie ma (oryginału nie odczytano, import sprzed odczytu adnotacji, JPK_FA, CSV). Brak dnia dostawy to co innego: `dostawa: 'brak'`.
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
  // Dzień z pliku faktury ze skrzynki jest w `saleDates.day`: jej kolumna `sale_date` zostaje bez zmian.
  const niejasna = Boolean(daty?.unclear || daty?.period);
  // Zaliczka i korekta nie mają zapisanego dnia z nagłówka, więc ich dni zostają niejasne.
  const dzien = niejasna
    // `stawki` mają tu po jednym wpisie na każdą pozycję pliku: brak stawki kończy odczyt wyżej.
    ? (daty && rodzaj === 'VAT' ? ostatniZDni(w, daty, stawki.length) : null)
    : w.sale_date ?? (typeof daty?.day === 'string' ? daty.day : null);
  return {
    rodzaj,
    dostawa: dzien ? { dzien } : niejasna ? 'niejasna' : 'brak',
    stawki: [...new Set(stawki as string[])],
    waluta: w.currency?.trim().toUpperCase() || 'nieznana',
    polskieFirmy: polskaFirma(w.seller_nip, w.seller_country) && polskaFirma(w.buyer_nip, w.buyer_country),
    metodaKasowa: adnotacje.cashMethod === 1,
    marza: Boolean(w.margin),
    doParagonu: isReceiptInvoiceColumns(w.receipt, w.ksef_fp),
  };
}

/** Co korekta zmienia w pozycjach (Z-092). Korekta kwotowa i anulowanie z FaktWay mają w dokumencie same różnice. */
function zmiana(w: WierszFaktury, kwotyKorekty: KwotyGr): ZmianaPozycji | null {
  let pozycje: PozycjaKorekty[] = [];
  if (w.origin !== 'app') {
    pozycje = Array.isArray(w.correction_lines) ? pozycjeZPliku(w.correction_lines as CorrectionLine[]) : [];
  } else if (w.correction_type === 'before_after') {
    const stany = correctionStatesOf(w.lines_before, w.lines_after);
    pozycje = stany ? [...pozycjeZFaktway(stany.before, true), ...pozycjeZFaktway(stany.after)] : [];
  } else if (w.correction_type === 'amount_change' || w.correction_type === 'cancellation') {
    pozycje = Array.isArray(w.fx_lines) ? pozycjeZFaktway(w.fx_lines as Parameters<typeof pozycjeZFaktway>[0]) : [];
  }
  return zmianaPozycji(pozycje, kwotyKorekty);
}

// ─── Odczyt ─────────────────────────────────────────────────────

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
  const kontekst = new Map<string, WierszFaktury>();
  const czytaj = async (co: string, zawez: (q: Zapytanie) => Zapytanie, dokad = odczytane) => {
    const strony = await readAllById<WierszFaktury>(`${co} do kontroli JPK`, (afterId, limit) => {
      let zapytanie = zawez(przyjete());
      if (afterId) zapytanie = zapytanie.gt('id', afterId);
      return zapytanie.order('id', { ascending: true }).limit(limit).returns<WierszFaktury[]>();
    });
    for (const w of strony) if (dokad === odczytane || !odczytane.has(w.id)) dokad.set(w.id, zTresciaSkrzynki(w));
  };

  await czytaj('sprzedaż', (q) => q.eq('ksef_environment', environment).eq('direction', 'outgoing').gte('issue_date', od).lte('issue_date', doDnia));
  // Numer KSeF ma na początku 10 znaków identyfikatora, a po nich dzień nadania.
  await czytaj('zakupy', (q) => q.eq('ksef_environment', environment).eq('direction', 'incoming').like('ksef_number', `__________-${miesiacZNumeru}%`));

  const mamy = new Set([...odczytane.values()].map((w) => klucz(w.ksef_number)));
  const zPliku = new Set([...plik.sprzedaz, ...plik.zakupy].flatMap((w) => (w.oznaczenie.rodzaj === 'numer' ? [klucz(w.oznaczenie.numer)] : [])));
  for (const numery of paczki([...zPliku].filter((n) => !mamy.has(n)))) {
    await czytaj('faktury z pliku', (q) => q.in('ksef_number', numery.flatMap(zapisyNumeru)));
  }
  // Tu bez filtra środowiska: numer z pliku przy fakturze o nieznanym środowisku to nie „numer, którego firma nie ma”.
  if ([...odczytane.values()].some((w) => w.ksef_environment !== environment)) throw new AcceptedInvoiceEnvironmentIncompleteError();

  const najwczesniej = [...odczytane.values()].reduce((dzien, w) => (w.issue_date < dzien ? w.issue_date : dzien), od);
  await czytaj('korekty', (q) => q.eq('ksef_environment', environment).gte('issue_date', najwczesniej).lte('issue_date', dzis).or(FILTR_KOREKT));

  const poId = (mapa: Map<string, WierszFaktury>) => [...mapa.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const wiersze = poId(odczytane);
  let korygowane = await celeKorekt(client, { tenantId, environment }, wiersze);

  // Do oceny korekty (Z-092) trzeba znać jej fakturę i każdą inną korektę tej faktury, także sprzed zakresu wyżej.
  const poprawiane = new Set(wiersze.flatMap((w) => {
    const cele = korygowane.get(w.id);
    const wPlikuAlboMiesiacu = zPliku.has(klucz(w.ksef_number)) || w.issue_date.startsWith(miesiac) || dzienNumeru(w.ksef_number)?.startsWith(miesiac);
    return cele && !cele.niepelne && cele.numery.length === 1 && wPlikuAlboMiesiacu ? [klucz(cele.numery[0])] : [];
  }));
  const znane = new Set(wiersze.map((w) => klucz(w.ksef_number)));
  for (const numery of paczki([...poprawiane].filter((n) => !znane.has(n)))) {
    await czytaj('poprawiane faktury', (q) => q.eq('ksef_environment', environment).in('ksef_number', numery.flatMap(zapisyNumeru)), kontekst);
  }
  const odKorekt = [...kontekst.values()].reduce((dzien, w) => (w.issue_date < dzien ? w.issue_date : dzien), najwczesniej);
  if (odKorekt < najwczesniej) {
    await czytaj('dawniejsze korekty', (q) => q.eq('ksef_environment', environment).gte('issue_date', odKorekt).lte('issue_date', najwczesniej).or(FILTR_KOREKT), kontekst);
  }

  // Faktura bez środowiska wypadłaby z odczytów wyżej bez słowa, więc kontrola obejmuje te same faktury.
  // Pole `wybor` ta funkcja ma od Z-072; z niego korzysta też odczyt po okresie VAT w `lib/exports/data-fetcher.ts`.
  const sprawdzSrodowisko = (poczatek: string) => assertAcceptedInvoiceEnvironmentComplete(client, {
    tenantId, periodStart: poczatek, periodEnd: dzis, direction: 'both', environment,
    wybor: {
      filtry: [`issue_date.gte.${poczatek},ksef_number.like.__________-${miesiacZNumeru}*`],
      nalezy: (r) => {
        const dane = obiekt(r.fa3_data);
        const rodzaj = { ...r, file_type: (obiekt(dane?.parsed)?.invoiceTypeCode as string | undefined) ?? null, metadata_type: (dane?.invoiceType as string | undefined) ?? null };
        if (czyKorekta(rodzaj) && r.issue_date >= poczatek && r.issue_date <= dzis) return true;
        return r.direction === 'outgoing' ? r.issue_date >= od && r.issue_date <= doDnia : (r.ksef_number ?? '').slice(11, 17) === miesiacZNumeru;
      },
    },
  });
  await sprawdzSrodowisko(najwczesniej);
  if (odKorekt < najwczesniej) {
    try {
      await sprawdzSrodowisko(odKorekt);
    } catch (blad) {
      // Dawna korekta bez środowiska może dotyczyć tej samej faktury, więc korekty dawnych faktur zostają bez oceny.
      if (!(blad instanceof AcceptedInvoiceEnvironmentIncompleteError)) throw blad;
      kontekst.clear();
    }
  }
  if (kontekst.size > 0) korygowane = await celeKorekt(client, { tenantId, environment }, [...wiersze, ...poId(kontekst)]);

  const zaliczki = await fetchSettledAdvancesTotals(client, tenantId, [...wiersze, ...kontekst.values()].filter((w) => w.direction === 'outgoing'));

  const doPorownania = (w: WierszFaktury): FakturaKsef => {
    const kwotyFaktury = kwoty(w, zaliczki.get(w.id));
    const korekta = czyKorekta(w);
    const sprzedaz = w.direction === 'outgoing';
    return {
      kierunek: sprzedaz ? 'sprzedaz' : 'zakupy',
      numerKsef: w.ksef_number,
      numerDokumentu: numerDokumentu(w),
      kontrahent: sprzedaz ? w.buyer_name : (w.seller_name ?? w.inbox_seller_name),
      nipKontrahenta: sprzedaz ? w.buyer_nip : w.seller_nip,
      dataWystawienia: w.issue_date,
      dataSprzedazy: dataSprzedazy(w),
      ...kwotyFaktury,
      tresc: tresc(w),
      korekta,
      korygowaneNumeryKsef: korygowane.get(w.id)?.numery ?? [],
      korygujeNieznana: korygowane.get(w.id)?.niepelne ?? false,
      ...(korekta ? { zmianaPozycji: zmiana(w, kwotyFaktury), korektaOkresu: Boolean(w.corrected_period) } : {}),
    };
  };
  const rodzaj = (klient.data as Pick<BiuroKlientRow, 'rodzaj'> | null)?.rodzaj;
  return {
    nip: (firma.data as { nip: string | null }).nip, miesiac, faktury: wiersze.map(doPorownania), kontekst: poId(kontekst).map(doPorownania),
    rodzaj: rodzaj === 'spolka' || rodzaj === 'dzialalnosc' ? rodzaj : null,
  };
}
