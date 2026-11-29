/**
 * I-2: przychód ze zlecenia i dzieła przypada na dzień wypłaty albo
 * postawienia do dyspozycji, zależnie od tego, co było pierwsze (art. 11 ust. 1
 * ustawy o PIT; z pamięci, do potwierdzenia przez księgową, plan kadr sekcja 11).
 */
const WZORZEC = /^(\d+)-(\d+)-(\d+)$/;

/** Czy tekst to istniejący dzień RRRR-MM-DD (kontrola przez zapis z powrotem do postaci ISO). */
export function czyDzien(tekst: string): boolean {
  const m = WZORZEC.exec(tekst);
  if (!m) return false;
  const [, r, mc, d] = m;
  const data = new Date(Date.UTC(Number(r), Number(mc) - 1, Number(d)));
  return data.toISOString().split('T')[0] === tekst;
}

export function dataPrzychodu(dataWyplaty: string, dataPostawienia: string | null): string {
  if (!czyDzien(dataWyplaty)) throw new Error('Oczekiwano dnia RRRR-MM-DD jako daty wypłaty');
  if (dataPostawienia === null) return dataWyplaty;
  if (!czyDzien(dataPostawienia)) throw new Error('Oczekiwano dnia RRRR-MM-DD jako daty postawienia do dyspozycji');
  return dataPostawienia < dataWyplaty ? dataPostawienia : dataWyplaty;
}

/** Rok kalendarzowy dnia RRRR-MM-DD. */
export function rokDnia(dzien: string): number {
  return Number(dzien.split('-')[0]);
}
