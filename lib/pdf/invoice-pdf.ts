import { invoiceHasOfflineQueueEntry, loadInvoiceForPdf, saveInvoicePdfPath, type InvoicePdfData } from './invoice-data';
import {
  buildInvoicePdfKey,
  downloadInvoicePdf,
  invoicePdfExists,
  invoicePdfQrStateKey,
  uploadInvoicePdf,
} from './pdf-storage';
import { renderInvoicePdf } from './invoice-renderer';
import { wydrukZKursemMozliwy } from './waluta-wydruk';
import { czyWalutyWlaczone } from '@/lib/invoices/waluty-wylacznik';
import { loadPdfLogo, readTenantLogoKey } from './logo-odczyt';
import { invoiceVerificationUrl, ksefEnvForQr, qrLabel } from '@/lib/ksef/qr-verification';
import { DUPLICATE_DECISION_TEXTS } from '@/lib/ksef/duplicate-decision';
import { findKsefNumberTaken, type KsefNumberTaken } from '@/lib/ksef/submission-log';
import { SPOZA_KSEF_PDF_DOPISEK } from '@/lib/import/outside-ksef-teksty';
import { isTenantStoragePath } from '@/lib/storage/tenant-path';

export type GenerateInvoicePdfResult =
  | {
      success: true;
      pdf: Buffer;
      filename: string;
      qrStateKey: string;
      /** Numer KSeF bez skrótu XML: podgląd bez KODU I — nie dla nabywcy (B14). */
      missingKodI: boolean;
    }
  | {
      success: false;
      error: string;
      /** To samo zdanie bez numeru faktury: po nim zestawienie paczki biura łączy faktury z tym samym powodem (Z-181). */
      powodOgolny?: string;
      code?: 'KSEF_NOT_VERIFIED' | 'NOT_FOUND' | 'FORBIDDEN' | 'OFFLINE_QR_UNAVAILABLE' | 'PDF_STATE_CHANGED' | 'RETIRED_DRAFT' | 'CURRENCY_NOT_SUPPORTED' | 'PRINT_DATA_MISSING';
      /**
       * PR C (5.12): odmowa dla szkicu wycofanego po zapisie oryginału wskazuje PDF faktury K z KSeF
       * (ścieżka względna tej aplikacji) — trasa oddaje ją w odpowiedzi 409, a przycisk w toaście.
       */
      link?: { href: string; label: string };
    };

type PdfFailure = Extract<GenerateInvoicePdfResult, { success: false }>;

const PREVIEW_WITHOUT_KOD_I =
  'Podgląd bez kodu QR KSeF — aplikacja nie ma zapisanego pliku XML tej faktury. ' +
  'Nie przekazuj tego wydruku nabywcy jako faktury; oryginał jest w KSeF.';

/**
 * Szkic wycofany, któremu decyzja klienta zdjęła numer i przeniosła go na fakturę K z KSeF (PR C, C8):
 * odmowa nazywa dokument (dawny numer) i odsyła do PDF faktury K. `null` — to nie ten przypadek.
 */
function retiredDocumentRefusal(taken: KsefNumberTaken | null): PdfFailure | null {
  if (!taken?.importedInvoiceId) return null;
  const nrOld = taken.retiredInternalNumber ?? 'bez numeru';
  return {
    success: false,
    code: 'RETIRED_DRAFT',
    error: DUPLICATE_DECISION_TEXTS.FAKTFLOW.RETIRED_DOCUMENT_REFUSAL(nrOld),
    link: {
      href: `/api/invoices/${taken.importedInvoiceId}/pdf`,
      label: DUPLICATE_DECISION_TEXTS.FAKTFLOW.RETIRED_PDF_LINK(nrOld),
    },
  };
}

function pdfStateChanged(): PdfFailure {
  return {
    success: false,
    code: 'PDF_STATE_CHANGED',
    error: 'Stan faktury zmienił się podczas przygotowania PDF. Spróbuj ponownie.',
  };
}

