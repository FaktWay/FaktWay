/**
 * Netto, VAT i brutto zapisanego kosztu muszą się zgadzać (Z-179). Te same funkcje woła formularz i serwer (`reviewExpense`),
 * więc odmowa brzmi tak samo na stronie i w telefonie. Moduł bez zależności serwerowych.
 */
import { toGrosze } from '@/lib/xml/invoice-calculator';

export interface KwotyKosztu {
  net: number;
  vat: number;
  gross: number;
}

/** Tyle groszy różnicy bywa na poprawnym dokumencie z zaokrągleń. Ta sama granica co przy odczycie zdjęcia (`ARITHMETIC_TOLERANCE`, `lib/flo/functions/expense-review.ts`). */
export const ROZNICA_Z_ZAOKRAGLEN_GR = 2;

export const ZDANIE_SUMY = 'Netto i VAT muszą dawać kwotę brutto.';
export const ZDANIE_BEZ_PODZIALU = `${ZDANIE_SUMY} Gdy na dokumencie jest tylko kwota brutto, wpisz ją całą w netto, a w VAT zostaw 0,00 zł.`;

/** W groszach, każda kwota zaokrąglona osobno, tak jak zapisze je baza (`numeric(15,2)`). */
const roznica = ({ net, vat, gross }: KwotyKosztu) => toGrosze(gross) - toGrosze(net) - toGrosze(vat);
/** `NaN` nie jest zgodny. */
const zgodne = (kwoty: KwotyKosztu) => Math.abs(roznica(kwoty)) <= ROZNICA_Z_ZAOKRAGLEN_GR;
const bezPodzialu = ({ net, vat }: KwotyKosztu) => toGrosze(net) === 0 && toGrosze(vat) === 0;

/**
 * Dlaczego kwot nie da się zapisać albo `null`. Zapis, który kwot nie zmienia (np. sama kategoria), przechodzi zawsze,
 * także przy dokumencie z samym brutto i przy starym koszcie z niezgodnymi kwotami.
 */
export function bladSumyKwot(zapisane: KwotyKosztu, nowe: KwotyKosztu): string | null {
  const bezZmian = (['net', 'vat', 'gross'] as const).every((k) => Object.is(zapisane[k], nowe[k]) || toGrosze(zapisane[k]) === toGrosze(nowe[k]));
  if (bezZmian || zgodne(nowe)) return null;
  return bezPodzialu(zapisane) || bezPodzialu(nowe) ? ZDANIE_BEZ_PODZIALU : ZDANIE_SUMY;
}

/**
 * Brutto po poprawce netto albo VAT, razem z groszami różnicy z dokumentu. `null`: brutto zostaje, bo kwoty nie zgadzały się
 * już przed poprawką (brutto bywa wtedy dobre, a zła jest jedna z dwóch pozostałych) albo któregoś pola jeszcze nie wpisano.
 */
export function bruttoPoPoprawce(zapisane: KwotyKosztu, netto: number, vat: number): number | null {
  if (!Number.isFinite(netto) || !Number.isFinite(vat) || !zgodne(zapisane)) return null;
  return (toGrosze(netto) + toGrosze(vat) + roznica(zapisane)) / 100;
}
