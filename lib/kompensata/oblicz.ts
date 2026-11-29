/**
 * Kompensata, czyli potrącenie wzajemnych należności z kontrahentem (krok 2.9,
 * PR3). Moduł czysty: z listy naszych należności (faktury sprzedaży) i naszych
 * zobowiązań (faktury kosztowe) wylicza, ile i z których pozycji da się
 * potrącić. Niczego nie zapisuje i nie oznacza faktur jako zapłaconych.
 *
 * Zasady (decyzja agenta zamiast księgowej i prawnika, z pamięci, do
 * potwierdzenia; opis w `UJECIE_KOMPENSATY`):
 * - art. 498 § 1 KC: potrącać można wierzytelności pieniężne tego samego
 *   rodzaju, obie wymagalne; wierzytelność z terminem jest wymagalna w dniu
 *   terminu (opóźnienie liczy się od dnia następnego), więc `termin <= dzień`;
 * - tylko PLN: waluty obcej nie mieszamy (fail-closed, bez przeliczania);
 * - kwota potrącenia to mniejsza z dwóch sum wymagalnych pozycji, a pozycje
 *   schodzą od najstarszego terminu (ostatnia może zejść częściowo), co daje
 *   ten sam wynik przy każdym ponowieniu;
 * - liczymy w groszach (liczby całkowite), nigdy na ułamkach.
 */

import { roundToCents, toGrosze } from '@/lib/xml/invoice-calculator';

export interface PozycjaKompensaty {
  id: string;
  /** Numer do wydruku, np. „FV 12/2026”. */
  numer: string;
  /** Kwota pozostała do zapłaty (brutto), w złotych. */
  kwota: number;
  /** Termin płatności RRRR-MM-DD. */
  termin: string;
  waluta: string;
}

export interface PozycjaPoKompensacie {
  id: string;
  numer: string;
  kwota: number;
  termin: string;
  potracono: number;
  pozostaje: number;
}

export type PowodOdmowyKompensaty =
  | 'zle_dane'
  | 'waluta_inna_niz_pln'
  | 'brak_wzajemnosci'
  | 'brak_wymagalnych';

export type WynikKompensaty =
  | {
      ok: true;
      kwota: number;
      naleznosci: PozycjaPoKompensacie[];
      zobowiazania: PozycjaPoKompensacie[];
      pominiete: Array<{ id: string; powod: 'niewymagalna' }>;
      saldoPoKompensacie: { strona: 'naleznosci' | 'zobowiazania' | 'brak'; kwota: number };
    }
  | { ok: false; powod: PowodOdmowyKompensaty; komunikat: string };

export const UJECIE_KOMPENSATY =
  'Kompensata nie zmienia sama statusu faktur, KPiR, ewidencji ani JPK. Potrącenie wymaga oświadczenia ' +
  'jednej ze stron (art. 499 KC) albo umowy stron; po jego złożeniu zapłatę faktur oznacza użytkownik albo księgowa ' +
  'z datą oświadczenia (z pamięci, do potwierdzenia).';

const DATA = /^\d{4}-\d{2}-\d{2}$/;

function grosze(kwota: number): number | null {
  if (typeof kwota !== 'number' || !Number.isFinite(kwota) || kwota <= 0) return null;
  // Więcej niż dwa miejsca po przecinku to błąd danych, nie powód do zaokrąglania.
  if (Math.abs(roundToCents(kwota) - kwota) > 1e-9) return null;
  const g = toGrosze(kwota);
  return g > 0 ? g : null;
}

const dataPoprawna = (iso: string) => typeof iso === 'string' && DATA.test(iso) && !Number.isNaN(Date.parse(`${iso}T00:00:00Z`));

const odmowa = (powod: PowodOdmowyKompensaty, komunikat: string): WynikKompensaty => ({ ok: false, powod, komunikat });

function wypisz(pozycje: PozycjaKompensaty[]): string {
  return pozycje.map((p) => p.numer).join(', ');
}

interface Wewn extends PozycjaKompensaty { g: number }

