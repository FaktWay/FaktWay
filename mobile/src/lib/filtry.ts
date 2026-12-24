/**
 * Włączone filtry listy (Z-062): liczba przy ikonie filtra w pasku i napis dla
 * czytnika ekranu. Bez React Native (czyta to `tests/unit/mobile-filtry.test.ts`).
 */
import { odmiana } from './wiecej';

export type FiltryListy = {
  ile: number;
  /** Treść znacznika przy ikonie filtra; `null`, gdy żaden filtr nie jest włączony. */
  znacznik: string | null;
  /** Nazwa menu dla VoiceOver i TalkBack, ta sama liczba co na znaczniku (na Androidzie expo-router dokleja jeszcze treść znacznika). */
  napis: string;
};

/** Dla każdego filtra z menu: czy zawęża listę (ma inną wartość niż „Wszystkie”). */
export function filtryListy(wlaczone: boolean[]): FiltryListy {
  const ile = wlaczone.filter(Boolean).length;
  if (ile === 0) return { ile, znacznik: null, napis: 'Filtry' };
  return { ile, znacznik: String(ile), napis: `Filtry, ${odmiana(ile, ['włączony', 'włączone', 'włączonych'])}` };
}

/**
 * Czy system narysuje znacznik przy ikonie w pasku. iPhone dopiero od iOS 26
 * (`RNSBarButtonItem` w react-native-screens pomija go na starszych bez
 * ostrzeżenia); tam liczbę pokazuje zdanie nad listą (`komponenty/nota-filtrow`).
 */
export function znacznikWPasku(platforma: string, wersja: string | number): boolean {
  return platforma !== 'ios' || parseInt(String(wersja), 10) >= 26;
}