async function checkQrAvailability(
  data: InvoicePdfData,
  invoiceId: string,
  tenantId: string,
  knownQueueEntry?: boolean,
): Promise<{ qrPayload: string | null; failure: PdfFailure | null; missingKodI: boolean }> {
  const requiresOfflineQr = !data.ksefNumber && (
    !!data.offlineIdempotencyKey?.trim() ||
    data.ksefStatus === 'offline_queued' ||
    (knownQueueEntry ?? await invoiceHasOfflineQueueEntry(invoiceId, tenantId))
  );
  if (requiresOfflineQr) {
    return {
      qrPayload: null,
      missingKodI: false,
      failure: {
        success: false,
        code: 'OFFLINE_QR_UNAVAILABLE',
        error: 'PDF faktury offline przed nadaniem numeru KSeF wymaga dwóch kodów QR, w tym certyfikatu KSeF typu Offline. Wydanie PDF jest obecnie niedostępne.',
      },
    };
  }

  const qrPayload = invoiceVerificationUrl({
    env: ksefEnvForQr(),
    sellerNip: data.sellerNip,
    issueDate: data.issueDate,
    sha256Hex: data.xmlSha256Hex,
  });
  // B14 (02.10.2026): faktura z importu historii albo skrzynki nie ma jeszcze
  // trwałego XML, więc KODU I nie da się zbudować. Do czasu zapisu oryginału
  // wydajemy podgląd z dopiskiem; wysyłkę nabywcy blokuje akcja e-mail.
  return { qrPayload, failure: null, missingKodI: !!data.ksefNumber && !qrPayload };
}

/**
 * Krok 2.1: wydruk faktury w walucie obcej tylko przy włączonym wyłączniku walut
 * (`foreignCurrencyEnabled`) i z kursem zapisanym przy fakturze. Inaczej (wyłącznik
 * wyłączony, błąd jego odczytu, faktura zakupu z KSeF bez kursu, korekta) zostaje
 * odmowa FZ-021 z wyjściem.
 */
async function currencyPdfAllowed(data: InvoicePdfData): Promise<boolean> {
  if (!wydrukZKursemMozliwy(data.invoice, data.currency ?? 'PLN')) return false;
  try {
    return await czyWalutyWlaczone();
  } catch {
    return false;
  }
}

/**
 * FZ-021: odmowa PDF dla faktury w walucie innej niż PLN, z numerem, numerem
 * KSeF, walutą i wyjściem. Wydruk zna tylko złote (dopisek „PLN”, „Do
 * zapłaty”), a faktura w walucie obcej ma VAT w złotych obok kwot w walucie
 * (art. 106e ust. 11 ustawy o VAT), więc sama zmiana dopisku nie wystarczy.
 */
function currencyRefusal(data: InvoicePdfData): PdfFailure {
  const numer = data.internalNumberMissing ? (data.ksefNumber ?? 'bez numeru') : data.invoice.internalNumber;
  const ksef = data.ksefNumber && data.ksefNumber !== numer ? ` (numer KSeF ${data.ksefNumber})` : '';
  const powod =
    `jest w walucie ${data.currency}. Wydruk PDF w FaktWay pokazuje kwoty tylko w złotych, więc go nie tworzymy. ` +
    'Tę fakturę pokazuje KSeF: wizualizacja w Aplikacji Podatnika KSeF po numerze KSeF albo plik XML („Pobierz XML” na stronie faktury w FaktWay).';
  return { success: false, code: 'CURRENCY_NOT_SUPPORTED', error: `Faktura ${numer}${ksef} ${powod}`, powodOgolny: `Faktura ${powod}` };
}

/**
 * FZ-037: odmowa PDF dla faktury bez pełnych danych sprzedawcy, nabywcy (z adresem) albo płatności, z numerem
 * i wyjściem. Tak jest przy fakturze zakupu ze Skrzynki KSeF: wiersz ma NIP i nazwę z KSeF, ale nie strony
 * z adresem ani płatność.
 */
