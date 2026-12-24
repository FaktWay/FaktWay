import type * as Parametry from '@/lib/ksiegowosc/parametry';

/**
 * Prawdziwe `brakujace()` na parametrach, w których żadna sekcja nie ma podpisu księgowej.
 * Testy stanu „bez podpisu” nie zależą dzięki temu od podpisów w `lib/ksiegowosc/parametry`.
 */
export function brakujaceBezPodpisu(prawdziwe: typeof Parametry, ...[rok, sekcje]: Parameters<typeof Parametry.brakujace>): Parametry.Brak[] {
  const lata = prawdziwe.PARAMETRY as Record<number, Parametry.ParametryRoku>;
  const zPliku = lata[rok];
  if (!zPliku) return prawdziwe.brakujace(rok, sekcje);
  const kopia = structuredClone(zPliku);
  for (const sekcja of prawdziwe.SEKCJE) kopia[sekcja].sprawdzila = null;
  lata[rok] = kopia;
  try {
    return prawdziwe.brakujace(rok, sekcje);
  } finally {
    lata[rok] = zPliku;
  }
}
