/**
 * Pierwszy błąd formularza faktury (Z-063, usterki AN9 i U2): po odmowie
 * zapisu ekran sam go pokazuje. Bez React Native: czyta to test strony
 * (`tests/unit/mobile-pierwszy-blad.test.ts`), który pilnuje też, żeby
 * kolejność zgadzała się z miejscami (`MiejsceBledu`) w `faktury/nowa/[rodzaj].tsx`.
 */
import type { PoleBleduRodzaju } from './rodzaje';
import type { PoleBledu } from './wystawienie';

/** Pola z błędem od góry ekranu do dołu. Rodzaj faktury pokazuje tylko część z nich, ale zawsze w tej kolejności. */
export const KOLEJNOSC_POL = [
  'zrodlo',
  'nip',
  'nazwa',
  'adres',
  'zaliczka',
  'zaliczki',
  'zmiana',
  'pozycje',
  'numer',
  'termin',
  'przyczyna',
  'rachunek',
] as const satisfies readonly Exclude<PoleBledu | PoleBleduRodzaju, 'ogolny'>[];

export type PoleNaEkranie = (typeof KOLEJNOSC_POL)[number];

/** Błędy formularza: przy polach i `serwer` (odmowa bez pola, stoi tylko na liście błędów na końcu ekranu). */
export type BledyFormularza = Partial<Record<PoleNaEkranie | 'serwer', string>>;

/** Miejsce, do którego przewija się ekran. */
export type MiejsceNaEkranie = PoleNaEkranie | 'lista';

/**
 * Pole z błędem stojące najwyżej; bez błędu przy polu lista błędów. `naEkranie` pomija pola, których
 * ten rodzaj faktury nie pokazuje (np. nabywca w korekcie): ich zdania są tylko na liście.
 */
export function pierwszyBlad(bledy: BledyFormularza, naEkranie: (pole: PoleNaEkranie) => boolean = () => true): MiejsceNaEkranie {
  return KOLEJNOSC_POL.find((pole) => bledy[pole] && naEkranie(pole)) ?? 'lista';
}

/**
 * Indeks pozycji z pola odmowy serwera (`lines.2.name`, `linesAfter.0.unit`);
 * `null`, gdy serwer nie wskazał pozycji, formularz takiej nie ma albo chodzi
 * o stan sprzed korekty (`linesBefore`): jego pozycji się nie zmienia, a numery mogą się rozjechać.
 */
export function pozycjaZPolaSerwera(pole: string | undefined, ilePozycji: number): number | null {
  const numer = /^lines(?:After)?\.(\d+)(?:\.|$)/.exec(pole ?? '')?.[1];
  return numer !== undefined && Number(numer) < ilePozycji ? Number(numer) : null;
}