function printDataRefusal(data: InvoicePdfData): PdfFailure {
  const numer = data.internalNumberMissing ? (data.ksefNumber ?? 'bez numeru') : data.invoice.internalNumber;
  const ksef = data.ksefNumber && data.ksefNumber !== numer ? ` (numer KSeF ${data.ksefNumber})` : '';
  const powod =
    'nie ma w FaktWay pełnych danych sprzedawcy, nabywcy albo płatności (tak jest przy fakturze zakupu ze Skrzynki KSeF), więc wydruku PDF nie tworzymy. ' +
    'Tę fakturę pokazuje KSeF: wizualizacja w Aplikacji Podatnika KSeF po numerze KSeF albo plik XML („Pobierz XML” na stronie faktury w FaktWay).';
  return { success: false, code: 'PRINT_DATA_MISSING', error: `Faktura ${numer}${ksef} ${powod}`, powodOgolny: `Faktura ${powod}` };
}

/** Sprawdza stan bezpośrednio przed przekazaniem PDF odbiorcy lub wysyłką. */
export async function verifyInvoicePdfDeliveryState(
  invoiceId: string,
  tenantId: string,
  expectedQrStateKey: string,
  /**
   * Wysyłka do nabywcy (mail): odmowa szkicu z numerem zajętym w KSeF (D-A4-1b-3 PR B,
   * decyzja 07.10.2026). Pobranie PDF przez samego klienta zostaje dostępne.
   */
  options: { refuseRetiredDraft?: boolean } = {},
): Promise<PdfFailure | null> {
  // Nowa ścieżka Offline24 zapisuje znacznik na fakturze przed insertem kolejki.
  // Odczyt kolejki musi więc poprzedzać ostatni odczyt faktury: dzięki temu
  // częściowy zapis między tymi zapytaniami będzie widoczny w drugim odczycie.
  const queueEntry = await invoiceHasOfflineQueueEntry(invoiceId, tenantId);
  const current = await loadInvoiceForPdf(invoiceId, tenantId);
  if (!current) return { success: false, code: 'NOT_FOUND', error: 'Faktura nie istnieje.' };
  if (current.tenantId !== tenantId) return { success: false, code: 'FORBIDDEN', error: 'Brak dostępu do tej faktury.' };
  // D-A4-1b-3 PR B (decyzja Bartosza 07.10.2026): szkic z numerem zajętym w KSeF przez inną
  // fakturę (wpis number_taken) nie jest fakturą pod tym numerem — nie idzie do nabywcy.
  if (options.refuseRetiredDraft && current.ksefStatus === 'draft') {
    let taken;
    try {
      taken = await findKsefNumberTaken(tenantId, invoiceId);
    } catch {
      return { success: false, code: 'RETIRED_DRAFT', error: DUPLICATE_DECISION_TEXTS.HISTORY_READ_FAILED };
    }
    if (taken) {
      // PR C: numer przeszedł na fakturę K — ten sam tekst co przy pobraniu PDF (jeden tekst dla PDF i e-maila).
      return retiredDocumentRefusal(taken) ?? {
        success: false,
        code: 'RETIRED_DRAFT',
        error: DUPLICATE_DECISION_TEXTS.RETIRED_EMAIL_REFUSAL(current.invoice.internalNumber),
      };
    }
  }
  const currentQr = await checkQrAvailability(current, invoiceId, tenantId, queueEntry);
  if (currentQr.failure) return currentQr.failure;
  const currentKey = buildInvoicePdfKey(
    tenantId, invoiceId, current.issueDate, currentQr.qrPayload, current.ksefNumber,
  );
  // Logo firmy (krok 2.2) jest w kluczu PDF, ale nie w stanie faktury:
  // porównujemy sam stan kodu QR i numeru KSeF.
  return currentKey === invoicePdfQrStateKey(expectedQrStateKey) ? null : pdfStateChanged();
}

