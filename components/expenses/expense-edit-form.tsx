'use client';

import { useState, useTransition, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  RiArrowLeftLine,
  RiDeleteBinLine,
  RiLoader4Line,
  RiSave3Line,
  RiSparkling2Line,
} from '@remixicon/react';
import { toast } from 'sonner';

import {
  deleteExpenseAction,
  reviewExpenseAction,
} from '@/app/actions/expenses';
import {
  documentLabel,
  kpirShortLabel,
  NO_CATEGORY,
  plDate,
  REVIEW_LABELS,
  REVIEW_STYLES,
  sourceLabel,
  sourceStyle,
} from '@/components/expenses/finora/labels';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Textarea } from '@/components/ui/textarea';
import { PowrotDoMiesiaca } from '@/components/biuro/powrot-do-miesiaca';
import { KopiaKsefAlert } from '@/components/expenses/kopia-ksef-alert';
import { errorIdFor, fieldErrorProps } from '@/components/invoices/invoice-form-parts/field-error-text';
import { ReceiptMatchAlert } from '@/components/expenses/receipt-match-alert';
import { hasKsefCurrencyRate } from '@/lib/expenses/ksef-currency-review';
import type { KsefCopyView } from '@/lib/expenses/kopia-faktury-ksef-view';
import type { ReceiptMatchView } from '@/lib/expenses/receipt-invoice-match-view';
import { uslugaBezOdliczenia } from '@/lib/categorization/bez-odliczenia-vat';
import { bladOdliczenia, czyZeroDoSprawdzenia, proponowaneOdliczenie, zdanieMinionyMiesiac, ZDANIE_BEZ_ODLICZENIA, ZDANIE_OBCA_WALUTA, ZDANIE_SPRAWDZ_ZERO, type PoleOdliczenia } from '@/lib/expenses/odliczenie-vat';
import { bladSumyKwot, bruttoPoPoprawce } from '@/lib/expenses/suma-kwot';
import { costDocumentType, documentAllowsVatDeduction, vatDeductionForDocument } from '@/lib/expenses/vat-deduction-document';
import { ocrAmountsAwaitingPln, ocrDocumentGross, ocrForeignCurrency } from '@/lib/expenses/ocr-currency-review';
import { isAutoCategorized, nazwaMetody } from '@/lib/categorization/methods';
import { companyInitials, shortenLegalForm } from '@/lib/format/legal-form';
import { formatPlMoney } from '@/lib/format/pl';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { cn } from '@/lib/utils';
import type { ExpenseRow } from '@/components/expenses/expenses-list';
import type { Database } from '@/types/database';

type KpirColumn = Database['public']['Enums']['kpir_column'];

const KPIR_OPTIONS: { value: KpirColumn; label: string }[] = [
  { value: 'col_7', label: 'Kol. 7' },
  { value: 'col_8', label: 'Kol. 8' },
  { value: 'col_10', label: 'Kol. 10 — Towary handlowe i materiały' },
  { value: 'col_11', label: 'Kol. 11 — Koszty uboczne zakupu' },
  { value: 'col_12', label: 'Kol. 12 — Wynagrodzenia' },
  { value: 'col_13', label: 'Kol. 13 — Pozostałe wydatki' },
  { value: 'col_15', label: 'Kol. 15 — Koszty B+R' },
  { value: 'col_16', label: 'Kol. 16' },
];

const KPIR_VALUE_SET = new Set<string>(KPIR_OPTIONS.map((o) => o.value));

const COMMON_CATEGORIES = [
  'Paliwo',
  'Telekomunikacja',
  'Oprogramowanie',
  'Marketing',
  'Materiały biurowe',
  'Reprezentacja',
  'Podróże służbowe',
  'Usługi obce',
  'Energia',
  'Czynsz',
  'Pozostałe wydatki',
];

function normalizeKpirColumn(raw: string | null): KpirColumn {
  if (raw && KPIR_VALUE_SET.has(raw)) return raw as KpirColumn;
  return 'col_13';
}

