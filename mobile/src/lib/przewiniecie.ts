/** Wymiary listy w chwili przewijania, w punktach. */
type Lista = {
  /** Odległość celu od początku treści. */
  y: number;
  /** Ile góry listy zasłania pasek nawigacji (iOS); na Androidzie lista zaczyna się pod paskiem, więc 0. */
  zasloniete: number;
  wysokoscOkna: number;
  wysokoscTresci: number;
  /** Klawiatura, która zasłania dół listy, ale jej nie zmniejsza (iOS); inaczej 0. */
  klawiatura: number;
  /** Odstęp między paskiem a celem. */
  margines: number;
};

/**
 * Przesunięcie, przy którym cel stoi tuż pod paskiem nawigacji, w granicach
 * listy: od początku (na iOS ujemny o wysokość paska) do końca treści.
 */
export function miejscePrzewiniecia({ y, zasloniete, wysokoscOkna, wysokoscTresci, klawiatura, margines }: Lista): number {
  const poczatek = zasloniete === 0 ? 0 : -zasloniete;
  const koniec = Math.max(poczatek, wysokoscTresci + klawiatura - wysokoscOkna);
  return Math.min(koniec, Math.max(poczatek, y - zasloniete - margines));
}
