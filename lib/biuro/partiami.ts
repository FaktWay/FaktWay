/** Tyle firm czytamy naraz: jedna firma to kilkadziesiąt zapytań do bazy. */
const NARAZ = 5;

/**
 * Wyniki w kolejności listy. Błąd jednej pracy odrzuca całość, więc praca sama zamienia go na wynik.
 * `koniec` po każdej partii mówi, czy dalszych elementów już nie trzeba; wyników jest wtedy mniej niż elementów.
 */
export async function partiami<T, W>(lista: readonly T[], praca: (element: T) => Promise<W>, koniec?: (partia: readonly W[]) => boolean): Promise<W[]> {
  const wyniki: W[] = [];
  for (let i = 0; i < lista.length; i += NARAZ) {
    const partia = await Promise.all(lista.slice(i, i + NARAZ).map(praca));
    wyniki.push(...partia);
    if (koniec?.(partia)) break;
  }
  return wyniki;
}