/**
 * Generuje (lub zwraca z cache R2) PDF faktury (Faza 33 Krok 4).
 *
 * Flow:
 *   1. Bramka KSeF verification (jak w stubie Fazy 9).
 *   2. Load + mapowanie DB → `Invoice`.
 *   3. Ownership: faktura musi należeć do `tenantId`.
 *   4. Cache: jeśli `pdf_generated_at >= updated_at` i obiekt jest w R2 —
 *      zwróć go bez regeneracji.
 *   5. W przeciwnym razie: render (pdfkit) → upload R2 → zapis ścieżki.
 *
 * Watermark „WERSJA TESTOWA" gdy `KSEF_ENV=test`. QR = KOD I (link weryfikacyjny
 * MF z NIP-u, daty i SHA-256 pliku XML), pod nim numer KSeF albo „OFFLINE”;
 * szkic bez pliku XML — bez kodu.
 */
export async function generateInvoicePdf(
  invoiceId: string,
  tenantId: string,
): Promise<GenerateInvoicePdfResult> {
  // BUG-011 (audyt przedlaunchowy): USUNIĘTO bramkę `requireKsefVerification`.
  // Generowanie PDF to czysto LOKALNE renderowanie wizualizacji faktury — nie
  // dotyka KSeF, nie wysyła nic do MF. Wymaganie certyfikatu KSeF do pobrania
  // PDF (nawet szkicu) blokowało podstawową funkcję: użytkownik bez certyfikatu
  // testowego nie mógł pobrać żadnego PDF (zwracało 403 KSEF_NOT_VERIFIED).
  // Renderer obsługuje brak numeru KSeF (`ksefNumber ?? null`) i dokleja
  // watermark „WERSJA TESTOWA". Ownership (tenant) nadal sprawdzamy niżej.
  const data = await loadInvoiceForPdf(invoiceId, tenantId);
  if (!data) {
    return { success: false, error: 'Faktura nie istnieje.', code: 'NOT_FOUND' };
  }
  if (data.tenantId !== tenantId) {
    return {
      success: false,
      error: 'Brak dostępu do tej faktury.',
      code: 'FORBIDDEN',
    };
  }
  // FZ-021: wydruk ma kwoty i „Do zapłaty” w złotych na sztywno, więc faktura w innej walucie (np. faktura
  // zakupu z KSeF w paczce archiwum) dostaje odmowę z wyjściem, zanim powstanie wydruk albo wyjdzie zapisany plik.
  if ((data.currency ?? 'PLN') !== 'PLN' && !(await currencyPdfAllowed(data))) return currencyRefusal(data);
  // FZ-037: faktura zakupu ze Skrzynki KSeF nie ma w wierszu danych stron ani płatności (`inbox-polling.ts` ich nie
  // zapisuje), a wydruk czyta sprzedawcę i nabywcę z adresem oraz płatność wprost: bez nich renderer padał (trasa 500).
  // Odmowa z wyjściem, zanim powstanie wydruk albo wyjdzie zapisany plik.
  if (!data.invoice.seller?.address || !data.invoice.buyer?.address || !data.invoice.payment) return printDataRefusal(data);

  // D-A4-1b-3 PR C (C8/T10): szkic BEZ numeru to dokument wycofany po zapisie oryginału z KSeF — numer
  // ma teraz faktura K, więc PDF z numerem zastępczym (`id.slice(0, 8)`) byłby fałszywym dokumentem.
  // Historię czytamy tylko dla takich szkiców (faktury z numerem — bez dodatkowego odczytu);
  // błąd odczytu to odmowa (fail-closed: „nie wiem” to nie „zwykły szkic”).
  if (data.ksefStatus === 'draft' && data.internalNumberMissing) {
    let taken: KsefNumberTaken | null;
    try {
      taken = await findKsefNumberTaken(tenantId, invoiceId);
    } catch {
      return { success: false, code: 'RETIRED_DRAFT', error: DUPLICATE_DECISION_TEXTS.HISTORY_READ_FAILED };
    }
    const refusal = retiredDocumentRefusal(taken);
    if (refusal) return refusal;
  }

  // Stary/przerwany zapis mógł zostawić kolejkę bez znacznika na fakturze.
  // Przed numerem KSeF również taki przypadek wymaga KODU II. Sprawdzamy
  // kolejkę przed cache, a błąd odczytu przerywa wydanie PDF.
  const { qrPayload, failure, missingKodI } = await checkQrAvailability(data, invoiceId, tenantId);
  if (failure) return failure;
  // Faktura z numerem KSeF udostępniana poza systemem musi mieć KOD I.
  // Brak skrótu XML lub innych składników URL nie może zwrócić starego cache.
  const filename = `Faktura_${sanitizeFilename(data.invoice.internalNumber)}.pdf`;
  // Logo firmy (krok 2.2): klucz logo jest w kluczu PDF, więc zmiana albo
  // usunięcie logo daje nowy PDF; firma bez logo ma klucze jak dotąd.
  const logoKey = await readTenantLogoKey(tenantId);
  let key = buildInvoicePdfKey(tenantId, invoiceId, data.issueDate, qrPayload, data.ksefNumber, logoKey);

  // Cache hit: PDF istnieje i jest świeższy niż ostatnia zmiana faktury.
  const cacheValid =
    data.pdfStoragePath === key &&
    isTenantStoragePath(data.pdfStoragePath, tenantId) &&
    data.pdfGeneratedAt &&
    (!data.updatedAt ||
      new Date(data.pdfGeneratedAt) >= new Date(data.updatedAt));

  let pdf: Buffer | null = null;
  if (cacheValid && data.pdfStoragePath) {
    try {
      if (await invoicePdfExists(data.pdfStoragePath)) {
        pdf = await downloadInvoicePdf(data.pdfStoragePath, tenantId);
      }
    } catch {
      // Cache miss / R2 error — spadamy do regeneracji poniżej.
    }
  }

  // Regeneracja.
  // KOD I wg specyfikacji MF: link weryfikacyjny z NIP-u, daty i SHA-256
  // pliku XML — nie sam numer KSeF. Szkic bez pliku → bez kodu.
  if (!pdf) {
    // Brak pliku logo, błąd magazynu albo uszkodzony plik: PDF bez logo (wpis
    // w logu) pod kluczem bez logo, więc następne pobranie spróbuje logo znów.
    const logo = logoKey ? await loadPdfLogo(logoKey, tenantId) : null;
    if (!logo) key = buildInvoicePdfKey(tenantId, invoiceId, data.issueDate, qrPayload, data.ksefNumber);
    pdf = await renderInvoicePdf(data.invoice, {
      ksefNumber: data.ksefNumber,
      qrPayload,
      qrLabel: qrLabel(data.ksefNumber),
      correctedInvoice: data.correctedInvoice,
      correctionVatRates: data.correctionVatRates,
      receiptInvoiceMarker: data.receiptInvoiceMarker,
      testWatermark: (process.env.KSEF_ENV ?? 'test') === 'test',
      previewNotice: data.outsideKsef ? SPOZA_KSEF_PDF_DOPISEK : missingKodI ? PREVIEW_WITHOUT_KOD_I : null,
      logo,
    });

    try {
      await uploadInvoicePdf(key, pdf);
      await saveInvoicePdfPath(invoiceId, key);
    } catch (err) {
      // Upload do cache nieudany — i tak zwracamy świeży PDF userowi.
      console.error('[invoice-pdf] cache upload failed:', err);
    }
  }

  // Render, odczyt cache i upload są asynchroniczne. W tym czasie faktura mogła
  // wejść do Offline24 lub otrzymać numer KSeF. Przed wydaniem ponownie
  // sprawdzamy trwały znacznik, kolejkę i dokładny stan kodu QR.
  const finalFailure = await verifyInvoicePdfDeliveryState(invoiceId, tenantId, key);
  if (finalFailure) return finalFailure;

  return { success: true, pdf, filename, qrStateKey: key, missingKodI };
}

/** Usuwa znaki niedozwolone w nazwie pliku (np. `/` z `FV 2026/04/001`). */
function sanitizeFilename(raw: string): string {
  return raw.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 80);
}
