/**
 * Pliki JPK_V7M(3) biura demo (Z-038): spółka bez jednej faktury sprzedaży
 * i działalność z kontem klienta, w której plik ma wszystko.
 *
 * Treść wynika z tych samych dokumentów, które skrypt wpisuje do bazy
 * (`dokumentyFirmy`), więc numery KSeF i kwoty w pliku i w bazie są te same.
 * To pliki na pokaz, do kontroli w panelu biura. Nie wysyła się ich do urzędu.
 */

import { accessSync, constants, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { generateJpkV7m } from '../../lib/exports/jpk-v7m-generator';
import { validateJpkV7m } from '../../lib/exports/jpk-v7m-validator';
import { monthRange } from '../../lib/expenses/month';
import type { KsefEnvironment } from '../../types/ksef';

// eslint-disable-next-line no-restricted-imports -- jak w biuro-demo.ts
import { FIRMY_DEMO, NR_KLIENTA, NR_SPOLKI_JPK } from '../../lib/demo/biuro/dane';
// eslint-disable-next-line no-restricted-imports -- jak w biuro-demo.ts
import { dokumentyFirmy } from '../../lib/demo/biuro/dokumenty';

/** Która z kolei faktura sprzedaży miesiąca nie trafia do pliku spółki. */
const POMINIETA = 40;
/** Schemat wymaga prawdziwego kodu urzędu, a firma i osoba są zmyślone. */
const KOD_URZEDU = '0271';
const EMAIL = 'jpk-demo@ksef-saas.test';
const OSOBA = { firstName: 'Jan', lastName: 'Przykładowy', birthDate: '1985-05-05' };

export interface SciezkiJpk {
  /** `--plik-jpk` */
  spolka?: string;
  /** `--plik-jpk-klient` */
  klient?: string;
}

async function plikJpk(nr: number, miesiac: string, srodowisko: KsefEnvironment, bezFaktury?: number): Promise<string> {
  const firma = FIRMY_DEMO[nr]!;
  const { from, to } = monthRange(miesiac);
  const { faktury, koszty } = dokumentyFirmy(nr, miesiac, srodowisko);
  const numery = new Map(faktury.map((f) => [f.id, f.ksef_number]));
  const wMiesiacu = (d: { issue_date: string }) => d.issue_date.startsWith(miesiac);
  const sprzedaz = faktury.filter((f) => f.direction === 'outgoing' && wMiesiacu(f));

  const xml = generateJpkV7m({
    issuer: {
      nip: firma.nip, name: firma.nazwa, email: EMAIL, taxOfficeCode: KOD_URZEDU,
      ...(firma.rodzaj === 'dzialalnosc' ? { naturalPerson: OSOBA } : {}),
    },
    periodStart: from,
    periodEnd: to,
    issuedInvoices: sprzedaz.filter((_, i) => i + 1 !== bezFaktury).map((f) => ({
      invoiceNumber: f.internal_number, ksefNumber: f.ksef_number, currency: f.currency, invoiceType: f.invoice_kind,
      issueDate: f.issue_date, saleDate: f.sale_date, buyerNip: f.buyer_nip, buyerName: f.buyer_data.name,
      netTotal: f.net_total, vatTotal: f.vat_total, grossTotal: f.gross_total,
      lines: f.fa3_data.parsed.lines.map((l) => ({ ...l, vatAmount: f.vat_total })),
    })),
    expenses: koszty.filter(wMiesiacu).map((k) => ({
      id: k.id, issueDate: k.issue_date, documentNumber: k.document_number, documentType: k.document_type,
      sellerName: k.seller_name, sellerNip: k.seller_nip, sellerAddress: null,
      netAmount: k.net_amount, vatAmount: k.vat_amount, grossAmount: k.gross_amount, vatDeductibleAmount: k.vat_deductible_amount,
      kpirColumn: k.kpir_column, categoryLabel: k.category_label, ksefNumber: k.ksef_invoice_id && numery.get(k.ksef_invoice_id),
    })),
  });
  const { valid, errors } = await validateJpkV7m(xml);
  if (!valid) throw new Error(`Plik JPK_V7M firmy „${firma.nazwa}” nie przechodzi schematu: ${errors.join('; ')}`);
  return xml;
}

/**
 * Buduje pliki, sprawdza schemat i foldery. Na dysk zapisuje dopiero oddana funkcja: woła się ją po wpisaniu
 * dokumentów do bazy, a zwraca zapisane ścieżki.
 */
export async function przygotujPlikiJpk(sciezki: SciezkiJpk, miesiac: string, srodowisko: KsefEnvironment): Promise<() => string[]> {
  if (sciezki.spolka !== undefined && sciezki.klient !== undefined && resolve(sciezki.spolka) === resolve(sciezki.klient)) {
    throw new Error('--plik-jpk i --plik-jpk-klient wskazują ten sam plik. Podaj dwie różne ścieżki.');
  }
  const pliki: Array<[sciezka: string, xml: string]> = [];
  if (sciezki.spolka !== undefined) pliki.push([sciezki.spolka, await plikJpk(NR_SPOLKI_JPK, miesiac, srodowisko, POMINIETA)]);
  if (sciezki.klient !== undefined) pliki.push([sciezki.klient, await plikJpk(NR_KLIENTA, miesiac, srodowisko)]);
  for (const [sciezka] of pliki) accessSync(dirname(resolve(sciezka)), constants.W_OK);
  return () => pliki.map(([sciezka, xml]) => {
    writeFileSync(sciezka, xml);
    return sciezka;
  });
}
