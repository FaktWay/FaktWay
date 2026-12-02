/**
 * Błąd odczytu znacznika weryfikacji KSeF (baza, PostgREST), a nie brak
 * weryfikacji (WER-01). Nie dziedziczy po `KsefNotVerifiedError`: job wysyłki
 * ponawia wtedy próbę zamiast kończyć fakturę na stałe z fałszywym powodem,
 * a strona, telefon i API mówią „spróbuj ponownie”, a nie „zweryfikuj
 * certyfikat”. `code` to kod błędu bazy (bez treści) do logu.
 *
 * Osobny moduł (rzuca go `ksef-verification-guard.ts`): wołający rozpoznają
 * ten błąd niezależnie od tego, czy moduł strażnika jest podmieniony.
 */
export class KsefVerificationReadError extends Error {
  readonly code: string | null;

  constructor(code: string | null) {
    // Treść trafia do klienta, gdy job wyczerpie próby (`onSubmitInvoiceExhausted`):
    // po polsku i bez fraz o braku certyfikatu, które klasyfikator wysyłki
    // zamienia na NOT_VERIFIED (`lib/ksef/send-error-codes.ts`); kod to INFRA.
    super('Nie udało się sprawdzić weryfikacji KSeF firmy (chwilowy błąd bazy danych).');
    this.name = 'KsefVerificationReadError';
    this.code = code;
  }
}
