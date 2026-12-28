import { notFound } from 'next/navigation';

import { ZaplataKosztuKarta } from '@/components/expenses/do-zaplaty/zaplata-kosztu-karta';
import { ExpenseEditForm } from '@/components/expenses/expense-edit-form';
import { PojazdZUeKarta } from '@/components/expenses/pojazd-z-ue-karta';
import { SrodekTrwalyKarta } from '@/components/expenses/srodek-trwaly-karta';
import { ZakupZZagranicyKarta } from '@/components/expenses/zakup-z-zagranicy-karta';
import { powrotDoMiesiacaKlienta, type ParametryPowrotu } from '@/lib/biuro/powrot';
import { listaDoZaplaty, type WierszKosztuDoZaplaty } from '@/lib/expenses/do-zaplaty';
import { canChangeExpensePayment } from '@/lib/expenses/zaplata-kosztu';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { getPageContext } from '@/lib/supabase/page-context';
import { loadKsefCopyView } from '@/lib/expenses/kopia-faktury-ksef-view';
import { loadReceiptMatchView } from '@/lib/expenses/receipt-invoice-match-view';
import { wczytajPoleOdliczenia } from '@/lib/expenses/odliczenie-vat-dane';
import { adresListyKosztow } from '@/lib/expenses/powrot-na-liste';
import { czytajStanPojazdu } from '@/lib/expenses/pojazd-z-ue';
import { czytajDecyzjePrzyKoszcie } from '@/lib/expenses/srodek-trwaly-dane';
import { czyPokazacPoleSprzedawcy, czyPytacOSprzedawce, czytajZapisZakupu, dzienUslugi, rozpoznajZakupZZagranicy } from '@/lib/expenses/zakup-z-zagranicy';
import { createClient } from '@/lib/supabase/server';
import { getExpensePhotoUrl } from '@/lib/storage/expenses';
import { isTenantStoragePath } from '@/lib/storage/tenant-path';

import { ExpenseAcceptance } from './_components/expense-acceptance';
import { ExpenseThread } from './_components/expense-thread';

export const dynamic = 'force-dynamic';

export default async function ExpenseDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Awaited<NonNullable<ParametryPowrotu>> & { lista?: string | string[] }>;
}) {
  const { id } = await params;
  const supabase = await createClient();

  const { data: expense, error } = await supabase
    .from('expenses')
    .select('*')
    .eq('id', id)
    .maybeSingle();

  if (error || !expense) notFound();

  let ksefCurrency: string | null = null;
  let ksefInvoice: WierszKosztuDoZaplaty['faktura'] = null;
  if (expense.source === 'ksef_inbox' && expense.ksef_invoice_id) {
    // `issue_date` (P_1): skutek rachunku spoza wykazu w PIT zależy od dnia wystawienia faktury.
    const { data: invoice } = await supabase
      .from('invoices')
      .select('currency, ksef_number, internal_number, issue_date')
      .eq('id', expense.ksef_invoice_id)
      .eq('tenant_id', expense.tenant_id)
      .maybeSingle();
    ksefCurrency = invoice?.currency ?? null;
    ksefInvoice = invoice ?? null;
  }

  // Krok 1.3 (00175): faktura do paragonu i paragon z NIP (ostrzeżenie albo połączenie).
  // FZ-022, D29 (00215): kopia faktury z KSeF (zadanie „Połącz koszty” albo połączenie), równolegle z paragonem.
  const [receiptMatch, ksefCopy, pojazd, zapisZakupu, srodekTrwaly, powrot] = await Promise.all([
    loadReceiptMatchView(supabase, expense.tenant_id, expense.id),
    loadKsefCopyView(supabase, expense.tenant_id, expense.id),
    czytajStanPojazdu(supabase, expense.id),
    czytajZapisZakupu(supabase, expense.id),
    czytajDecyzjePrzyKoszcie(supabase, expense.tenant_id, expense), // `expense` ma wszystkie kolumny (select *)
    powrotDoMiesiacaKlienta(expense.tenant_id, searchParams),
  ]);
  // Z-101: czy sprzedawca jest spoza Polski; kraj z dokumentu ustawia „Tak”, dopóki nikt nie odpowiedział.
  const zakup = { ...expense, zapis: zapisZakupu === 'blad' ? null : zapisZakupu };
  const zakupZapisane = zapisZakupu === 'blad' ? ('blad' as const) : {
    odpowiedz: zapisZakupu?.odpowiedz ?? (rozpoznajZakupZZagranicy(zakup) === 'zakup' ? ('tak' as const) : null),
    dzienUslugi: dzienUslugi(zakup),
  };

  const odliczenie = await wczytajPoleOdliczenia(supabase, expense, pojazd, zapisZakupu);

  let photoUrl: string | null = null;
  if (
    expense.source === 'ocr_photo' &&
    expense.source_file_path &&
    isTenantStoragePath(expense.source_file_path, expense.tenant_id)
  ) {
    photoUrl = await getExpensePhotoUrl(expense.source_file_path, expense.tenant_id);
  }

  return (
    <>
      <ExpenseEditForm
        expense={expense}
        photoUrl={photoUrl}
        ksefCurrency={ksefCurrency}
        receiptMatch={receiptMatch}
        ksefCopy={ksefCopy}
        powrot={powrot}
        lista={adresListyKosztow((await searchParams)?.lista)}
        odliczenie={odliczenie}
        pojazdSection={
          <>
            <PojazdZUeKarta tenantId={expense.tenant_id} expenseId={expense.id} pojazd={pojazd} />
            {czyPokazacPoleSprzedawcy(pojazd) && czyPytacOSprzedawce(zakup) ? (
              <ZakupZZagranicyKarta tenantId={expense.tenant_id} expenseId={expense.id} zapisane={zakupZapisane} pytanie={rozpoznajZakupZZagranicy(zakup) === 'pytanie'} />
            ) : null}
            {/* Z-106: samochód z innego kraju UE ma swoją sprawę, więc o środek trwały nie pytamy drugi raz. */}
            {pojazd === null || pojazd === 'blad' || pojazd.stan === 'zwykly' ? (
              <SrodekTrwalyKarta tenantId={expense.tenant_id} expenseId={expense.id} decyzja={srodekTrwaly} />
            ) : null}
          </>
        }
        paymentSection={await paymentSection(expense, ksefInvoice)}
      />
      <ExpenseAcceptance expenseId={expense.id} tenantId={expense.tenant_id} opisany={expense.is_reviewed} />
      <ExpenseThread expenseId={expense.id} />
    </>
  );
}

/**
 * Krok 3.4: karta „Płatność”, gdy koszt ma termin, odczytane warunki z pliku
 * KSeF albo dzień zapłaty. Kolumny z 00177 dojdą do `types/database.ts` po
 * wgraniu migracji (typy z produkcji), stąd własny kształt wiersza.
 */
async function paymentSection(
  expense: object,
  faktura: WierszKosztuDoZaplaty['faktura'],
) {
  const row = { ...(expense as Omit<WierszKosztuDoZaplaty, 'faktura'>), faktura };
  if (!row.paid_at && !row.payment_due_date && !row.payment_terms) return null;
  const { role } = await getPageContext();
  const dzis = todayInWarsaw();
  const [koszt] = listaDoZaplaty([row], dzis).pozycje;
  return (
    <ZaplataKosztuKarta
      expenseId={row.id}
      zaplaconoDnia={row.paid_at ?? null}
      koszt={koszt ?? null}
      termin={row.payment_due_date ?? null}
      dzis={dzis}
      mozeOznaczac={canChangeExpensePayment(role)}
    />
  );
}
