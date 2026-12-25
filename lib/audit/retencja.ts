/** Po tylu miesiącach wpis znika z `audit_logs` (`cleanup-audit-logs.ts`, `purge_audit_logs_batch` z 00157). Jedno miejsce dla czyszczenia i dla odczytów, które na wpisach polegają. */
export const MIESIACE_DZIENNIKA = 12;

/** Od tej chwili dziennik na pewno ma jeszcze każdy wpis. Tak samo liczy granicę czyszczenie: `now()` minus miesiące. */
export function dziennikPamietaOd(teraz: Date): Date {
  const od = new Date(teraz);
  od.setUTCMonth(od.getUTCMonth() - MIESIACE_DZIENNIKA);
  return od;
}
