import { UPO_IDENTITY_MISMATCH, UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_PERMANENT_ERROR } from '@/lib/ksef/upo-limits';

/** Reguły „Pobierz UPO ponownie” w /admin/ksef/<id> (Z-011): te same dla przycisku i akcji. */
export const OPERATOR_UPO_MESSAGES = {
  notAccepted: 'UPO pobiera się tylko dla faktury sprzedaży przyjętej w bieżącym środowisku KSeF.',
  noReceipt: 'Ta faktura nie ma jeszcze wpisu UPO. Automat zleca pobranie sam od 24 h po przyjęciu. Gdy to trwa dłużej, sprawdź, czy NIP firmy zgadza się z NIP-em na fakturze.',
  downloaded: 'UPO tej faktury jest już pobrane.',
  changed: 'Wpis UPO zmienił się w tej chwili (np. UPO właśnie się pobrało). Odśwież stronę.',
  mismatch: 'Wpis UPO nie zgadza się z fakturą. Najpierw uzgodnij dane (runbook ksef-error-codes.md, „Limit prób UPO”).',
  queued: 'Licznik prób wyzerowany, pobranie UPO zlecone. Wynik będzie na tej karcie po odświeżeniu.',
  notQueued: 'Licznik prób wyzerowany, ale kolejka nie przyjęła zlecenia. Kliknij jeszcze raz; bez tego automat spróbuje w ciągu godziny, a przy świeżej fakturze 24 h po przyjęciu.',
} as const;

/** Dlaczego operator nie może ponowić pobrania; `null`: może. */
export function operatorUpoRefusal(receipt: { status: string; lastError: string | null } | null): string | null {
  if (!receipt) return OPERATOR_UPO_MESSAGES.noReceipt;
  if (receipt.status !== 'pending' && receipt.status !== 'failed') return OPERATOR_UPO_MESSAGES.downloaded;
  if (receipt.lastError === UPO_IDENTITY_MISMATCH) return OPERATOR_UPO_MESSAGES.mismatch;
  return null;
}

/** Co automat zrobi z niepobranym wpisem. */
export function automaticUpoRetryNote(receipt: { downloadAttempts: number; lastError: string | null }): string {
  if (receipt.lastError?.startsWith(UPO_PERMANENT_ERROR)) {
    return 'Błąd trwały: automat już nie próbuje. Sprawdź numer KSeF faktury, a potem pobierz UPO ponownie.';
  }
  return receipt.downloadAttempts >= UPO_MAX_DOWNLOAD_ATTEMPTS
    ? `Limit ${UPO_MAX_DOWNLOAD_ATTEMPTS} prób wyczerpany: automat próbuje najwyżej raz na dobę.`
    : 'Automat ponawia pobranie co godzinę, od 24 h po powstaniu wpisu.';
}
