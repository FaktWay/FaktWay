import { terminDla } from '@/lib/ksiegowosc/kalendarz';

/**
 * Eksport towarów od 18.11.2026 (RP-EX-01, krok 2.3 planu kompletnej
 * aplikacji): art. 41 ust. 6 do 9a ustawy o VAT w brzmieniu Dz.U. 2026
 * poz. 1446. Czysta funkcja decyzji, bez bazy i bez zegara: z daty dostawy,
 * rozliczenia, daty otrzymania dowodów wywozu i „dziś” wynika, czy stawka 0 %,
 * w którym okresie dostawa trafia do ewidencji i kiedy jest korekta.
 *
 * Przy niskiej pewności wybieramy ścieżkę bezpieczną: brak dowodów w terminie
 * to stawka krajowa, nigdy 0 %; starych zasad (termin deklaracji sprzed
 * 18.11.2026) program nie rozstrzyga.
 */

/** Dzień wejścia nowych przepisów (14 dni od ogłoszenia 3.11.2026). */
export const EKSPORT_NOWE_ZASADY_OD = '2026-11-18';

export type RozliczenieVat = 'miesieczne' | 'kwartalne';

export interface OkresVat {
  rodzaj: 'miesiac' | 'kwartal';
  rok: number;
  numer: number;
}

export type StanEksportu =
  | 'zero_w_okresie_dostawy'
  | 'czeka_na_dowody'
  | 'przesuniete_na_nastepny_okres'
  | 'zero_w_nastepnym_okresie'
  | 'stawka_krajowa'
  | 'stare_zasady';

export interface WynikEksportu {
  stan: StanEksportu;
  /** `null`, dopóki stawka nie jest rozstrzygnięta albo dla starych zasad. */
  stawka: '0' | 'krajowa' | null;
  /** Okres, w którym dostawa trafia do ewidencji (null dla starych zasad). */
  okresWykazania: OkresVat | null;
  /** Ostatni dzień na dowody dla bieżącego etapu (przesunięty na dzień roboczy). */
  terminDowodow: string | null;
  /** Okres korekty podatku należnego po późniejszych dowodach (ust. 9). */
  korektaWOkresie: OkresVat | null;
}

export interface WejscieEksportu {
  dataDostawy: string;
  rozliczenie: RozliczenieVat;
  /** Data otrzymania dowodów wywozu albo `null`. */
  dowodyOtrzymane: string | null;
  dzis: string;
}

export type StanZaliczkiEksportu = 'zero_zaliczka' | 'czeka_na_wywoz' | 'czeka_na_dowody' | 'stawka_krajowa' | 'stare_zasady';

export interface WynikZaliczkiEksportu {
  stan: StanZaliczkiEksportu;
  stawka: '0' | 'krajowa' | null;
  /** Ostatni dzień 6-miesięcznego terminu wywozu (od końca miesiąca zapłaty). */
  terminWywozu: string;
}

export interface WejscieZaliczkiEksportu {
  dataZaplaty: string;
  dataWywozu: string | null;
  dowodyOtrzymane: string | null;
  dzis: string;
}

function dniWMiesiacu(rok: number, miesiac: number): number {
  return new Date(Date.UTC(rok, miesiac, 0)).getUTCDate();
}

function sprawdzData(wartosc: string, nazwa: string): void {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(wartosc);
  const dobra = m !== null && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= dniWMiesiacu(Number(m[1]), Number(m[2]));
  if (!dobra) throw new Error(`Eksport: ${nazwa} musi być datą RRRR-MM-DD, jest: ${wartosc}`);
}

function okresDaty(data: string, rozliczenie: RozliczenieVat): OkresVat {
  const rok = Number(data.slice(0, 4));
  const miesiac = Number(data.slice(5, 7));
  return rozliczenie === 'miesieczne'
    ? { rodzaj: 'miesiac', rok, numer: miesiac }
    : { rodzaj: 'kwartal', rok, numer: Math.ceil(miesiac / 3) };
}

function nastepny(okres: OkresVat): OkresVat {
  const maks = okres.rodzaj === 'miesiac' ? 12 : 4;
  return okres.numer === maks ? { ...okres, rok: okres.rok + 1, numer: 1 } : { ...okres, numer: okres.numer + 1 };
}

/** Termin deklaracji za okres: 25. dzień po okresie, przesunięty na dzień roboczy. */
function terminOkresu(okres: OkresVat): string {
  const miesiac = okres.rodzaj === 'miesiac' ? okres.numer : okres.numer * 3;
  const termin = terminDla({ rodzaj: 'vatJpk', rok: okres.rok, miesiac });
  if (termin === null) throw new Error(`Eksport: brak terminu deklaracji za okres ${okres.numer}/${okres.rok}, nie zgadujemy dat`);
  return termin.faktyczny;
}

