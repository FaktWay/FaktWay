import { czyDzien, rokDnia } from '@/lib/kadry/rachunek/data-przychodu';
import { najblizszyDzienRoboczy } from '@/lib/ksiegowosc/kalendarz';
import { odmowaPpk } from './odmowy';
import { brakujacePpk, PARAMETRY_PPK, type ParametryPpk } from './parametry';
import type { OdmowaPpk } from './typy';

/**
 * Termin przelewu wpłat PPK do instytucji finansowej (K12, I-16): dzień z
 * rejestru w miesiącu następującym po miesiącu wypłaty, dzień wolny przesuwa
 * termin na następny dzień roboczy (kalendarz z `lib/ksiegowosc/kalendarz.ts`,
 * ten sam co w kadrach i księgowości). Brak potwierdzonego rejestru to odmowa.
 */
export interface TerminPrzelewuPpk {
  nominalny: string;
  faktyczny: string;
  przesuniety: boolean;
}

export type WynikTerminuPpk = { ok: true; termin: TerminPrzelewuPpk } | { ok: false; odmowa: OdmowaPpk };

export function terminPrzelewuPpk(dataWyplaty: string, rejestr: Readonly<Record<number, ParametryPpk>> = PARAMETRY_PPK): WynikTerminuPpk {
  if (!czyDzien(dataWyplaty)) return odmowaPpk('nieprawidlowe_dane_ppk');
  const rok = rokDnia(dataWyplaty);
  const brak = brakujacePpk(rejestr, rok);
  if (brak) return odmowaPpk(brak.powod);
  const dzien = rejestr[rok].ppk.liczby.terminPrzelewuDzien.wartosc as number;
  const [r, m] = dataWyplaty.split('-').map(Number);
  // Date.UTC przenosi miesiąc po grudniu na styczeń następnego roku (m jest numerem od jedynki, więc to już „następny” miesiąc w liczeniu od zera).
  const nominalnyDzien = new Date(Date.UTC(r, m, dzien));
  const iso = (d: Date) => d.toISOString().split('T')[0];
  const nominalny = iso(nominalnyDzien);
  const faktyczny = iso(najblizszyDzienRoboczy(nominalnyDzien));
  return { ok: true, termin: { nominalny, faktyczny, przesuniety: faktyczny !== nominalny } };
}
