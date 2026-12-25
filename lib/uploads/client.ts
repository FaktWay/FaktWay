import type { DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import type { Potwierdzenia } from '@/lib/biuro/ocena-jpk';
import type { WypelnienieZPdf } from '@/lib/import/outside-ksef-pdf';
import { UPLOAD_FAILED_MESSAGE } from '@/lib/upload-limit';

/**
 * Wysyłka pliku z przeglądarki do trasy wgrywania (plan skalowania, sesja 31):
 * `/api/uploads/expense`, `/api/uploads/import` i `/api/uploads/logo` (logo
 * firmy, plan kompletnej aplikacji, krok 2.2) zamiast Server Actions, które
 * przyjmują najwyżej 1 MiB ciała. Trasa odpowiada JSON-em
 * `{ success: true, … }` albo `{ success: false, error }` z polskim
 * komunikatem — także przy odmowie (413, 429, 401).
 *
 * Funkcje nigdy nie odrzucają obietnicy: sieć, odpowiedź bez JSON (bramka,
 * restart serwera) i sukces bez identyfikatora zadania kończą się
 * `UPLOAD_FAILED_MESSAGE`. Odrzucona obietnica w `startTransition` trafiłaby
 * do granicy błędu strony zamiast do toastu.
 *
 * Tylko API przeglądarki — moduł dla komponentów klienckich.
 */

export const EXPENSE_UPLOAD_URL = '/api/uploads/expense';
export const IMPORT_UPLOAD_URL = '/api/uploads/import';
export const LOGO_UPLOAD_URL = '/api/uploads/logo';
/** Logo biura demo (Z-040): idzie przez proxy, bo plik ma najwyżej 2 MB. */
export const LOGO_BIURA_UPLOAD_URL = '/api/biuro/dane-demo/logo';
export const SPOZA_KSEF_UPLOAD_URL = '/api/uploads/faktura-pdf';
export const KONTROLA_JPK_UPLOAD_URL = '/api/uploads/jpk-v7m';

export type ExpenseUploadResult = { success: true; ocrJobId: string } | { success: false; error: string };
export type ImportUploadResult = { success: true; importJobId: string } | { success: false; error: string };

/** Logo firmy zapisane przez `/api/uploads/logo` (krok 2.2); podgląd `null`, gdy adresu nie udało się podpisać. */
export interface UploadedLogo {
  previewUrl: string | null;
  format: 'png' | 'jpeg';
  width: number;
  height: number;
}
export type LogoUploadResult = { success: true; logo: UploadedLogo } | { success: false; error: string };

/** Stan logo w sekcji ustawień (czyta go `readCompanyLogoForSettings` w `lib/invoices/logo-firmy.ts`). */
export type CompanyLogoView =
  | { status: 'none' }
  | { status: 'ok'; previewUrl: string | null; format: 'png' | 'jpeg' }
  /** Wskaźnik w bazie jest, pliku w magazynie nie ma: wydruk bez logo. */
  | { status: 'missing' }
  /** Odczyt się nie udał (albo przed migracją 00203). */
  | { status: 'unavailable' };

type Failure = { success: false; error: string };

function failed(): Failure {
  return { success: false, error: UPLOAD_FAILED_MESSAGE };
}

async function postForm(url: string, form: FormData): Promise<{ ok: true; body: Record<string, unknown> } | Failure> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      body: form,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    console.error('[wgrywanie] żądanie nie doszło do serwera', error);
    return failed();
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    console.error('[wgrywanie] odpowiedź bez JSON', res.status);
    return failed();
  }
  if (!body || typeof body !== 'object') return failed();
  const record = body as Record<string, unknown>;
  if (record.success === false) {
    return typeof record.error === 'string' && record.error.trim() ? { success: false, error: record.error } : failed();
  }
  return res.ok && record.success === true ? { ok: true, body: record } : failed();
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Zdjęcie albo PDF kosztu w polu `photo` z `tenantId`. */
export async function postExpenseUpload(form: FormData): Promise<ExpenseUploadResult> {
  const result = await postForm(EXPENSE_UPLOAD_URL, form);
  if (!('ok' in result)) return result;
  return nonEmptyString(result.body.ocrJobId) ? { success: true, ocrJobId: result.body.ocrJobId } : failed();
}

/** CSV importu w polu `file` z `source` i `tenantId`. */
export async function postImportUpload(form: FormData): Promise<ImportUploadResult> {
  const result = await postForm(IMPORT_UPLOAD_URL, form);
  if (!('ok' in result)) return result;
  return nonEmptyString(result.body.importJobId) ? { success: true, importJobId: result.body.importJobId } : failed();
}

