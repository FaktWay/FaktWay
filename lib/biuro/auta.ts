/**
 * Nazwy aut klienta, które wpisuje biuro (Z-137): wspólne granice dla ekranu, akcji i pytania
 * „Do którego auta?”. Sprawdza je też baza (`biuro_zapisz_auta`, 00290); przy emoji i nietypowych odstępach ekran jest
 * od niej ostrzejszy, nigdy łagodniejszy. Bez importów z serwera.
 */

/** Z „Nie wiem, zapytaj biuro” daje najwyżej sześć odpowiedzi. */
export const MAX_AUT = 5;
export const MAX_ZNAKOW_AUTA = 60;
/** Przy jednym aucie odpowiedź jest znana, więc pytania nie ma. */
export const MIN_AUT_DO_PYTANIA = 2;

export type NazwyAut = { ok: true; auta: string[] } | { ok: false; error: string };

/** Pola z ekranu: puste się nie liczą, a wielkość liter i odstępy nie robią z jednego auta dwóch. */
export function nazwyAut(pola: readonly string[]): NazwyAut {
  const auta = pola.map((p) => p.replace(/\s+/g, ' ').trim()).filter((p) => p !== '');
  if (auta.length > MAX_AUT) return { ok: false, error: `Można wpisać najwyżej ${MAX_AUT} aut.` };
  const dluga = auta.find((a) => a.length > MAX_ZNAKOW_AUTA);
  if (dluga) return { ok: false, error: `Nazwa auta może mieć najwyżej ${MAX_ZNAKOW_AUTA} znaków, a „${dluga.slice(0, 20)}…” ma ${dluga.length}.` };
  const powtorzona = auta.find((a, i) => auta.findIndex((b) => b.toLowerCase() === a.toLowerCase()) !== i);
  if (powtorzona) return { ok: false, error: `Nazwa „${powtorzona}” jest wpisana dwa razy. Każde auto musi mieć inną.` };
  return { ok: true, auta };
}
