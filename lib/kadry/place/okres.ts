/** Okres rozliczeniowy RRRR-MM i jego dni graniczne (bez strefy czasowej: to napisy kalendarzowe, nie „dziś”). */
export function dzienOkresu(okres: string, numer: number): string {
  return [okres, String(numer).padStart(2, String(0))].join('-');
}

export function pierwszyDzienOkresu(okres: string): string {
  return dzienOkresu(okres, 1);
}

export function ostatniDzienOkresu(okres: string): string {
  const [rok, miesiac] = okres.split('-').map(Number);
  return dzienOkresu(okres, new Date(Date.UTC(rok, miesiac, 0)).getUTCDate());
}
