/**
 * Nota odsetkowa (krok 2.9, D37): nota obciążeniowa z pozycjami „odsetki za
 * opóźnienie” i „rekompensata za koszty odzyskiwania należności”. Pozycje mają
 * kształt `NoteItem` (`lib/noty/model.ts`), więc zapis i numeracja NO/n/rok
 * idą istniejącą ścieżką not (00193); ten moduł tylko liczy i odmawia.
 *
 * Odmowy mają wyjście dla klienta (protokół naprawy, pkt 4). Nota odsetkowa
 * dotyczy transakcji handlowej (oba podmioty to przedsiębiorcy, art. 4a
 * ustawy o przeciwdziałaniu nadmiernym opóźnieniom); wobec konsumenta
 * FaktWay nie wystawia jej wcale.
 */
import { formatPlMoney } from '@/lib/format/pl';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';
import type { NbpRate } from '@/lib/flo/nbp';
import type { NoteItem } from '@/lib/noty/model';
import { roundToCents } from '@/lib/xml/invoice-calculator';

import type { InterestKind } from '@/lib/flo/interest';

import { obliczOdsetki, type WynikOdsetek } from './oblicz';
import { obliczRekompensate } from './rekompensata';

/**
 * DECYZJA AGENTA zamiast księgowej (do potwierdzenia przed włączeniem u
 * klientów): wystawiona nota nie trafia do KPiR, ewidencji ani JPK sama.
 * Odsetki za opóźnienie i rekompensata związane z działalnością są przychodem
 * z działalności gospodarczej dopiero w dniu otrzymania zapłaty (naliczone,
 * a nieotrzymane odsetki nie są przychodem: art. 14 ust. 3 pkt 10 ustawy o
 * PIT, z pamięci). Wpis do KPiR robi księgowa przy wpłacie; nie jest to
 * przychód z faktury, nota nie ma VAT.
 */
export const UJECIE_PRZYCHODU_NOTY_ODSETKOWEJ =
  'Nota odsetkowa nie trafia do KPiR, ewidencji ani JPK sama i nie ma VAT. Odsetki i rekompensata są przychodem z działalności w dniu otrzymania zapłaty, a nie w dniu wystawienia noty (naliczone, a nieotrzymane odsetki nie są przychodem; art. 14 ust. 3 pkt 10 ustawy o PIT, z pamięci, do potwierdzenia przez księgową). Wpis robi księgowa przy wpłacie.';

export type PowodOdmowyNoty =
  | 'nie_transakcja_handlowa'
  | 'zle_dane'
  | 'brak_opoznienia'
  | 'okres_poza_rejestrem'
  | 'brak_kursu';

export interface WejscieNotyOdsetkowej {
  kwotaBrutto: number;
  terminZaplaty: string;
  /** Dzień naliczenia (wyłącznie), np. dzień zapłaty albo wystawienia noty. */
  doDnia: string;
  nabywcaJestPrzedsiebiorca: boolean;
  nabywcaToPodmiotLeczniczy: boolean;
  tabeleEur: readonly NbpRate[];
  numerFaktury: string;
  /** Rekompensata już naliczona wcześniej do tej faktury (przysługuje raz). */
  pominRekompensate?: boolean;
}

export type WynikNotyOdsetkowej =
  | {
      ok: true;
      tytul: string;
      pozycje: NoteItem[];
      suma: number;
      odsetki: Extract<WynikOdsetek, { ok: true }> & { rodzaj: InterestKind };
      rekompensata: { eur: 40 | 70 | 100; kurs: number; numerTabeli: string; dataTabeli: string; pln: number } | null;
      rozliczenie: string[];
      ujecieWKpir: string;
    }
  | { ok: false; powod: PowodOdmowyNoty; komunikat: string; wyjscie: string };

const WYJSCIE_RECZNIE =
  'Wystaw notę obciążeniową ręcznie (Noty, Nowa nota) z kwotą i opisem policzonymi samodzielnie albo skonsultuj ją z księgową.';

const procent = (stawka: number) => `${formatPlMoney(roundToCents(stawka * 100))} %`;
const dataPl = (iso: string) => iso.split('-').reverse().join('.');

