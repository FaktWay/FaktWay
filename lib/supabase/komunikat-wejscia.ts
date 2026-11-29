/**
 * Tekst odmowy ze wspólnego wejścia akcji (`requireUserAndActiveOrg`) dla akcji,
 * które łapią błąd same i zwracają `{ success: false, error }`. `ActionAuthError`
 * niesie komunikat dla klienta (m.in. tryb tylko do odczytu po końcu abonamentu
 * z wyjściem Ustawienia > Abonament, krok 6.4 D38), więc go przekazujemy; inny
 * błąd dostaje ogólny tekst `fallback`. Rozpoznanie po nazwie, bo klasa bywa
 * podmieniona w testach razem z modułem wejścia.
 */
export function komunikatWejsciaAkcji(e: unknown, fallback = 'Brak autoryzacji'): string {
  return e instanceof Error && e.name === 'ActionAuthError' ? e.message : fallback;
}