interface ExpenseEditFormProps {
  expense: ExpenseRow;
  photoUrl: string | null;
  ksefCurrency: string | null;
  /** Krok 3.4: karta „Płatność” na końcu kolumny kart (decyzja D1: nowa sekcja, nic nie przestawione). */
  paymentSection?: ReactNode;
  /** Krok 1.3 (00175): połączenie faktury do paragonu z paragonem z NIP. */
  receiptMatch?: ReceiptMatchView | null;
  /** FZ-022, D29 (00215): kopia faktury z KSeF (zadanie „Połącz koszty” albo połączenie). */
  ksefCopy?: KsefCopyView | null;
  /** Z-093: przełącznik „Samochód z innego kraju UE” pod kategorią KPiR. */
  pojazdSection?: ReactNode;
  /** Z-116: adres „Miesiąca klienta”, z którego biuro otworzyło koszt; bez niego powrót i zapis prowadzą do listy. */
  powrot?: string | null;
  /** Z-179: adres listy, z której otwarto koszt (`adresListyKosztow`). */
  lista?: string;
  /** Z-156: pole „VAT do odliczenia”; `null`, gdy firma albo dokument odliczenia nie daje. */
  odliczenie?: PoleOdliczenia | null;
}

interface FormState {
  seller_name: string;
  seller_nip: string;
  document_number: string;
  issue_date: string;
  /** Kwoty tak, jak stoją w polach: wyczyszczone pole zostaje puste, a nie zamienia się w 0 (Z-179). */
  net_amount: string;
  vat_amount: string;
  gross_amount: string;
  kpir_column: KpirColumn;
  category_label: string;
  is_deductible: boolean;
  notes: string;
}

type PoleKwoty = 'net_amount' | 'vat_amount' | 'gross_amount';

const POLA_KWOT: { pole: PoleKwoty; id: string; nazwa: string; brak: string }[] = [
  { pole: 'net_amount', id: 'expense-net', nazwa: 'Netto', brak: 'Wpisz kwotę netto.' },
  { pole: 'vat_amount', id: 'expense-vat', nazwa: 'VAT', brak: 'Wpisz kwotę VAT, a gdy jej nie ma, 0.' },
  { pole: 'gross_amount', id: 'expense-gross', nazwa: 'Brutto', brak: 'Wpisz kwotę brutto.' },
];

const pusta = (kwota: string) => kwota.trim() === '';

function buildInitialForm(expense: ExpenseRow): FormState {
  return {
    seller_name: expense.seller_name,
    seller_nip: expense.seller_nip?.replace(/\D/g, '') ?? '',
    document_number: expense.document_number ?? '',
    issue_date: expense.issue_date,
    net_amount: String(Number(expense.net_amount)),
    vat_amount: String(Number(expense.vat_amount)),
    gross_amount: String(Number(expense.gross_amount)),
    kpir_column: normalizeKpirColumn(expense.kpir_column),
    category_label: expense.category_label ?? 'Pozostałe wydatki',
    is_deductible: expense.is_deductible,
    notes: expense.notes ?? '',
  };
}

