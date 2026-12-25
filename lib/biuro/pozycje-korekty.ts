/**
 * Co korekta zmienia w pozycjach faktury (Z-092): czy każda poprawiana pozycja ma niższe netto i VAT przy tej samej
 * stawce. Czyta to ocena korekt w porównaniu z JPK_V7M (`ocena-jpk.ts`, reguła R-0092-v8).
 *
 * Czego nie da się porównać (brak pozycji, powtórzona nazwa, kwoty pozycji inne niż kwota korekty), to `null`,
 * czyli „nie wiemy”. Pozycja bez zmian nie jest poprawiana, więc się nie liczy. Moduł czysty, kwoty w groszach.
 */

import type { KwotyGr } from '@/lib/biuro/kontrola-jpk';
import type { CorrectionLine } from '@/lib/import/fa3-parser';
import { grosze } from '@/lib/import/fa3-line-amounts';
import { groszeZBazy } from '@/lib/import/bank/ekran';

export interface ZmianaPozycji {
  /** Różne stawki poprawianych pozycji. */
  stawki: string[];
  /** Każda poprawiana pozycja ma niższe netto i VAT. */
  wDol: boolean;
  /** Któraś pozycja ma po korekcie inną stawkę albo jest dopisana. */
  innaStawka: boolean;
}

/** `null` w kwocie: jest, ale nie do odczytania; `undefined`: pozycja jej nie podaje. */
export interface PozycjaKorekty {
  nazwa: string;
  stawka: string;
  /** Stan przed korektą. Gdy nie ma go żadna pozycja, pozycje to same różnice. */
  przed?: boolean;
  nettoGr?: number | null;
  bruttoGr?: number | null;
  vatGr?: number | null;
}

/** Pozycje z pliku FA(3): import i skrzynka KSeF. */
export const pozycjeZPliku = (pozycje: readonly CorrectionLine[]): PozycjaKorekty[] => {
  const kwota = (tekst: string | undefined) => (tekst === undefined ? undefined : grosze(tekst));
  return pozycje.map((p) => ({ nazwa: p.name, stawka: p.vatRate, przed: p.before === true, nettoGr: kwota(p.net), bruttoGr: kwota(p.gross), vatGr: kwota(p.vat) }));
};

/** Pozycje zapisane w FaktWay, z kwotami w złotych. */
export const pozycjeZFaktway = (pozycje: readonly { name: string; vatRate: string; netAmount: number; vatAmount?: number }[], przed = false): PozycjaKorekty[] =>
  pozycje.map((p) => ({ nazwa: p.name, stawka: p.vatRate, przed, nettoGr: groszeZBazy(p.netAmount), vatGr: groszeZBazy(p.vatAmount) }));

interface Roznica { stawkaPrzed: string | null; stawkaPo: string | null; kwota: number; vat: number | undefined }

export function zmianaPozycji(pozycje: readonly PozycjaKorekty[], korekta: KwotyGr): ZmianaPozycji | null {
  if (pozycje.length === 0 || korekta.nettoGr === null || korekta.vatGr === null) return null;
  // Faktura w cenach brutto nie ma netto pozycji. Przy tej samej stawce niższe brutto to niższe netto i VAT.
  const pole = (['nettoGr', 'bruttoGr'] as const).find((p) => pozycje.every((x) => x[p] !== undefined));
  const zVat = pozycje.some((x) => x.vatGr !== undefined);
  if (!pole || pozycje.some((x) => x[pole] === null || x.vatGr === null || (zVat && x.vatGr === undefined))) return null;
  const wiersze = pozycje.map((x) => ({ nazwa: x.nazwa.trim(), stawka: x.stawka.trim(), przed: x.przed === true, kwota: x[pole] as number, vat: x.vatGr as number | undefined }));

  const przed = wiersze.filter((w) => w.przed);
  let po = wiersze.filter((w) => !w.przed);
  let roznice: Roznica[];
  if (przed.length === 0) {
    roznice = po.map((w) => ({ stawkaPrzed: w.stawka, stawkaPo: w.stawka, kwota: w.kwota, vat: w.vat }));
  } else {
    // Najpierw pozycje bez zmian, potem ta sama nazwa. Gdy nazwa zmienionej pozycji się powtarza, choćby przy pozycji
    // bez zmian, program nie wie, która przeszła w którą.
    const zmienione = przed.filter((p) => {
      const i = po.findIndex((x) => x.nazwa === p.nazwa && x.stawka === p.stawka && x.kwota === p.kwota && x.vat === p.vat);
      if (i !== -1) po = po.filter((_, k) => k !== i);
      return i === -1;
    });
    const ile = (stanPrzed: boolean, nazwa: string) => wiersze.filter((w) => w.przed === stanPrzed && w.nazwa === nazwa).length;
    if ([...zmienione, ...po].some((x) => ile(true, x.nazwa) > 1 || ile(false, x.nazwa) > 1)) return null;
    roznice = [
      ...zmienione.map((p): Roznica => {
        const x = po.find((w) => w.nazwa === p.nazwa);
        // Usunięta pozycja: po korekcie zero w tej samej stawce.
        return { stawkaPrzed: p.stawka, stawkaPo: x ? x.stawka : p.stawka, kwota: (x?.kwota ?? 0) - p.kwota, vat: p.vat === undefined ? undefined : (x?.vat ?? 0) - p.vat };
      }),
      ...po.filter((x) => !zmienione.some((p) => p.nazwa === x.nazwa)).map((x): Roznica => ({ stawkaPrzed: null, stawkaPo: x.stawka, kwota: x.kwota, vat: x.vat })),
    ];
  }

  const poprawione = roznice.filter((r) => r.kwota !== 0 || (r.vat ?? 0) !== 0 || r.stawkaPrzed !== r.stawkaPo);
  // Pozycje mają dać kwotę całej korekty; grosz na pozycję zostaje na zaokrąglenia.
  const razem = roznice.reduce((s, r) => s + r.kwota, 0);
  const calosc = pole === 'nettoGr' ? korekta.nettoGr : korekta.nettoGr + korekta.vatGr;
  if (poprawione.length === 0 || Math.abs(razem - calosc) > poprawione.length) return null;
  return {
    stawki: [...new Set(poprawione.flatMap((r) => [r.stawkaPrzed, r.stawkaPo]).filter((s) => s !== null))],
    wDol: poprawione.every((r) => r.kwota < 0 && (r.vat === undefined || r.vat < 0)),
    innaStawka: poprawione.some((r) => r.stawkaPrzed !== r.stawkaPo),
  };
}
