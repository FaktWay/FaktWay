/**
 * Biuro, które prowadzi firmę (Z-047): `GET /biuro` z magazynu odczytów i logo z `GET /biuro/logo`.
 * Co z tego widać, ustala `lib/znak-biura.ts`. Na danych przykładowych i bez biura `znak` to `null`.
 */
import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';

import type { BiuroOdpowiedz } from '@/lib/api/kontrakt-biuro';
import type { Obraz } from '@/lib/api/rdzen';
import { kluczLogo, pobierzLogo, SCIEZKA_BIURA, SCIEZKA_LOGO, subskrybujLoga, wpisLogo, znakBiura, type Znak } from '@/lib/znak-biura';
import { useKontoFirmy } from '@/stan/dane';
import { useOdczyt, type StanOdczytu } from '@/stan/odczyt';

export function useBiuro(): { znak: Znak | null; odczyt: StanOdczytu<BiuroOdpowiedz> | null; odswiez: () => Promise<void> } {
  const k = useKontoFirmy();
  const odczyt = useOdczyt<BiuroOdpowiedz>(SCIEZKA_BIURA);
  const konto = k?.konto?.konto.id;
  const firma = k?.firma?.id;
  const biuro = odczyt?.dane?.biuro;
  const klucz = konto && firma && biuro?.logo ? kluczLogo(konto, firma, biuro.logo) : undefined;
  const wpis = useSyncExternalStore(subskrybujLoga, () => wpisLogo(klucz));

  const pobierz = async (): Promise<void> => {
    if (k && klucz) await pobierzLogo(klucz, () => k.zapytaj<Obraz>(SCIEZKA_LOGO, { firmaEkranu: firma, obraz: true }));
  };
  const pobierzTeraz = useEffectEvent(pobierz);
  useEffect(() => {
    if (klucz) void pobierzTeraz();
  }, [klucz]);

  return {
    znak: znakBiura(biuro, klucz, wpis),
    odczyt,
    odswiez: async () => {
      await odczyt?.odswiez();
      // Tylko po awarii obrazka; pobrany zostaje, a nowe logo pobierze efekt wyżej.
      await pobierz();
    },
  };
}