export function ExpenseEditForm({ expense, photoUrl, ksefCurrency, paymentSection, receiptMatch = null, ksefCopy = null, pojazdSection, powrot = null, lista = '/expenses', odliczenie = null }: ExpenseEditFormProps) {
  const poZapisie = powrot ?? lista;
  const router = useRouter();
  const [form, setForm] = useState<FormState>(() => buildInitialForm(expense));
  const [confirmedForeignCurrency, setConfirmedForeignCurrency] = useState(false);
  const [confirmedPln, setConfirmedPln] = useState(false);
  const [wpisaneOdliczenie, setWpisaneOdliczenie] = useState<string | null>(null);
  /** Po pierwszej próbie zapisu pola pokazują, czego brakuje i co się nie zgadza. */
  const [pokazBledyKwot, setPokazBledyKwot] = useState(false);
  const [bruttoReczne, setBruttoReczne] = useState(false);
  const [isSaving, startSave] = useTransition();
  const [isDeleting, startDelete] = useTransition();

  // Puste pole liczy się tu jak 0, ale takiej kwoty nie da się zapisać (`handleSave`).
  const vatZPola = Number(form.vat_amount);
  const bruttoZPola = Number(form.gross_amount);

  const currency = ksefCurrency?.trim().toUpperCase();
  const ksefCurrencyUnknown = expense.source === 'ksef_inbox' && (!currency || !/^[A-Z]{3}$/.test(currency));
  const foreignKsef = expense.source === 'ksef_inbox' && !ksefCurrencyUnknown && currency !== 'PLN';
  const hasKsefRate = foreignKsef && hasKsefCurrencyRate(
    expense.ocr_extracted_data,
    currency ?? '',
    form.issue_date,
  );
  // E17b: koszt OCR w walucie bez kursu NBP ma kwoty w walucie dokumentu,
  // dopóki klient nie wpisze złotych i tego nie potwierdzi (serwer pilnuje
  // tego samego w `reviewExpenseAction`).
  const isKsefExpense = expense.source === 'ksef_inbox' || expense.ksef_invoice_id !== null;
  const ocrCurrency = isKsefExpense ? null : ocrAmountsAwaitingPln(expense.ocr_extracted_data);
  const amountsUnit = ocrCurrency !== null && !confirmedPln ? ocrCurrency : 'zł';
  const documentGross = ocrCurrency !== null ? ocrDocumentGross(expense.ocr_extracted_data) : null;
  const grossSameAsDocument =
    confirmedPln && documentGross !== null && documentGross !== 0 && bruttoZPola === documentGross;
  // Wiersze sprzed E17b: koszt już w KPiR (stary checkbox) albo z kwotami
  // poprawionymi ręcznie. Kwoty mogą być w złotych, ale nikt tego nie
  // potwierdził, więc tekst nie twierdzi ani jednego, ani drugiego.
  const ocrInKpir = ocrCurrency !== null && expense.is_deductible;
  const ocrAmountsEdited =
    ocrCurrency !== null && documentGross !== null && Number(expense.gross_amount) !== documentGross;

  // Jednostka kwoty w karcie szczegółów: bez potwierdzonego kursu w kolumnie
  // zostaje kwota w walucie faktury KSeF (runner kategoryzacji) albo
  // dokumentu OCR, więc „zł” tylko dla PLN albo po przeliczeniu.
  const grossUnit = ksefCurrencyUnknown
    ? '(waluta do wyjaśnienia)'
    : foreignKsef && !hasKsefRate
      ? currency
      : ocrCurrency ?? 'zł';

  // Z-179: netto i VAT dają brutto, tak samo pilnuje serwer. Faktura z KSeF w walucie bez kursu i potwierdzenia może mieć VAT
  // w złotych, a netto i brutto w walucie, więc jej kwot nie dodajemy.
  const kwotyWRoznychWalutach = ksefCurrencyUnknown || (foreignKsef && (!hasKsefRate || !confirmedForeignCurrency));
  const zapisaneKwoty = { net: Number(expense.net_amount), vat: Number(expense.vat_amount), gross: Number(expense.gross_amount) };
  const bladSumy = kwotyWRoznychWalutach || POLA_KWOT.some(({ pole }) => pusta(form[pole]))
    ? null
    : bladSumyKwot(zapisaneKwoty, { net: Number(form.net_amount), vat: vatZPola, gross: bruttoZPola });

  /** Brutto liczy się z netto i VAT, dopóki człowiek nie wpisze go sam. */
  const zBrutto = (nowe: FormState): FormState => {
    if (bruttoReczne || pusta(nowe.net_amount) || pusta(nowe.vat_amount)) return nowe;
    const brutto = bruttoPoPoprawce(zapisaneKwoty, Number(nowe.net_amount), Number(nowe.vat_amount));
    return brutto === null ? nowe : { ...nowe, gross_amount: String(brutto) };
  };
  const zmienKwote = (pole: PoleKwoty, tekst: string) => {
    const nowe = { ...form, [pole]: tekst };
    if (pole === 'gross_amount') setBruttoReczne(!pusta(tekst));
    setForm(pole === 'gross_amount' || kwotyWRoznychWalutach ? nowe : zBrutto(nowe));
  };

  const confidence = Number(expense.categorization_confidence ?? 0);
  const method = expense.categorization_method;
  const wasAutoClassified = isAutoCategorized(method);

  // Z-156: dopóki nikt nie wpisze kwoty, pole pokazuje propozycję programu (warunek waluty ten sam co w `reviewExpense`). Do zapisu
  // idzie, gdy ktoś ją wpisał, gdy różni się od zapisanej albo gdy zmienił się VAT; inaczej zapis nie rusza odliczenia.
  const poleOdliczenia = odliczenie !== null && amountsUnit === 'zł' && !ksefCurrencyUnknown && (!foreignKsef || hasKsefRate) &&
    documentAllowsVatDeduction({ documentType: costDocumentType(expense), issueDate: form.issue_date, grossAmount: bruttoZPola });
  const obcaWaluta = !isKsefExpense && ocrForeignCurrency(expense.ocr_extracted_data) !== null;
  const vatPrzed = Number(expense.vat_amount);
  const zapisaneOdliczenie = Number(expense.vat_deductible_amount ?? 0);
  const wyliczoneOdliczenie = !poleOdliczenia || ocrCurrency !== null ? 0 : proponowaneOdliczenie(
    { vat: vatPrzed, deductible: zapisaneOdliczenie },
    { vat: vatZPola, sprzedawca: form.seller_name },
    // Faktura z KSeF w walucie: kwotę ustala przegląd, więc program niczego nie proponuje.
    { ...odliczenie, ustalone: odliczenie.ustalone || foreignKsef }, obcaWaluta,
  );
  const odliczenieTekst = wpisaneOdliczenie ?? String(wyliczoneOdliczenie);
  const kwotaOdliczenia = odliczenieTekst.trim() === '' ? NaN : Number(odliczenieTekst);
  const wysylaOdliczenie = poleOdliczenia && (wpisaneOdliczenie !== null || (ocrCurrency === null && wyliczoneOdliczenie !== zapisaneOdliczenie) || vatZPola !== vatPrzed);
  const bladPolaOdliczenia = wysylaOdliczenie ? bladOdliczenia(kwotaOdliczenia, vatZPola) : null;
  const bezOdliczenia = poleOdliczenia && uslugaBezOdliczenia({ sprzedawca: form.seller_name, pozycje: odliczenie.pozycje }) !== null;
  const zdanieOdliczenia = kwotaOdliczenia !== 0 || vatZPola === 0
    ? null
    : obcaWaluta || foreignKsef ? ZDANIE_OBCA_WALUTA : bezOdliczenia ? ZDANIE_BEZ_ODLICZENIA
      : poleOdliczenia && czyZeroDoSprawdzenia(expense.seller_name, form.seller_name, odliczenie) ? ZDANIE_SPRAWDZ_ZERO : null;
  const zdanieOkresu = wysylaOdliczenie && kwotaOdliczenia !== zapisaneOdliczenie ? zdanieMinionyMiesiac(expense.issue_date, todayInWarsaw()) : null;

  const handleSave = () => {
    const brak = POLA_KWOT.find(({ pole }) => pusta(form[pole]));
    if (brak || bladSumy) {
      setPokazBledyKwot(true);
      document.getElementById(brak?.id ?? 'expense-gross')?.focus();
      return;
    }
    if (bladPolaOdliczenia) {
      document.getElementById('expense-vat-deductible')?.focus();
      return;
    }
    startSave(async () => {
      const result = await reviewExpenseAction(expense.id, {
        seller_name: form.seller_name,
        seller_nip: form.seller_nip === '' ? null : form.seller_nip,
        document_number: form.document_number.trim() || undefined,
        issue_date: form.issue_date,
        net_amount: Number(form.net_amount),
        vat_amount: vatZPola,
        gross_amount: bruttoZPola,
        kpir_column: form.kpir_column,
        category_label: form.category_label,
        is_deductible: form.is_deductible,
        confirmForeignCurrencyReview: foreignKsef && confirmedForeignCurrency,
        ...(wysylaOdliczenie ? { vat_deductible_amount: kwotaOdliczenia } : {}),
        // Tylko dla kosztu OCR bez kursu: ścisły schemat KSeF odrzuca to pole.
        ...(ocrCurrency !== null ? { confirmPlnAmounts: confirmedPln } : {}),
        notes: form.notes.trim() ? form.notes.trim() : undefined,
      });

      if (result.success) {
        toast.success('Zapisano wydatek');
        router.push(poZapisie);
      } else {
        toast.error(result.error);
      }
    });
  };

  const handleDelete = () => {
    if (!window.confirm('Usunąć ten wydatek?')) return;
    startDelete(async () => {
      const result = await deleteExpenseAction(expense.id);
      if (result.success) {
        toast.success('Usunięto');
        router.push(poZapisie);
      } else {
        toast.error(result.error);
      }
    });
  };

  // Krok 1.3: paragon z NIP z datą od 1.01.2027 nie daje odliczenia VAT. Data
  // z formularza, bo klient może ją poprawić; bez VAT do odliczenia (np. firma
  // zwolniona) nie ma czego tracić, więc informacji nie ma.
  // Paragon zastąpiony fakturą do paragonu (00175): prośba o fakturę jest już
  // zbędna, a powrót do KPiR tylko przez rozłączenie na stronie faktury.
  const linkedReceipt = receiptMatch?.role === 'receipt' && receiptMatch.state === 'linked';
  // Kopia połączona z fakturą z KSeF (00215): powrót do KPiR tylko przez „Rozłącz” na stronie faktury z KSeF.
  const linkedCopy = ksefCopy?.role === 'copy' && ksefCopy.state === 'linked';
  const vatRule = vatDeductionForDocument({
    documentType: costDocumentType(expense),
    issueDate: form.issue_date,
    grossAmount: expense.gross_amount,
  });
  const receiptNotice =
    !linkedReceipt && !vatRule.deductible && Number(expense.vat_deductible_amount ?? 0) !== 0 ? vatRule.notice : null;

  const reviewStatus = expense.is_reviewed ? 'reviewed' : 'unreviewed';
  const deductibleToggleDisabled =
    (foreignKsef && !hasKsefRate && !form.is_deductible) ||
    (ksefCurrencyUnknown && !form.is_deductible) ||
    (linkedReceipt && !form.is_deductible) ||
    (linkedCopy && !form.is_deductible) ||
    (ocrCurrency !== null && !confirmedPln && !form.is_deductible);
  const savesOutsideKpir =
    ((foreignKsef || ksefCurrencyUnknown) && !form.is_deductible && !confirmedForeignCurrency) ||
    (ocrCurrency !== null && !confirmedPln && !form.is_deductible);

  // Oprawa: karta szczegółów jak Finora `transaction-detail-sheet.tsx`
  // (kwota + status, sprzedawca z awatarem, wiersze etykieta → wartość),
  // pod nią karty formularza. Logika zapisu, usuwania, waluty KSeF i zdjęcia
  // bez zmian (plan Finora §2.2, E6).
  return (
    <div className="space-y-6 pb-32">
      {powrot ? (
        <PowrotDoMiesiaca href={powrot} />
      ) : (
        <Link
          href={lista}
          className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-sm transition-colors"
        >
          <RiArrowLeftLine className="size-3.5" />
          Wydatki
        </Link>
      )}

      <div>
        <h1 className="text-2xl font-semibold">
          {!expense.is_reviewed ? 'Zaakceptuj wydatek' : 'Edytuj wydatek'}
        </h1>
        <p className="text-muted-foreground text-sm">
          {!expense.is_reviewed
            ? 'Sprawdź dane rozpoznane automatycznie i zatwierdź'
            : 'Wprowadź zmiany w wydatku'}
        </p>
      </div>

      {ksefCurrencyUnknown ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>
            Nie można potwierdzić waluty faktury KSeF. Sprawdź dane źródłowe.
            Jeśli ten koszt jest już w KPiR, możesz go wyłączyć i zostawić do ręcznego wyjaśnienia.
          </AlertDescription>
        </Alert>
      ) : null}

      {foreignKsef ? (
        <Alert role="alert" className="border-amber-600/30">
          <AlertTitle>Faktura w {currency} wymaga ręcznego uzgodnienia.</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>
              Kwoty na ekranie mogą nie sumować się do brutto: KSeF podaje VAT już w PLN,
              a netto i brutto w walucie faktury. Porównaj oryginalny XML, kurs NBP i kwoty PLN
              przed włączeniem wydatku do KPiR.
            </p>
            {!hasKsefRate ? (
              <p className="text-foreground font-medium">
                Brak potwierdzonego kursu przy tym koszcie. Kwoty netto i brutto mogą nadal być w {currency};
                nie można włączyć ich do KPiR. Możesz zapisać wydatek poza KPiR, aby pozostał do sprawdzenia.
              </p>
            ) : (
              <label className="text-foreground flex cursor-pointer items-start gap-2">
                <Checkbox
                  checked={confirmedForeignCurrency}
                  onCheckedChange={(checked) => {
                    setConfirmedForeignCurrency(checked === true);
                    // Potwierdzone złote: VAT poprawiony wcześniej wchodzi teraz do brutto.
                    if (checked === true) setForm(zBrutto(form));
                  }}
                  className="mt-0.5"
                />
                <span>Sprawdziłem XML, kurs i kwoty PLN; świadomie zatwierdzam ten wydatek.</span>
              </label>
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {receiptNotice ? (
        <Alert className="border-amber-600/30">
          <AlertTitle>{receiptNotice.title}</AlertTitle>
          <AlertDescription>
            <p>{receiptNotice.body}</p>
          </AlertDescription>
        </Alert>
      ) : null}

      {ocrCurrency !== null ? (
        <Alert role="alert" className="border-amber-600/30">
          <AlertTitle>
            {ocrInKpir
              ? `Wydatek jest w KPiR, a kwoty mogą być w ${ocrCurrency}.`
              : ocrAmountsEdited
                ? `Kwoty mogą być w ${ocrCurrency}, nie w złotych.`
                : `Kwoty z dokumentu są w ${ocrCurrency}, nie w złotych.`}
          </AlertTitle>
          <AlertDescription className="space-y-3">
            <p>
              {ocrInKpir
                ? `Przy tym wydatku nie ma kursu NBP ani potwierdzenia, że kwoty są w złotych, a KPiR liczy je jak złote. Jeśli są już w złotych, zaznacz to w sekcji Kwoty. Jeśli nie, przelicz je albo wyłącz wydatek z KPiR.`
                : ocrAmountsEdited
                  ? `Kwoty zmieniono ręcznie, ale nikt nie potwierdził, że są w złotych. Jeśli są, zaznacz to w sekcji Kwoty. Do tego czasu wydatek jest poza KPiR.`
                  : `Nie było kursu NBP dla ${ocrCurrency}, więc FaktWay nie przeliczył kwot i wydatek jest poza KPiR.`}
            </p>
            <p>
              Przelicz netto, VAT i brutto po kursie średnim NBP z ostatniego dnia roboczego przed datą
              dokumentu, wpisz je w sekcji Kwoty i zaznacz, że są w złotych. Wtedy wydatek wejdzie do KPiR.
              Zapis poza KPiR bez tego potwierdzenia zostawia wydatek do opisania. VAT z dokumentu
              w walucie obcej nie jest odliczany automatycznie.
            </p>
          </AlertDescription>
        </Alert>
      ) : null}

      {receiptMatch ? <ReceiptMatchAlert match={receiptMatch} /> : null}
      {ksefCopy ? <KopiaKsefAlert copy={ksefCopy} /> : null}

      {wasAutoClassified ? (
        <Alert
          className={cn(
            confidence >= 0.9
              ? 'border-green-600/30'
              : confidence >= 0.7
                ? 'border-primary/30'
                : 'border-amber-600/30',
          )}
        >
          <RiSparkling2Line
            className={cn(
              confidence >= 0.9
                ? 'text-green-700 dark:text-green-400'
                : confidence >= 0.7
                  ? 'text-primary'
                  : 'text-amber-700 dark:text-amber-400',
            )}
          />
          <AlertTitle>Auto-kategoryzacja</AlertTitle>
          <AlertDescription>
            <p>
              Wykryto: <strong className="text-foreground">{expense.category_label ?? '—'}</strong> ·{' '}
              <strong className="text-foreground">
                {KPIR_OPTIONS.find((o) => o.value === expense.kpir_column)
                  ?.label ?? '—'}
              </strong>
            </p>
            <p>Pewność: {Math.round(confidence * 100)}%</p>
            <p>Skąd kategoria: {nazwaMetody(method)}</p>
            {confidence < 0.7 ? (
              <p className="text-foreground">
                Uwaga: niska pewność — sprawdź szczególnie kategorię.
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {photoUrl ? (
          <Card className="order-2 lg:order-1">
            <CardHeader>
              <CardTitle>Zdjęcie paragonu</CardTitle>
            </CardHeader>
            <CardContent>
              {/* eslint-disable-next-line @next/next/no-img-element -- podpisany URL R2, krótki TTL */}
              <img src={photoUrl} alt="Paragon" className="w-full border" />
            </CardContent>
          </Card>
        ) : null}

        <div
          className={`space-y-6 ${photoUrl ? 'order-1 lg:order-2' : 'lg:col-span-2'}`}
        >
          <Card>
            <CardHeader>
              <CardTitle>Szczegóły wydatku</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex items-center justify-between gap-3">
                <span className="text-2xl font-semibold tabular-nums wrap-break-word">
                  {formatPlMoney(Number(expense.gross_amount))} {grossUnit}
                </span>
                <Badge className={REVIEW_STYLES[reviewStatus]}>{REVIEW_LABELS[reviewStatus]}</Badge>
              </div>

              <Separator />

              <div className="flex items-center gap-2">
                <Avatar>
                  <AvatarFallback>{companyInitials(expense.seller_name)}</AvatarFallback>
                </Avatar>
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium" title={expense.seller_name}>
                    {shortenLegalForm(expense.seller_name)}
                  </span>
                  <span className="text-muted-foreground text-sm">
                    {expense.category_label?.trim() || NO_CATEGORY}
                  </span>
                </div>
              </div>

              <Separator />

              <div className="space-y-3">
                <DetailRow label="Źródło">
                  <Badge className={sourceStyle(expense.source)}>{sourceLabel(expense.source)}</Badge>
                </DetailRow>
                <DetailRow label="Kolumna KPiR">{kpirShortLabel(expense.kpir_column)}</DetailRow>
                <DetailRow label="Dokument">
                  {documentLabel(expense.document_type)}
                  {expense.document_number ? ` · ${expense.document_number}` : ''}
                </DetailRow>
                <DetailRow label="Data wystawienia">{plDate(expense.issue_date)}</DetailRow>
                <DetailRow label="NIP sprzedawcy">
                  <span className="font-mono">{expense.seller_nip ?? '—'}</span>
                </DetailRow>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Sprzedawca</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <Field label="Nazwa" htmlFor="expense-seller-name">
                <Input
                  id="expense-seller-name"
                  value={form.seller_name}
                  onChange={(e) =>
                    setForm({ ...form, seller_name: e.target.value })
                  }
                />
              </Field>
              <Field label="NIP (opcjonalnie)" htmlFor="expense-seller-nip">
                <Input
                  id="expense-seller-nip"
                  value={form.seller_nip}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      seller_nip: e.target.value.replace(/\D/g, '').slice(0, 10),
                    })
                  }
                  inputMode="numeric"
                  maxLength={10}
                  className="font-mono"
                />
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Dokument</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Numer" htmlFor="expense-document-number">
                <Input
                  id="expense-document-number"
                  value={form.document_number}
                  onChange={(e) =>
                    setForm({ ...form, document_number: e.target.value })
                  }
                />
              </Field>
              <Field label="Data wystawienia" htmlFor="expense-issue-date">
                <Input
                  id="expense-issue-date"
                  type="date"
                  value={form.issue_date}
                  onChange={(e) =>
                    setForm({ ...form, issue_date: e.target.value })
                  }
                />
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Kwoty</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              {POLA_KWOT.map(({ pole, id, nazwa, brak }) => {
                const blad = !pokazBledyKwot ? null : pusta(form[pole]) ? brak : pole === 'gross_amount' ? bladSumy : null;
                return (
                  <Field key={pole} label={ocrCurrency !== null ? `${nazwa} (${amountsUnit})` : nazwa} htmlFor={id}>
                    <Input
                      id={id}
                      type="number"
                      step="0.01"
                      inputMode="decimal"
                      value={form[pole]}
                      onChange={(e) => zmienKwote(pole, e.target.value)}
                      {...fieldErrorProps(id, blad !== null)}
                      className={cn('text-right tabular-nums', pole === 'gross_amount' && 'font-medium')}
                    />
                    {blad ? (
                      <p id={errorIdFor(id)} role="alert" className="text-destructive mt-1 text-sm">{blad}</p>
                    ) : null}
                  </Field>
                );
              })}
              {ocrCurrency !== null ? (
                <div className="space-y-2 sm:col-span-3">
                  <label className="text-foreground flex cursor-pointer items-start gap-2 text-sm">
                    <Checkbox
                      checked={confirmedPln}
                      onCheckedChange={(checked) => {
                        const on = checked === true;
                        setConfirmedPln(on);
                        // Potwierdzone złote włączają koszt do KPiR (klient może
                        // go potem odznaczyć); bez potwierdzenia KPiR jest zamknięta.
                        setForm((current) => ({ ...current, is_deductible: on }));
                      }}
                      className="mt-0.5"
                    />
                    <span>Kwoty netto, VAT i brutto są w złotych.</span>
                  </label>
                  {grossSameAsDocument ? (
                    <p className="text-sm text-amber-700 dark:text-amber-400">
                      Kwota brutto jest taka sama jak na dokumencie w {ocrCurrency}. Sprawdź, czy to na pewno złote.
                    </p>
                  ) : null}
                </div>
              ) : null}
              {poleOdliczenia ? (
                <div className="space-y-2 sm:col-span-3">
                  <Field label="VAT do odliczenia (zł)" htmlFor="expense-vat-deductible">
                    <Input
                      id="expense-vat-deductible"
                      type="number"
                      step="0.01"
                      inputMode="decimal"
                      value={odliczenieTekst}
                      onChange={(e) => setWpisaneOdliczenie(e.target.value)}
                      aria-invalid={bladPolaOdliczenia !== null}
                      aria-describedby="expense-vat-deductible-opis"
                      className="text-right tabular-nums"
                    />
                  </Field>
                  <div id="expense-vat-deductible-opis" className="space-y-1 text-sm">
                    {bladPolaOdliczenia ? <p role="alert" className="text-destructive">{bladPolaOdliczenia}</p> : null}
                    {zdanieOdliczenia ? <p className="text-muted-foreground">{zdanieOdliczenia}</p> : null}
                    {zdanieOkresu ? <p className="text-muted-foreground">{zdanieOkresu}</p> : null}
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Kategoryzacja KPiR</CardTitle>
              <CardDescription>
                Apka się uczy — jeśli zmienisz, następne wydatki tego sprzedawcy
                będą tak kategoryzowane
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <Field label="Kolumna KPiR" htmlFor="expense-kpir-column">
                <Select
                  items={KPIR_OPTIONS}
                  value={form.kpir_column}
                  onValueChange={(value: string | null) => {
                    if (value) setForm({ ...form, kpir_column: normalizeKpirColumn(value) });
                  }}
                >
                  <SelectTrigger id="expense-kpir-column" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="p-1" alignItemWithTrigger={false}>
                    <SelectGroup>
                      {KPIR_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>

              <Field label="Kategoria (czytelna nazwa)" htmlFor="expense-category">
                <Input
                  id="expense-category"
                  list="expense-categories"
                  value={form.category_label}
                  onChange={(e) =>
                    setForm({ ...form, category_label: e.target.value })
                  }
                />
                <datalist id="expense-categories">
                  {COMMON_CATEGORIES.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </Field>

              <label
                className={cn(
                  'hover:bg-muted/50 flex w-full items-start gap-3 p-3 transition-colors',
                  deductibleToggleDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                )}
              >
                <Checkbox
                  checked={form.is_deductible}
                  disabled={deductibleToggleDisabled}
                  onCheckedChange={() =>
                    setForm({ ...form, is_deductible: !form.is_deductible })
                  }
                  className="mt-0.5"
                />
                <span className="flex-1">
                  <span className="block text-sm font-medium">Uwzględnij w KPiR</span>
                  <span className="text-muted-foreground block text-xs">
                    Odhacz jeśli ten wydatek nie jest kosztem firmowym
                  </span>
                </span>
              </label>
            </CardContent>
          </Card>

          {pojazdSection}

          <Card>
            <CardHeader>
              <CardTitle>Notatki</CardTitle>
            </CardHeader>
            <CardContent>
              <Label htmlFor="expense-notes" className="sr-only">
                Notatki
              </Label>
              <Textarea
                id="expense-notes"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                rows={3}
                className="resize-none"
                placeholder="np. Zakup na potrzeby projektu X"
              />
            </CardContent>
          </Card>

          {paymentSection}
        </div>
      </div>

      <div className="ff-sticky-actions bg-background border-t">
        <div className="mx-auto flex max-w-7xl justify-between gap-3">
          {expense.source !== 'ksef_inbox' && expense.ksef_invoice_id === null ? (
            <Button
              variant="destructive"
              size="lg"
              onClick={handleDelete}
              disabled={isDeleting || isSaving}
              aria-label="Usuń wydatek"
            >
              {isDeleting ? (
                <RiLoader4Line className="animate-spin" />
              ) : (
                <RiDeleteBinLine />
              )}
              <span className="hidden sm:inline">Usuń</span>
            </Button>
          ) : <span />}
          {ocrCurrency !== null && form.is_deductible && !confirmedPln ? (
            // Powód zablokowanego zapisu tuż przy przycisku (stary koszt w KPiR).
            <p className="text-muted-foreground self-center text-right text-sm">
              Zaznacz, że kwoty są w złotych, albo wyłącz wydatek z KPiR.
            </p>
          ) : null}
          <Button
            size="lg"
            onClick={handleSave}
            disabled={
              isSaving ||
              isDeleting ||
              (ksefCurrencyUnknown && form.is_deductible) ||
              (foreignKsef && form.is_deductible && (!hasKsefRate || !confirmedForeignCurrency)) ||
              (ocrCurrency !== null && form.is_deductible && !confirmedPln)
            }
          >
            {isSaving ? (
              <RiLoader4Line className="animate-spin" />
            ) : (
              <RiSave3Line />
            )}
            {savesOutsideKpir
              ? 'Zapisz poza KPiR'
              : !expense.is_reviewed ? 'Zaakceptuj' : 'Zapisz zmiany'}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Wiersz „etykieta → wartość” jak w Finora `transaction-detail-sheet.tsx`. */
function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground text-sm">{label}</span>
      <span className="text-right text-sm font-medium">{children}</span>
    </div>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
    </div>
  );
}