export function zbudujNoteOdsetkowa(w: WejscieNotyOdsetkowej): WynikNotyOdsetkowej {
  if (!w.nabywcaJestPrzedsiebiorca) {
    return {
      ok: false,
      powod: 'nie_transakcja_handlowa',
      komunikat: `Faktura ${w.numerFaktury}: nabywca nie jest przedsiębiorcą, więc nota odsetkowa w transakcji handlowej nie przysługuje.`,
      wyjscie: 'Odsetki ustawowe za opóźnienie od konsumenta dochodzi się wezwaniem do zapłaty z odsetkami z art. 481 KC. Użyj wezwania do zapłaty przy fakturze.',
    };
  }

  const rodzaj: InterestKind = w.nabywcaToPodmiotLeczniczy ? 'commercial_public_health' : 'commercial';
  const od = addDaysToIsoDate(w.terminZaplaty, 1) ?? '';
  const odsetki = obliczOdsetki({ kwota: w.kwotaBrutto, od, do: w.doDnia, rodzaj });

  if (!odsetki.ok) {
    if (odsetki.powod === 'brak_opoznienia') {
      return {
        ok: false,
        powod: 'brak_opoznienia',
        komunikat: `Faktura ${w.numerFaktury}: do dnia ${dataPl(w.doDnia)} nie ma dni opóźnienia po terminie ${dataPl(w.terminZaplaty)}.`,
        wyjscie: 'Wystaw notę w dniu, od którego minął co najmniej jeden dzień po terminie płatności.',
      };
    }
    if (odsetki.powod === 'okres_poza_rejestrem') {
      const luka = odsetki.luki[0];
      return {
        ok: false,
        powod: 'okres_poza_rejestrem',
        komunikat: `Faktura ${w.numerFaktury}: za okres od ${dataPl(luka?.from ?? w.terminZaplaty)} FaktWay nie zna jeszcze urzędowej stawki odsetek (obwieszczenia obejmują okres do 31.12.2026 i od 1.01.2025). Nie podajemy kwoty, której nie umiemy obronić.`,
        wyjscie: WYJSCIE_RECZNIE,
      };
    }
    return {
      ok: false,
      powod: 'zle_dane',
      komunikat: `Faktura ${w.numerFaktury}: kwota albo daty są nieprawidłowe.`,
      wyjscie: 'Sprawdź kwotę brutto faktury i termin płatności.',
    };
  }

  const pozycje: NoteItem[] = [];
  const rozliczenie: string[] = [];

  if (odsetki.suma > 0) {
    const okres = `${dataPl(odsetki.okresy[0]!.od)} do ${dataPl(w.doDnia)} (bez dnia ${dataPl(w.doDnia)})`;
    pozycje.push({
      description: `Odsetki za opóźnienie w transakcji handlowej od kwoty ${formatPlMoney(w.kwotaBrutto)} PLN, faktura ${w.numerFaktury}, za okres ${okres}`,
      amount: odsetki.suma,
    });
  }
  for (const o of odsetki.okresy) {
    rozliczenie.push(
      `${dataPl(o.od)} do ${dataPl(o.do)} (${o.dni} dni), stawka ${procent(o.stawka)} w skali roku: ${formatPlMoney(o.kwota)} PLN`,
    );
  }

  let rekompensata: Extract<WynikNotyOdsetkowej, { ok: true }>['rekompensata'] = null;
  if (!w.pominRekompensate) {
    const r = obliczRekompensate({ kwotaSwiadczenia: w.kwotaBrutto, terminZaplaty: w.terminZaplaty, tabeleEur: w.tabeleEur });
    if (!r.ok) {
      return {
        ok: false,
        powod: r.powod === 'zle_dane' ? 'zle_dane' : 'brak_kursu',
        komunikat: `Faktura ${w.numerFaktury}: nie ma średniego kursu euro NBP z ostatniego dnia roboczego miesiąca przed miesiącem wymagalności, więc nie przeliczymy rekompensaty.`,
        wyjscie: 'Spróbuj za chwilę (kurs pobieramy z NBP). Jeśli to się powtarza, wyłącz rekompensatę w formularzu i wystaw notę tylko z odsetkami.',
      };
    }
    rekompensata = { eur: r.eur, kurs: r.kurs, numerTabeli: r.numerTabeli, dataTabeli: r.dataTabeli, pln: r.pln };
    pozycje.push({
      description: `Rekompensata za koszty odzyskiwania należności ${r.eur} EUR (art. 10 ust. 1 ustawy o przeciwdziałaniu nadmiernym opóźnieniom), faktura ${w.numerFaktury}, kurs ${String(r.kurs).replace('.', ',')} z tabeli ${r.numerTabeli} z dnia ${dataPl(r.dataTabeli)}`,
      amount: r.pln,
    });
    rozliczenie.push(
      `Rekompensata ${r.eur} EUR po średnim kursie NBP ${String(r.kurs).replace('.', ',')} (tabela ${r.numerTabeli} z dnia ${dataPl(r.dataTabeli)}): ${formatPlMoney(r.pln)} PLN`,
    );
  }

  if (pozycje.length === 0) {
    return {
      ok: false,
      powod: 'brak_opoznienia',
      komunikat: `Faktura ${w.numerFaktury}: odsetki za ten okres wynoszą 0,00 PLN, a rekompensata jest wyłączona, więc nie ma czego naliczyć.`,
      wyjscie: 'Wystaw notę później albo włącz rekompensatę.',
    };
  }

  return {
    ok: true,
    tytul: `Nota odsetkowa do faktury ${w.numerFaktury}`,
    pozycje,
    suma: pozycje.reduce((s, p) => roundToCents(s + p.amount), 0),
    odsetki: { ...odsetki, rodzaj },
    rekompensata,
    rozliczenie,
    ujecieWKpir: UJECIE_PRZYCHODU_NOTY_ODSETKOWEJ,
  };
}