/**
 * PDF faktury spoza KSeF (krok 1.6, część 2b, PR D): odczyt wypełnia formularz,
 * zapis oryginału przy już dopisanej fakturze. Wypełnienie to kształt z
 * `WypelnienieZPdf`; strona go nie przelicza, tylko wstawia do formularza.
 */
export type SpozaKsefOdczytResult = { success: true; wypelnienie: WypelnienieZPdf } | { success: false; error: string };
export type SpozaKsefOryginalResult = { success: true } | { success: false; error: string };

export async function postSpozaKsefOdczyt(file: File, tenantId: string): Promise<SpozaKsefOdczytResult> {
  const form = new FormData();
  form.set('tryb', 'odczyt');
  form.set('plik', file);
  form.set('tenantId', tenantId);
  const result = await postForm(SPOZA_KSEF_UPLOAD_URL, form);
  if (!('ok' in result)) return result;
  const w = result.body.wypelnienie;
  return w && typeof w === 'object' ? { success: true, wypelnienie: w as WypelnienieZPdf } : failed();
}

export async function postSpozaKsefOryginal(invoiceId: string, file: File, tenantId: string): Promise<SpozaKsefOryginalResult> {
  const form = new FormData();
  form.set('tryb', 'oryginal');
  form.set('invoiceId', invoiceId);
  form.set('plik', file);
  form.set('tenantId', tenantId);
  const result = await postForm(SPOZA_KSEF_UPLOAD_URL, form);
  return 'ok' in result ? { success: true } : result;
}

function uploadedLogo(value: unknown): UploadedLogo | null {
  if (!value || typeof value !== 'object') return null;
  const logo = value as Record<string, unknown>;
  const format = logo.format === 'png' || logo.format === 'jpeg' ? logo.format : null;
  const size = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null);
  const width = size(logo.width);
  const height = size(logo.height);
  if (!format || !width || !height) return null;
  return { format, width, height, previewUrl: nonEmptyString(logo.previewUrl) ? logo.previewUrl : null };
}

/** Logo firmy w polu `logo` z `tenantId` (Ustawienia → Firma). */
export async function postLogoUpload(form: FormData): Promise<LogoUploadResult> {
  const result = await postForm(LOGO_UPLOAD_URL, form);
  if (!('ok' in result)) return result;
  const logo = uploadedLogo(result.body.logo);
  return logo ? { success: true, logo } : failed();
}

/** Logo biura demo w polu `logo` (panel biura → Dane demo). */
export async function postLogoBiura(plik: File): Promise<{ success: true } | Failure> {
  const form = new FormData();
  form.set('logo', plik);
  const result = await postForm(LOGO_BIURA_UPLOAD_URL, form);
  return 'ok' in result ? { success: true } : result;
}

/** `zapisano`: `false` także po prośbie o zapis, gdy faktury zmieniły się od porównania z podanym odciskiem. */
export type KontrolaJpkResult = { success: true; dopasowanie: DopasowanieJpk; odcisk: string; zapisano: boolean } | { success: false; error: string };

/**
 * Plik JPK_V7M do porównania z fakturami z KSeF (panel biura, Z-032). Firma
 * i miesiąc idą w adresie, żeby trasa odmówiła obcej osobie przed odczytem
 * pliku. Trasa oddaje samo dopasowanie, a wynik liczy ekran (`ocenJpk`).
 * Z `zapisz` serwer liczy wynik sam i zapisuje jego liczby (Z-037); `odcisk` pochodzi z porównania, które biuro widziało.
 */
export async function postKontrolaJpk(plik: File, tenantId: string, miesiac: string, zapisz?: Potwierdzenia & { odcisk: string }): Promise<KontrolaJpkResult> {
  const form = new FormData();
  form.set('plik', plik);
  if (zapisz) form.set('zapisz', JSON.stringify(zapisz));
  const result = await postForm(`${KONTROLA_JPK_UPLOAD_URL}?${new URLSearchParams({ tenantId, miesiac })}`, form);
  if (!('ok' in result)) return result;
  const d = result.body.dopasowanie as Partial<DopasowanieJpk> | null | undefined;
  const { odcisk, zapisano } = result.body;
  return Array.isArray(d?.faktury) && Array.isArray(d.obce) && Array.isArray(d.bezNumeru) && typeof odcisk === 'string'
    ? { success: true, dopasowanie: d as DopasowanieJpk, odcisk, zapisano: zapisano === true }
    : failed();
}
