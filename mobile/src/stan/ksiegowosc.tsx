/**
 * Księgowość na prawdziwym koncie (M10b): „Ten miesiąc” z
 * `GET /api/mobile/v1/ksiegowosc`, to samo wyliczenie co strona
 * `reports/ten-miesiac` (terminy, kwoty, dane do przelewu, stan wersji i zapłat).
 *
 * Magazyn jest w `lib/ten-miesiac.ts`: lista, arkusz „Dane do przelewu” i Pulpit widzą
 * te same odpowiedzi. Kwoty są w groszach. Na danych przykładowych `useTenMiesiac`
 * zwraca `null`. Importy względne, bo hook uruchamia też
 * `tests/unit/mobile-ten-miesiac-odswiezanie.test.tsx`.
 *
 * Od M10d z nadwyżką VAT wpisaną przy pozycji VAT (`?nadwyzka=` jak strona; klucz
 * magazynu ją zawiera, więc arkusz przelewu dostaje ją w parametrach trasy) oraz
 * z listą i formularzem zapłat spoza wyliczenia (`TenMiesiacDodatki`).
 */
import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';

import { kluczTenMiesiac, pobierzTenMiesiac, subskrybujTenMiesiac, wpisTenMiesiac, type PytanieTenMiesiac, type TenMiesiacTelefonu } from '../lib/ten-miesiac';
import { useKontoFirmy } from './dane';

export type { TenMiesiacTelefonu } from '../lib/ten-miesiac';

export type StanTenMiesiac = {
  stan: 'ladowanie' | 'gotowe' | 'blad';
  dane?: TenMiesiacTelefonu;
  /** Zdanie dla klienta, gdy ostatnie pytanie się nie udało; `dane` są wtedy z poprzedniego. */
  blad?: string;
  odswiez: () => Promise<void>;
};

/**
 * `miesiac`: RRRR-MM albo `undefined` (domyślny, poprzedni miesiąc). `nadwyzka`:
 * P_39 w pełnych złotych wpisane przy pozycji VAT (same cyfry) albo `undefined`.
 * Pyta przy otwarciu; ekran, który zostaje otwarty, pyta od nowa sam (`stan/swiezy.ts`).
 */
export function useTenMiesiac(miesiac?: string, nadwyzka?: string): StanTenMiesiac | null {
  const k = useKontoFirmy();
  const firma = k?.firma?.id;
  const pytanie: PytanieTenMiesiac | undefined = k?.konto && firma ? { konto: k.konto.konto.id, firma, miesiac, nadwyzka } : undefined;
  const klucz = pytanie && kluczTenMiesiac(pytanie);
  const wpis = useSyncExternalStore(subskrybujTenMiesiac, () => wpisTenMiesiac(klucz));

  const odswiez = async () => {
    if (k && pytanie) await pobierzTenMiesiac(pytanie, k.zapytaj);
  };
  const pobierzTeraz = useEffectEvent(() => odswiez());
  useEffect(() => {
    if (klucz) void pobierzTeraz();
  }, [klucz]);

  if (!k) return null;
  return { stan: wpis.stan, dane: wpis.dane, blad: wpis.blad, odswiez };
}

const MIESIAC = new Intl.DateTimeFormat('pl-PL', { month: 'long', year: 'numeric' });

/** „październik 2026” z RRRR-MM. */
export function nazwaMiesiaca(miesiac: string): string {
  return MIESIAC.format(new Date(`${miesiac}-15T12:00:00Z`));
}

/** Reguła w pliku bez React Native, bo używa jej też Pulpit (`lib/pulpit.ts`). */
export { doZaplatyGr } from '../lib/do-zaplaty';
