/**
 * Pytania od biura (Z-030): lista z `GET /biuro/pytania` (magazyn `stan/odczyt.tsx`, wspólny dla
 * Pulpitu i ekranu pytań) i odpowiedź przez `POST /biuro/pytania/{id}/odpowiedz`. Na danych
 * przykładowych lista i odpowiedzi żyją w pamięci.
 */
import { useSyncExternalStore } from 'react';

import { PYTANIA_PRZYKLADOWE } from '@/dane-przykladowe/pulpit';
import type { PytaniaOdpowiedz } from '@/lib/api/kontrakt-pytania';
import { bezPytania, SCIEZKA_PYTAN, type Wysylka } from '@/lib/pytania';
import { czyscPrzyKoncuSesji } from '@/stan/czyszczenie';
import { useKontoFirmy } from '@/stan/dane';
import { oznaczNieaktualne, useOdczyt, zmienOdczyt, type StanOdczytu } from '@/stan/odczyt';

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
  const uzytkownik = konto.konto?.konto.id;
  const firma = konto.firma?.id;
  return {
    ...odczyt,
    firma: konto.firma?.id ?? null,
    zapytaj: konto.zapytaj,
    // Firma z chwili dotknięcia: odpowiedź, która wróci po zmianie firmy, nie rusza listy nowej.
    usun: (id) => {
      if (uzytkownik && firma) zmienOdczyt<PytaniaOdpowiedz>(uzytkownik, firma, SCIEZKA_PYTAN, (d) => bezPytania(d, id));
    },
    odNowa: () => {
      if (uzytkownik && firma) oznaczNieaktualne(uzytkownik, firma, (sciezka) => sciezka === SCIEZKA_PYTAN);
    },
  };
}
