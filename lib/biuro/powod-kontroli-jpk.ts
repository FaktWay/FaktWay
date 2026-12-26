/**
 * Kiedy zapisany wynik kontroli JPK_V7M jest sprawą dla biura (Z-167) i co o niej mówi. Funkcje czyste: czyta je stan
 * firmy na „Dziś” i „Klientach” (`stan-klienta.ts`) oraz lista kontrolna na stronie klienta.
 */

import type { BiuroKontrolaJpkRow, KontrolaJpkMiesiaca } from '@/lib/biuro/kontrola-jpk-zapis';
import type { DaneStanu } from '@/lib/biuro/miesiac-klienta-dane';
import { countLabel, plural } from '@/lib/i18n/plural';

/** „Do sprawdzenia” i informacje to nie błędy pliku. Różnica potwierdzona przez biuro ma w nowym zapisie jedno z nich. */
export const maBledy = (w: Pick<BiuroKontrolaJpkRow, 'bledow' | 'niezgodnych_kwot'>): boolean => w.bledow > 0 || w.niezgodnych_kwot > 0;

/** Dlaczego ten wynik może być nieaktualny; `null`: nic się nie zmieniło albo nie wiadomo (`doszlo: null`). */
export function prosbaOPlik(rodzaj: DaneStanu['rodzaj'], { wynik, doszlo }: KontrolaJpkMiesiaca): string | null {
  // Spółkę i działalność sprawdza inna reguła i inaczej liczy faktury miesiąca, więc `doszlo` też nic by nie znaczyło.
  if ((rodzaj === 'spolka') !== (wynik.tryb === 'ocena')) return 'Od tej kontroli zmienił się rodzaj klienta, wgraj plik jeszcze raz.';
  if (doszlo === null || doszlo === 0) return null;
  if (doszlo < 0) return 'Po kontroli zmieniła się lista faktur tego miesiąca, wgraj plik jeszcze raz.';
  return `Po kontroli ${plural(doszlo, ['doszła', 'doszły', 'doszło'])} ${countLabel(doszlo, ['faktura', 'faktury', 'faktur'])}, wgraj plik jeszcze raz.`;
}

/** Powód „Do decyzji” na listach firm. Składki od pliku JPK nie zależą, więc `przeszkody` i wysyłka kwot go nie czytają. */
export function powodKontroliJpk({ rodzaj, kontrolaJpk }: Pick<DaneStanu, 'rodzaj' | 'kontrolaJpk'>): string | null {
  const kontrola = kontrolaJpk.ok ? kontrolaJpk.dane : null;
  if (kontrola === null || !maBledy(kontrola.wynik)) return null;
  const { bledow, niezgodnych_kwot: kwot } = kontrola.wynik;
  const liczby = [...(bledow > 0 ? [`błędy: ${bledow}`] : []), ...(kwot > 0 ? [`niezgodne kwoty: ${kwot}`] : [])].join(', ');
  const prosba = prosbaOPlik(rodzaj, kontrola);
  return `Kontrola JPK_V7M: ${liczby}.${prosba === null ? '' : ` ${prosba}`}`;
}
