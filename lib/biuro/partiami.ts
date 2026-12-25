/** Tyle firm czytamy naraz: jedna firma to kilkadziesiąt zapytań do bazy. */
const NARAZ = 5;

/** Wyniki w kolejności listy. Błąd jednej pracy odrzuca całość, więc praca sama zamienia go na wynik. */
export async function partiami<T, W>(lista: readonly T[], praca: (element: T) => Promise<W>): Promise<W[]> {
  const wyniki: W[] = [];
  for (let i = 0; i < lista.length; i += NARAZ) wyniki.push(...(await Promise.all(lista.slice(i, i + NARAZ).map(praca))));
  return wyniki;
}
