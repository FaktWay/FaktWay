import type { PozycjaSkladki } from '@/lib/biuro/kwoty-miesiaca';
import type { BiuroKwotaRow, PoprzedniaZaplataRow, WyslanaKwota } from '@/lib/biuro/kwoty-zapis';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';

import { dzienSlownie } from './dzien-slownie';

/**
 * Co klient ma u siebie (Z-126): ostatnia wysłana wersja kwot i zapłata, którą oznacza
 * tylko on. `dzis` to dzień w Polsce (RRRR-MM-DD): w dniu terminu termin jeszcze nie minął.
 */

/** Nikt spoza biura nie ma dostępu do firmy (Z-145). To samo zdanie w oknie „Wyślij klientom” i na stronie klienta. */
export const BEZ_KONTA = 'Po stronie klienta nikt nie ma jeszcze konta w FaktWay. Kwoty zobaczy, gdy je założy.';

/** Zdanie przy jednej składce na stronie klienta. `teraz`: kwota, która idzie dziś do zatwierdzenia. */
export function zdanieOKwocieKlienta(k: BiuroKwotaRow | undefined, teraz: PozycjaSkladki, biuroId: string, dzis: string): string {
  if (!k?.wyslano_o) return 'Klient nie ma jeszcze tej kwoty.';
  const ktora = teraz.stan === 'brak' ? 'kwota' : teraz.kwotaGr === k.kwota_gr ? 'ta sama kwota' : 'inna kwota';
  const termin = teraz.stan === 'kwota' && teraz.termin === k.termin ? '' : `, termin ${formatIsoDatePl(k.termin)}`;
  // Puste `biuro_id` to biuro, którego już nie ma (00245).
  const przez = k.biuro_id === biuroId ? '' : ' przez poprzednie biuro';
  return `U klienta jest ${ktora}: ${formatPlnPlain(k.kwota_gr / 100)}${termin}, wysłana ${dzienSlownie(k.wyslano_o)}${przez}, ${zaplata(k, dzis)}.`;
}

/** Zapłata sprzed poprawki (Z-144). Różnicy nie liczymy, tak jak w aplikacji: o dopłacie albo zwrocie mówi biuro. */
export const zdanieOWczesniejszejZaplacie = (z: PoprzedniaZaplataRow | undefined): string | null =>
  z ? `Wcześniej klient zapłacił ${formatPlnPlain(z.kwota_gr / 100)}, zapłata oznaczona ${dzienSlownie(z.zaplacono_o)}.` : null;

function zaplata({ kwota_gr, zaplacono_o, termin }: BiuroKwotaRow, dzis: string): string {
  if (kwota_gr === 0) return 'nic do zapłaty';
  if (zaplacono_o !== null) return `zapłata oznaczona ${dzienSlownie(zaplacono_o)}`;
  // Nie „jeszcze nie oznaczył”: klient mógł oznaczyć zapłatę i to cofnąć.
  return `bez oznaczonej zapłaty${poTerminie(termin, dzis)}`;
}

const poTerminie = (termin: string, dzis: string) => (dzis > termin ? `, termin minął ${formatIsoDatePl(termin)}` : '');

/** Zdanie o całym miesiącu na tablicy klientów. `czekaNowsza`: biuro zatwierdziło już inne kwoty i jeszcze ich nie wysłało. */
export function zdanieOKwotachKlienta(kwoty: readonly WyslanaKwota[], czekaNowsza: boolean, dzis: string): string | null {
  const wyslano = kwoty[0]?.wyslano_o;
  if (!wyslano) return null;
  // Składki 0 zł klient nie płaci, więc sama nie robi z miesiąca „zapłacone częściowo”.
  const doZaplaty = kwoty.filter((k) => k.kwota_gr > 0);
  const [bez] = doZaplaty.filter((k) => k.zaplacono_o === null).sort((a, b) => a.termin.localeCompare(b.termin));
  const stan =
    doZaplaty.length === 0 ? 'nic do zapłaty'
    : !bez ? 'zapłacone'
    : `${doZaplaty.some((k) => k.zaplacono_o !== null) ? 'zapłacone częściowo' : 'bez oznaczonej zapłaty'}${poTerminie(bez.termin, dzis)}`;
  return `${czekaNowsza ? 'Klient ma poprzednie kwoty, wysłane' : 'Kwoty wysłane'} ${dzienSlownie(wyslano)}, ${stan}.`;
}
