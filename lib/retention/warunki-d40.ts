import { DNI_UPRZEDZENIA, terminUsunieciaFaktury } from '@/lib/retention/terminy';

/**
 * Co czeka przed usunięciem faktury po `scheduled_deletion_at` (krok O3, D40 i D41).
 * Funkcja czysta; woła ją `cron.retention-delete` przed planem usunięcia
 * (`plan-usuniecia.ts`). Faktura, której dotyczy jeden z powodów, zostaje (pliki i
 * wiersz) z nowym terminem, a wpis `retention.deletion_postponed` mówi dlaczego.
 *
 * - `cykl` (zawsze): faktura jest wzorem cyklu, który nie ma jeszcze kopii danych
 *   (D41, 00239); bez kopii usunięcie kasowałoby cykl. 30 dni, w tym czasie job
 *   dopisuje kopię (`recurring_snapshot_backfill`).
 * - `rok` (wyłącznik D40): termin liczony od końca roku wystawienia jeszcze nie minął,
 *   albo nie ma daty wystawienia (nie zgadujemy końca roku). Termin: północ po
 *   31 grudnia roku „wystawienie plus 11”, a przy braku daty 30 dni.
 * - `uprzedzenie` (wyłącznik D40): brak mailu z uprzedzeniem (30 dni, bo zadanie
 *   go wysyła przed tym przebiegiem) albo od maila minęło mniej niż 90 dni
 *   (termin: dzień wysyłki plus 90 dni).
 * Przy kilku powodach naraz obowiązuje najpóźniejszy termin.
 */
export const DNI_ODROCZENIA_D40 = 30;

export type PowodD40 = 'cykl' | 'rok' | 'uprzedzenie';

export interface OdroczenieD40 {
  id: string;
  powod: PowodD40;
  /** Nowy `scheduled_deletion_at` (ISO). */
  termin: string;
}

export function wstepnyFiltr(w: {
  kandydaci: ReadonlyArray<{ id: string; issue_date: string | null }>;
  wlaczone: boolean;
  /** Dzień wysłania uprzedzenia (ISO) po id faktury. */
  uprzedzenia: ReadonlyMap<string, string>;
  /** Faktury, które są wzorem cyklu bez kopii danych. */
  cyklBezKopii: ReadonlySet<string>;
  teraz: Date;
}): { dalej: string[]; odroczone: OdroczenieD40[] } {
  const dalej: string[] = [];
  const odroczone: OdroczenieD40[] = [];
  const najblizej = w.teraz.getTime() + DNI_ODROCZENIA_D40 * 86_400_000;
  for (const k of w.kandydaci) {
    const powody: Array<{ powod: PowodD40; ms: number }> = [];
    if (w.cyklBezKopii.has(k.id)) powody.push({ powod: 'cykl', ms: najblizej });
    if (w.wlaczone) {
      if (!k.issue_date) {
        powody.push({ powod: 'rok', ms: najblizej });
      } else {
        const ms = Date.parse(terminUsunieciaFaktury(k.issue_date));
        if (ms > w.teraz.getTime()) powody.push({ powod: 'rok', ms });
      }
      const wyslano = w.uprzedzenia.get(k.id);
      if (wyslano === undefined) {
        powody.push({ powod: 'uprzedzenie', ms: najblizej });
      } else {
        const ms = Date.parse(wyslano) + DNI_UPRZEDZENIA * 86_400_000;
        if (!Number.isFinite(ms) || ms > w.teraz.getTime()) powody.push({ powod: 'uprzedzenie', ms: Number.isFinite(ms) ? ms : najblizej });
      }
    }
    if (powody.length === 0) {
      dalej.push(k.id);
      continue;
    }
    const najdluzej = powody.reduce((a, b) => (b.ms > a.ms ? b : a));
    odroczone.push({ id: k.id, powod: najdluzej.powod, termin: new Date(najdluzej.ms).toISOString() });
  }
  return { dalej, odroczone };
}
