/**
 * Pytania od biura (Z-030): lista z `GET /biuro/pytania` i odpowiedź przez
 * `POST /biuro/pytania/{id}/odpowiedz`. Na danych przykładowych lista i odpowiedzi żyją w pamięci.
 */
import { useSyncExternalStore } from 'react';

import { PYTANIA_PRZYKLADOWE } from '@/dane-przykladowe/pulpit';
import type { PytaniaOdpowiedz } from '@/lib/api/kontrakt-pytania';
import { bezPytania, listaFirmy, SCIEZKA_PYTAN, type Wysylka } from '@/lib/pytania';
import { kosztyZPytan } from '@/lib/wydatek/skad';
import { czyscPrzyKoncuSesji } from '@/stan/czyszczenie';
import { useKontoFirmy } from '@/stan/dane';
import { useOdczyt, type StanOdczytu } from '@/stan/odczyt';

export type Pytania = StanOdczytu<PytaniaOdpowiedz> & Wysylka & {
  /** Firma, o którą są te pytania; `null` na danych przykładowych i zanim wczyta się konto. */
  firma: string | null;
};

const PRZYKLAD: PytaniaOdpowiedz = { wlaczone: true, mozeOdpowiadac: true, pytania: PYTANIA_PRZYKLADOWE };
let przyklad = PRZYKLAD;
const sluchacze = new Set<() => void>();

function ustawPrzyklad(dane: PytaniaOdpowiedz): void {
  przyklad = dane;
  for (const s of sluchacze) s();
}

function subskrybuj(sluchacz: () => void): () => void {
  sluchacze.add(sluchacz);
  return () => sluchacze.delete(sluchacz);
}

czyscPrzyKoncuSesji(() => ustawPrzyklad(PRZYKLAD));

// Na koncie ekran pytań pyta po zapisie kosztu serwer (`stan/przebieg-pytan.ts`). Na danych przykładowych pytanie zamyka sam zapis.
kosztyZPytan.subskrybuj(() => {
  const k = kosztyZPytan.ostatni();
  if (k?.zapisany && k.firma === null) ustawPrzyklad(bezPytania(przyklad, k.pytanie));
});

export function usePytania(): Pytania {
  const konto = useKontoFirmy();
  const odczyt = useOdczyt<PytaniaOdpowiedz>(SCIEZKA_PYTAN);
  const zPrzykladu = useSyncExternalStore(subskrybuj, () => przyklad);

  if (!konto || !odczyt) {
    return {
      stan: 'gotowe',
      dane: zPrzykladu,
      odswiez: async () => undefined,
      firma: null,
      zapytaj: async () => ({ ok: true, status: 200, dane: { zapisana: true, juzBylo: false } }),
      usun: (id) => ustawPrzyklad(bezPytania(przyklad, id)),
      odNowa: () => undefined,
    };
  }
  return {
    ...odczyt,
    ...listaFirmy(konto.konto?.konto.id, konto.firma?.id),
    firma: konto.firma?.id ?? null,
    zapytaj: konto.zapytaj,
  };
}
