export type PerTenantFlag =
  | 'co_pilot_enabled'
  | 'magic_import_enabled'
  | 'exports_enabled'
  /** Pilotaż modułu księgowości JDG (00165, plan księgowości K8); obszary rozstrzyga `lib/ksiegowosc/wylacznik.ts`. */
  | 'ksiegowosc_enabled';

export type GlobalFlag =
  | 'killAllKsefSubmissions'
  | 'maintenanceMode'
  | 'disableSignups'
  /** Zatrzymuje CAŁEGO agenta FLO — pierwszy krok runbooku incydentowego. */
  | 'killFloAgent'
  /** AAL2 dla owner/admin przy KSeF, certyfikacie i płatnościach (AUD-65). */
  | 'requireMfaForSensitive'
  /** Zatrzymuje CAŁY moduł księgowości (plan księgowości JDG, D10; wiersz z 00165). */
  | 'killKsiegowosc'
  /**
   * WŁĄCZNIK publicznego API `/api/v1` i kluczy API w Ustawieniach (00181, krok 7.1).
   * Odwrotnie niż `kill*`: brak wiersza albo błąd odczytu = API zamknięte.
   */
  | 'publicApiEnabled'
  /**
   * WŁĄCZNIK uprawnień biura rachunkowego w KSeF nadawanych z FaktWay (00195,
   * krok 6.2, część 4). Odwrotnie niż `kill*`: brak wiersza albo błąd odczytu = wyłączone.
   */
  | 'ksefPermissionsEnabled'
  /**
   * WŁĄCZNIK faktury w cenach brutto (RP-FA-BRUTTO-01, B4.0 zasada 2 planu żelaznego
   * filtra). Bez migracji: brak wiersza, `false` albo błąd odczytu = wyłączone.
   * Odczyt i miejsca odmowy: `lib/invoices/ceny-brutto-wylacznik.ts`; włączenie:
   * `docs/runbooks/ceny-brutto-wylacznik.md`.
   */
  | 'grossPricesEnabled'
  /**
   * WŁĄCZNIK potwierdzenia salda z kontrahentem (krok 2.9 cz. 2, D27 i D28 ze średnią
   * pewnością). Wiersz wyłączony z 00216; brak wiersza, `false` albo błąd odczytu =
   * wyłączone, a funkcje bazy odmawiają `disabled`. Odczyt: `lib/saldo/wylacznik.ts`.
   */
  | 'balanceConfirmationsEnabled'
  /**
   * WŁĄCZNIK faktur wystawionych w 2026 r. poza KSeF, dopisywanych do historii
   * (krok 1.6 część 2b; D22 i D23 potwierdza księgowa, D24 i D25 prawnik). Bez
   * migracji: brak wiersza, `false` albo błąd odczytu = wyłączone. Odczyt:
   * `lib/import/outside-ksef-wylacznik.ts`.
   */
  | 'outsideKsefImportEnabled'
  /**
   * WŁĄCZNIK faktury w walucie obcej (krok 2.1, część 3, D56). Bez migracji: brak wiersza,
   * `false` albo błąd odczytu = wyłączone. Odczyt: `lib/invoices/waluty-wylacznik.ts`.
   */
  | 'foreignCurrencyEnabled'
  /**
   * WŁĄCZNIK podpowiedzi produktów z katalogu w proformie, zaliczce i korekcie (krok 2.6,
   * decyzja agenta zamiast księgowej, do potwierdzenia). Bez migracji: brak wiersza, `false`
   * albo błąd odczytu = wyłączone. Odczyt: `lib/produkty/podpowiedz-wylacznik.ts`.
   */
  | 'catalogHintsDocumentsEnabled'
  /**
   * WŁĄCZNIK cen produktów dla kontrahenta (krok 2.6, 00227). Bez migracji wiersza: brak
   * wiersza, `false` albo błąd odczytu = wyłączone. Odczyt: `lib/produkty/ceny-kontrahenta.ts`.
   */
  | 'contractorPricesEnabled'
  /**
   * WŁĄCZNIK sesji wsadowej KSeF (krok 2.8, `lib/ksef/submit-batch.ts`). Bez migracji wiersza:
   * brak wiersza, `false` albo błąd odczytu = wyłączone (`submitInvoicesBatch` odmawia).
   */
  | 'ksefBatchSessionEnabled'
  /**
   * WŁĄCZNIK modułu kadr i płac (plan kadr i płac, krok K1). Bez migracji: brak wiersza,
   * `false` albo błąd odczytu = moduł zamknięty. Odczyt: `lib/kadry/wylacznik.ts`.
   */
  | 'kadryEnabled'
  /**
   * WŁĄCZNIK retencji D40 (krok O3): usunięcie faktury 10 lat od końca roku wystawienia i 90 dni po
   * uprzedzeniu mailem. Bez migracji wiersza: brak wiersza, `false` albo błąd odczytu = dotychczasowa
   * reguła. Odczyt: `lib/retention/wylacznik.ts`.
   */
  | 'retentionEndOfYearEnabled'
  /**
   * WŁĄCZNIK usuwania po terminie faktur wysłanych do KSeF (O3, D42, migracja 00240). Brak
   * wiersza, `false`, błąd odczytu albo wyłączony `retentionEndOfYearEnabled` (D40) = job retencji ich nie usuwa. Odczyt: `lib/jobs/runners/retention-delete.ts`.
   */
  | 'retentionKsefInvoicesEnabled'
  /**
   * WŁĄCZNIK usuwania po 10 latach od końca roku wystawienia not, proform, ofert i potwierdzeń
   * salda (O3, D60, migracja 00240). Sprawdzany w bazie, w `retention_delete_outside_ksef_documents`.
   */
  | 'retentionOutsideKsefDocsEnabled'
  /**
   * WŁĄCZNIK trybu tylko do odczytu po końcu abonamentu (krok 6.4, D38). Bez migracji: brak
   * wiersza, `false` albo błąd odczytu = bramka zapisu nie działa. Odczyt: `lib/billing/dostep-tylko-odczyt.ts`.
   */
  | 'readOnlyAfterCancelEnabled';
