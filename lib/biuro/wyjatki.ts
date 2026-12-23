/**
 * Wyjątki miesiąca klienta (Z-029): dokumenty, które biuro ma obejrzeć, z powodem.
 * Funkcja czysta. Wyjątek to prośba o obejrzenie, nie ocena podatkowa.
 *
 * Jeden koszt daje jeden wyjątek z połączonymi powodami. Klucz trafia do
 * `biuro_sprawdz_wyjatek` i do dziennika, więc nie ma w nim NIP-u ani nazw. Kwota
 * w kluczu sprawia, że po jej zmianie sprawdzony wyjątek wraca.
 */

import { formatMoneyPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';

import type { DaneKlienta, KosztKlienta } from './miesiac-klienta-dane';

/** Wszystkie progi listy kontrolnej i wyjątków. */
export const PROGI = {
  /** Tyle poprzednich miesięcy to historia firmy. */
  miesiaceHistorii: 6,
  /** Kwota nietypowa: co najmniej 1 000 zł brutto… */
  nietypowaOdGr: 100_000,
  /** …i ponad trzykrotność mediany kosztów z historii… */
  krotnoscMediany: 3,
  /** …gdy historia ma co najmniej tyle kosztów. */
  minKosztowHistorii: 5,
  /** Suma sprzedaży albo kosztów zmieniona o więcej procent niż tyle to „uwaga”. */
  duzaZmianaProc: 50,
} as const;

export interface Wyjatek {
  klucz: string;
  tytul: string;
  powod: string;
  link: string;
}

export interface WynikWyjatkow {
  /** Bez kluczy ze `sprawdzone_wyjatki`. */
  otwarte: Wyjatek[];
  /** Czego nie udało się odczytać: pusta lista z błędem to nie „nic do obejrzenia”. */
  bledy: string[];
}

/** Kwota kosztu w walucie, w której stoi w bazie. */
export function kwotaKosztu(k: Pick<KosztKlienta, 'bruttoGr' | 'waluta'>): string {
  if (k.bruttoGr === null) return 'bez czytelnej kwoty';
  return k.waluta ? formatMoneyPlain(k.bruttoGr / 100, k.waluta) : `${formatMoneyPlain(k.bruttoGr / 100, 'PLN').replace(/ zł$/, '')} w nieustalonej walucie`;
}

/** Nieopisane koszty, o które nikt nie pyta klienta. Ta sama reguła w wierszu „koszty” i w wyjątkach. */
export function kosztyDoOpisania(koszty: readonly KosztKlienta[], oKtorePytamy: ReadonlySet<string>): KosztKlienta[] {
  return koszty.filter((k) => !k.opisany && !oKtorePytamy.has(k.id));
}

/** Podwojona mediana w groszach: przy parzystej liczbie kosztów połowa grosza zostaje liczbą całkowitą. */
export function podwojonaMediana(kwotyGr: readonly number[]): number | null {
  if (kwotyGr.length === 0) return null;
  const rosnaco = [...kwotyGr].sort((a, b) => a - b);
  const gorny = rosnaco.length >> 1;
  const dolny = (rosnaco.length - 1) >> 1;
  return rosnaco[dolny]! + rosnaco[gorny]!;
}

type Powod = { etykieta: string; zdanie: string };

export function wyjatki(dane: DaneKlienta): WynikWyjatkow {
  const bledy = [dane.koszty, dane.pytania, dane.zapis].flatMap((o) => (o.ok ? [] : [o.komunikat]));
  const pytamy = new Set(dane.pytania.ok ? dane.pytania.dane.flatMap((p) => p.kosztId ?? []) : []);
  const { miesiac: koszty, historia } = dane.koszty.ok ? dane.koszty.dane : { miesiac: [], historia: [] };

  const doOpisania = new Set(kosztyDoOpisania(koszty, pytamy).map((k) => k.id));
  const znaneNipy = new Set(historia.flatMap((k) => k.nip ?? []));
  const kwotyHistorii = historia.flatMap((k) => (k.waluta === 'PLN' && k.bruttoGr !== null ? [k.bruttoGr] : []));
  const mediana2 = kwotyHistorii.length >= PROGI.minKosztowHistorii ? podwojonaMediana(kwotyHistorii) : null;

  const lista: Wyjatek[] = [];
  for (const k of koszty) {
    const powody: Powod[] = [];
    if (doOpisania.has(k.id)) {
      powody.push({ etykieta: 'koszt do opisania', zdanie: `Koszt ${kwotaKosztu(k)} brutto z ${formatIsoDatePl(k.dataWystawienia)} nie jest opisany.` });
    }
    if (k.nip !== null && !znaneNipy.has(k.nip)) {
      powody.push({ etykieta: 'nowy dostawca', zdanie: `W ${PROGI.miesiaceHistorii} poprzednich miesiącach nie było kosztu od tego dostawcy (NIP ${k.nip}).` });
    }
    if (mediana2 !== null && nietypowa(k, mediana2)) {
      powody.push({
        etykieta: 'nietypowa kwota',
        zdanie:
          `Kwota ${kwotaKosztu(k)} brutto to ponad ${PROGI.krotnoscMediany} razy więcej niż typowy koszt firmy: ` +
          `mediana z ${kwotyHistorii.length} kosztów z ${PROGI.miesiaceHistorii} poprzednich miesięcy to ${formatMoneyPlain(mediana2 / 200, 'PLN')}.`,
      });
    }
    if (powody.length === 0) continue;
    const etykiety = powody.map((p) => p.etykieta).join(', ');
    lista.push({
      klucz: `koszt:${k.id}:${k.bruttoGr ?? 'brak'}`,
      tytul: `${etykiety[0]!.toUpperCase()}${etykiety.slice(1)}: ${k.dostawca}`,
      powod: powody.map((p) => p.zdanie).join(' '),
      link: `/expenses/${k.id}`,
    });
  }

  const sprawdzone = new Set(dane.zapis.ok ? dane.zapis.dane?.sprawdzone_wyjatki : []);
  return { otwarte: lista.filter((w) => !sprawdzone.has(w.klucz)), bledy };
}

/** Porównanie na podwojonych groszach, bez ułamków. */
function nietypowa(k: KosztKlienta, mediana2: number): boolean {
  return k.waluta === 'PLN' && k.bruttoGr !== null && k.bruttoGr >= PROGI.nietypowaOdGr && 2 * k.bruttoGr > PROGI.krotnoscMediany * mediana2;
}
