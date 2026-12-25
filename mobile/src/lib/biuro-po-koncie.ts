/** Co ekran konta mówi o biurze rachunkowym przed usunięciem konta (Z-047). Bez React Native, żeby miało test. */
import type { UsuniecieKontaOdpowiedz } from './api/kontrakt';

export type OBiurze = { rodzaj: 'nic' } | { rodzaj: 'nieudane'; zdanie: string } | { rodzaj: 'zdania'; zdania: string[] };

const NIEUDANE =
  'Nie udało się sprawdzić, czy usunięcie konta zmieni coś w Twoim biurze rachunkowym. Jeśli w nim pracujesz, sprawdź ponownie przed potwierdzeniem.';

/** `undefined`: serwer sprzed tego pola, więc też nie wiadomo. `blad`: zdanie po nieudanym ponowieniu. */
export function oBiurzePrzedUsunieciem(biura: UsuniecieKontaOdpowiedz['biura'] | undefined, blad?: string): OBiurze {
  if (!biura) return { rodzaj: 'nieudane', zdanie: blad ? `${NIEUDANE} ${blad}` : NIEUDANE };
  return biura.length === 0 ? { rodzaj: 'nic' } : { rodzaj: 'zdania', zdania: biura.map((b) => b.zdanie) };
}
