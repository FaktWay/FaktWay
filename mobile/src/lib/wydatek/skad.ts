/**
 * Skąd otwarto formularz kosztu i arkusz „Dodaj wydatek” (Z-153): z listy wydatków albo z pytania biura.
 * Te same ekrany leżą w dwóch stosach, w Kosztach i pod pytaniami na Pulpicie, więc „Wstecz”, anulowanie i zapis cofają tam,
 * skąd klient przyszedł, a zakładka Koszty zostaje ze swoją listą. Bez React Native: czyta to `tests/unit/mobile-koszt-z-pytania.test.ts`.
 */
import { czyscPrzyKoncuSesji } from '../../stan/czyszczenie';

export type Skad = { ekran: 'wydatki' } | { ekran: 'pytania'; pytanie: string };

/** Miejsce powrotu z parametrów trasy: `pytanie` niosą tylko ekrany otwarte z pytania. */
export function skadOtwarto({ pytanie }: { pytanie?: string }): Skad {
  return pytanie ? { ekran: 'pytania', pytanie } : { ekran: 'wydatki' };
}

/** Formularz kosztu; `zdjecie`: podgląd zdjęcia, z którego odczytano dane. */
export function trasaKosztu(skad: Skad, id: string, zdjecie?: string) {
  const params = { id, ...(zdjecie ? { zdjecie } : {}) };
  return skad.ekran === 'pytania'
    ? { pathname: '/pytania/koszt/[id]' as const, params: { ...params, pytanie: skad.pytanie } }
    : { pathname: '/koszty/[id]' as const, params };
}

/** Arkusz „Dodaj wydatek”: zdjęcie, odczyt, potem formularz z tym samym miejscem powrotu. */
export function trasaZdjecia(skad: Skad) {
  return skad.ekran === 'pytania' ? { pathname: '/pytania/zdjecie' as const, params: { pytanie: skad.pytanie } } : { pathname: '/koszty/dodaj' as const, params: {} };
}

export const napisPowrotu = (skad: Skad): string => (skad.ekran === 'pytania' ? 'Wróć do pytań' : 'Wróć do wydatków');

/**
 * Koszt dodany albo zapisany z pytania; `firma: null` na danych przykładowych. `zapisany: false`: zdjęcie jest odczytane i serwer
 * mógł już zamknąć pytanie o dokument, ale klient nie zatwierdził jeszcze formularza.
 */
export type KosztZPytania = { pytanie: string; firma: string | null; zapisany: boolean };

let ostatni: KosztZPytania | null = null;
const sluchacze = new Set<() => void>();

function ustaw(k: KosztZPytania | null): void {
  ostatni = k;
  for (const s of sluchacze) s();
}

czyscPrzyKoncuSesji(() => ustaw(null));

/**
 * Zapis mówi o sobie ekranowi pytań, który leży pod formularzem. Zgłoszenie idzie w chwili zapisu, a nie przy
 * powrocie, bo klient może po nim zostać na formularzu i wyjść dopiero przez „Wstecz”.
 */
export const kosztyZPytan = {
  zglos(skad: Skad, firma: string | null, zapisany = true): void {
    // Zawsze nowy obiekt: drugi zapis do tego samego pytania też jest zgłoszeniem.
    if (skad.ekran === 'pytania') ustaw({ pytanie: skad.pytanie, firma, zapisany });
  },
  ostatni: (): KosztZPytania | null => ostatni,
  subskrybuj(sluchacz: () => void): () => void {
    sluchacze.add(sluchacz);
    return () => sluchacze.delete(sluchacz);
  },
};