function rozlicz(pozycje: Wewn[], suma: number): PozycjaPoKompensacie[] {
  let reszta = suma;
  return [...pozycje]
    .sort((a, b) => (a.termin === b.termin ? (a.id < b.id ? -1 : 1) : a.termin < b.termin ? -1 : 1))
    .map((p) => {
      const potracono = Math.min(p.g, reszta);
      reszta -= potracono;
      return { id: p.id, numer: p.numer, kwota: p.g / 100, termin: p.termin, potracono: potracono / 100, pozostaje: (p.g - potracono) / 100 };
    });
}

export function obliczKompensate(wejscie: {
  dzien: string;
  naleznosci: PozycjaKompensaty[];
  zobowiazania: PozycjaKompensaty[];
}): WynikKompensaty {
  const { dzien, naleznosci, zobowiazania } = wejscie;
  if (!dataPoprawna(dzien)) return odmowa('zle_dane', 'Podaj poprawny dzień kompensaty (RRRR-MM-DD).');

  const wszystkie = [...naleznosci, ...zobowiazania];
  const widziane = new Set<string>();
  for (const p of wszystkie) {
    if (!p || typeof p.id !== 'string' || !p.id || grosze(p.kwota) === null || !dataPoprawna(p.termin)) {
      return odmowa('zle_dane', `Dokument ${p?.numer ?? '(bez numeru)'} ma niepoprawną kwotę lub termin płatności. Popraw dokument i spróbuj ponownie.`);
    }
    if (widziane.has(p.id)) {
      return odmowa('zle_dane', `Dokument ${p.numer} występuje na liście więcej niż raz. Usuń duplikat, żeby nie potrącić go dwa razy.`);
    }
    widziane.add(p.id);
  }

  const obca = wszystkie.filter((p) => p.waluta !== 'PLN');
  if (obca.length > 0) {
    return odmowa('waluta_inna_niz_pln', `Kompensata obejmuje tylko faktury w złotych. Wyłącz z niej: ${wypisz(obca)}.`);
  }

  if (naleznosci.length === 0 || zobowiazania.length === 0) {
    const strona = naleznosci.length === 0 ? zobowiazania : naleznosci;
    return odmowa(
      'brak_wzajemnosci',
      `Kompensata wymaga należności i zobowiązań wobec tego samego kontrahenta. Po jednej stronie brak dokumentów (po drugiej: ${wypisz(strona)}).`,
    );
  }

  const pominiete: Array<{ id: string; powod: 'niewymagalna' }> = [];
  const wymagalne = (lista: PozycjaKompensaty[]): Wewn[] =>
    lista.flatMap((p) => {
      if (p.termin > dzien) {
        pominiete.push({ id: p.id, powod: 'niewymagalna' });
        return [];
      }
      return [{ ...p, g: grosze(p.kwota) as number }];
    });
  const nal = wymagalne(naleznosci);
  const zob = wymagalne(zobowiazania);
  if (nal.length === 0 || zob.length === 0) {
    return odmowa(
      'brak_wymagalnych',
      `Po jednej ze stron nie ma dokumentu wymagalnego na dzień ${dzien}, a potrącać można tylko wymagalne wierzytelności. Poczekaj do terminu płatności: ${wypisz([...naleznosci, ...zobowiazania].filter((p) => p.termin > dzien))}.`,
    );
  }

  const sumaNal = nal.reduce((s, p) => s + p.g, 0);
  const sumaZob = zob.reduce((s, p) => s + p.g, 0);
  const kwota = Math.min(sumaNal, sumaZob);
  const roznica = sumaNal - sumaZob;
  return {
    ok: true,
    kwota: kwota / 100,
    naleznosci: rozlicz(nal, kwota),
    zobowiazania: rozlicz(zob, kwota),
    pominiete,
    saldoPoKompensacie: {
      strona: roznica > 0 ? 'naleznosci' : roznica < 0 ? 'zobowiazania' : 'brak',
      kwota: Math.abs(roznica) / 100,
    },
  };
}