export function rozliczEksport(wejscie: WejscieEksportu): WynikEksportu {
  const { dataDostawy, rozliczenie, dowodyOtrzymane: dowody, dzis } = wejscie;
  sprawdzData(dataDostawy, 'data dostawy');
  sprawdzData(dzis, 'dzień sprawdzenia');
  if (dowody !== null) {
    sprawdzData(dowody, 'data dowodów wywozu');
    if (dowody < dataDostawy) throw new Error('Eksport: dowody wywozu nie mogą być sprzed dostawy');
  }

  const okresA = okresDaty(dataDostawy, rozliczenie);
  const terminA = terminOkresu(okresA);
  // Art. 3 ustawy: nowe zasady, gdy termin deklaracji nie upłynął przed 18.11.2026.
  if (terminA < EKSPORT_NOWE_ZASADY_OD) {
    return { stan: 'stare_zasady', stawka: null, okresWykazania: null, terminDowodow: null, korektaWOkresie: null };
  }

  if (dowody !== null && dowody <= terminA) {
    return { stan: 'zero_w_okresie_dostawy', stawka: '0', okresWykazania: okresA, terminDowodow: terminA, korektaWOkresie: null };
  }
  if (dowody === null && dzis <= terminA) {
    return { stan: 'czeka_na_dowody', stawka: null, okresWykazania: okresA, terminDowodow: terminA, korektaWOkresie: null };
  }

  // Ust. 7: po terminie dostawa idzie do następnego okresu.
  const okresB = nastepny(okresA);
  const terminB = terminOkresu(okresB);
  if (dowody !== null && dowody <= terminB) {
    return { stan: 'zero_w_nastepnym_okresie', stawka: '0', okresWykazania: okresB, terminDowodow: terminB, korektaWOkresie: null };
  }
  if (dowody === null && dzis <= terminB) {
    return { stan: 'przesuniete_na_nastepny_okres', stawka: null, okresWykazania: okresB, terminDowodow: terminB, korektaWOkresie: null };
  }

  // Ust. 7a i 9: stawka krajowa, a późniejsze dowody to korekta w okresie ich otrzymania.
  return {
    stan: 'stawka_krajowa',
    stawka: 'krajowa',
    okresWykazania: okresB,
    terminDowodow: terminB,
    korektaWOkresie: dowody === null ? null : okresDaty(dowody, rozliczenie),
  };
}

/** Ust. 9a: zapłata przed eksportem, 0 % przy wywozie w 6 miesięcy od końca miesiąca zapłaty. */
export function zaliczkaEksport(wejscie: WejscieZaliczkiEksportu): WynikZaliczkiEksportu {
  const { dataZaplaty, dataWywozu: wywoz, dowodyOtrzymane: dowody, dzis } = wejscie;
  sprawdzData(dataZaplaty, 'data zapłaty');
  sprawdzData(dzis, 'dzień sprawdzenia');
  const rok = Number(dataZaplaty.slice(0, 4));
  const miesiac = Number(dataZaplaty.slice(5, 7));
  // Ostatni dzień miesiąca zapłaty + 6 (przejście przez grudzień załatwia przeniesienie roku).
  const index = rok * 12 + (miesiac - 1) + 6;
  const rokTerminu = Math.floor(index / 12);
  const miesiacTerminu = (index % 12) + 1;
  const terminWywozu = `${rokTerminu}-${String(miesiacTerminu).padStart(2, '0')}-${String(dniWMiesiacu(rokTerminu, miesiacTerminu)).padStart(2, '0')}`;

  if (wywoz !== null) sprawdzData(wywoz, 'data wywozu');
  if (dowody !== null) {
    sprawdzData(dowody, 'data dowodów wywozu');
    if (wywoz === null) throw new Error('Eksport: dowody wywozu bez daty wywozu');
    if (dowody < wywoz) throw new Error('Eksport: dowody wywozu nie mogą być sprzed wywozu');
  }

  if (wywoz !== null && wywoz < EKSPORT_NOWE_ZASADY_OD) {
    return { stan: 'stare_zasady', stawka: null, terminWywozu };
  }
  if (wywoz !== null && wywoz > terminWywozu) return { stan: 'stawka_krajowa', stawka: 'krajowa', terminWywozu };
  if (wywoz !== null && dowody !== null && dowody <= terminWywozu) return { stan: 'zero_zaliczka', stawka: '0', terminWywozu };
  if (dzis <= terminWywozu) return { stan: wywoz === null ? 'czeka_na_wywoz' : 'czeka_na_dowody', stawka: null, terminWywozu };
  return { stan: 'stawka_krajowa', stawka: 'krajowa', terminWywozu };
}
