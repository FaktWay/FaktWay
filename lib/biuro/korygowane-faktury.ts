/**
 * Które faktury firmy poprawia korekta (Z-090).
 *
 * Korekta z FaktWay zna swoją fakturę po `parent_invoice_id`. Korekta ze skrzynki KSeF i z importu historii ma listę
 * z pliku (`fa3_data.parsed.correctedInvoices`), a fakturę firmy szukamy przy odczycie po numerze KSeF, w tym samym
 * środowisku i kierunku; `parent_invoice_id` się nie zmienia. Czego nie da się powiązać, tego program nie zgaduje
 * po numerze dokumentu: korekta ma wtedy `niepelne`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { klucz } from '@/lib/biuro/kontrola-jpk';
import type { CorrectedInvoiceRef } from '@/lib/import/fa3-parser';

type Kierunek = 'outgoing' | 'incoming';
export interface RodzajDokumentu {
  invoice_kind: string;
  invoice_type: string | null;
  /** `RodzajFaktury` z pliku FA(3); import zapisuje uproszczoną (UPR) w `invoice_type` jako VAT. */
  file_type: string | null;
  /** Rodzaj z metadanych skrzynki KSeF, której `invoice_type` to zawsze VAT. */
  metadata_type: string | null;
}
export type WierszZNumerem = RodzajDokumentu & { id: string; direction: Kierunek; ksef_number: string | null };
export type WierszKorekty = WierszZNumerem & { parent_invoice_id: string | null; corrected: unknown };

export interface CeleKorekty {
  /** Numery KSeF faktur firmy, które ta korekta poprawia. */
  numery: string[];
  /** Któraś z poprawianych faktur jest nieznana: brak listy, brak numeru KSeF, numer spoza faktur firmy albo inna korekta. */
  niepelne: boolean;
}

/** Skrzynka zapisuje korektę tylko w metadanych („Kor”, „KorZal”, „VatCorrective”). */
export const czyKorekta = (w: RodzajDokumentu): boolean =>
  w.invoice_kind === 'correction' || [w.invoice_type, w.file_type].some((t) => /^KOR/i.test(t ?? '')) || /kor|corr/i.test(w.metadata_type ?? '');

/** Dwa zapisy każdego numeru po 36 znaków mieszczą się w adresie zapytania. */
const NUMEROW_NARAZ = 50;
/** Korekta zbiorcza ma w schemacie do 50 000 faktur. Tyle numerów na kierunek szukamy w bazie; reszta zostaje nieznana (`niepelne`). */
export const MAKS_NUMEROW = 1000;
export const paczki = <T>(lista: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(lista.length / NUMEROW_NARAZ) }, (_, i) => lista.slice(i * NUMEROW_NARAZ, (i + 1) * NUMEROW_NARAZ));

/** Schemat dopuszcza numer z dodatkową kreską i bez niej, a baza trzyma go tak, jak przyszedł. Wejście: `klucz(numer)`. */
export const zapisyNumeru = (n: string): string[] => [n, n.replace(/-([0-9A-F]{6})([0-9A-F]{6})-/, '-$1-$2-')];

const zPliku = (v: unknown): CorrectedInvoiceRef[] | null => (Array.isArray(v) && v.length > 0 ? (v as CorrectedInvoiceRef[]) : null);

/** @param znane odczytane już faktury firmy z tego środowiska; o pozostałe funkcja pyta bazę */
export async function celeKorekt(
  client: SupabaseClient,
  { tenantId, environment }: { tenantId: string; environment: string },
  znane: readonly WierszKorekty[],
): Promise<Map<string, CeleKorekty>> {
  // Gdy poprawiana faktura sama jest korektą, nie wiemy, której faktury dotyczy ta zmiana.
  const numer = (r: WierszZNumerem) => (czyKorekta(r) ? null : r.ksef_number);
  const poId = new Map<string, string | null>();
  const poNumerze = new Map<string, string | null>();
  const adres = (kierunek: Kierunek, n: string) => `${kierunek} ${klucz(n)}`;
  const zapamietaj = (r: WierszZNumerem) => {
    poId.set(r.id, numer(r));
    if (!r.ksef_number) return;
    // Baza nie pilnuje, żeby numer był jeden: gdy choć jedna kopia jest korektą, faktura jest nieznana, niezależnie od kolejności.
    const miejsce = adres(r.direction, r.ksef_number);
    poNumerze.set(miejsce, poNumerze.get(miejsce) === null ? null : numer(r));
  };
  znane.forEach(zapamietaj);

  // Od najkrótszych list: jedna wielka korekta zbiorcza nie zabiera limitu numerów pozostałym.
  const korekty = znane.filter(czyKorekta).map((w) => ({ w, lista: zPliku(w.corrected) })).sort((a, b) => (a.lista?.length ?? 0) - (b.lista?.length ?? 0));
  const doczytaj = async (kolumna: 'id' | 'ksef_number', wartosci: readonly string[], kierunek?: Kierunek) => {
    let zapytanie = client
      .from('invoices')
      .select('id, direction, ksef_number, invoice_kind, invoice_type, file_type:fa3_data->parsed->>invoiceTypeCode, metadata_type:fa3_data->>invoiceType')
      .eq('tenant_id', tenantId).eq('ksef_status', 'accepted').eq('ksef_environment', environment);
    if (kierunek) zapytanie = zapytanie.eq('direction', kierunek);
    const { data, error } = await zapytanie.in(kolumna, wartosci);
    if (error) throw new Error(`Nie można odczytać faktur, których dotyczą korekty: ${error.message}`);
    ((data ?? []) as unknown as WierszZNumerem[]).forEach(zapamietaj);
  };
  const rodzice = new Set(korekty.flatMap(({ w }) => (w.parent_invoice_id && !poId.has(w.parent_invoice_id) ? [w.parent_invoice_id] : [])));
  for (const ids of paczki([...rodzice])) await doczytaj('id', ids);
  for (const kierunek of ['outgoing', 'incoming'] as const) {
    const numery = new Set(korekty.flatMap(({ w, lista }) => (w.direction === kierunek ? (lista ?? []) : [])
      .flatMap((r) => (r.ksefNumber && !poNumerze.has(adres(kierunek, r.ksefNumber)) ? [klucz(r.ksefNumber)] : []))));
    for (const paczka of paczki([...numery].slice(0, MAKS_NUMEROW))) await doczytaj('ksef_number', paczka.flatMap(zapisyNumeru), kierunek);
  }

  return new Map(korekty.map(({ w, lista }) => {
    const cele = lista
      ? lista.map((r) => (r.ksefNumber ? (poNumerze.get(adres(w.direction, r.ksefNumber)) ?? null) : null))
      : [w.parent_invoice_id ? (poId.get(w.parent_invoice_id) ?? null) : null];
    return [w.id, { numery: [...new Set(cele.filter((n) => n !== null))], niepelne: cele.includes(null) }];
  }));
}
