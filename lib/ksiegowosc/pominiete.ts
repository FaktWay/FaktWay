import type { PominietaFaktura } from '@/lib/ksiegowosc/ewidencja';

/**
 * Zdania o dokumentach poza przychodem na stronie i w telefonie, po jednym na
 * powód: w miesiącu mogą być naraz dokumenty pominięte z różnych powodów
 * (np. faktura do paragonu objęta raportem kasy), więc powód jednego dokumentu
 * nie może opisywać drugiego.
 */
export function zdaniaPominietych(poczatek: 'Poza ewidencją' | 'Poza księgą', pominiete: readonly PominietaFaktura[]): string[] {
  return [...new Set(pominiete.map((p) => p.powod))].map(
    (powod) => `${poczatek}: ${pominiete.filter((p) => p.powod === powod).map((p) => p.numer).join(', ')}. ${powod}`,
  );
}
