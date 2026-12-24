import Link from 'next/link';

import { PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel } from '@/lib/i18n/plural';

/** „z października 2026”, „ze stycznia 2026”. Dopełniacz nazwy miesiąca `Intl` daje tylko w dacie z dniem. */
function zMiesiaca(dzien: string): string {
  const czesci = new Intl.DateTimeFormat('pl-PL', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
    .formatToParts(new Date(dzien));
  const nazwa = czesci.find((c) => c.type === 'month')?.value;
  const rok = czesci.find((c) => c.type === 'year')?.value;
  return `${dzien.slice(5, 7) === '01' ? 'ze' : 'z'} ${nazwa} ${rok}`;
}

/**
 * Pytania sprzed wybranego miesiąca: sama liczba i link do najstarszego z tych miesięcy.
 * Podsumowanie i lista pracy ich nie liczą. Baza daje miesiąc (`RRRR-MM-01`) każdej firmie z takim pytaniem (00254).
 */
export function DzisStarszePytania({ wiersze }: { wiersze: readonly BiuroStanMiesiacaRow[] }) {
  const firmy = wiersze.filter((w) => w.starsze_pytania > 0);
  const [najstarszy] = firmy.flatMap((w) => w.najstarszy_miesiac_pytan ?? []).sort();
  if (najstarszy === undefined) return null;

  const pytania = firmy.reduce((suma, w) => suma + w.starsze_pytania, 0);
  // Po „u” jest dopełniacz: „u 1 klienta”, „u 2 klientów”, „u 5 klientów”.
  const uKlientow = `u ${countLabel(firmy.length, ['klienta', 'klientów', 'klientów'])}`;
  return (
    <Link
      href={`/biuro?${PARAMETR_MIESIACA}=${najstarszy.slice(0, 7)}`}
      prefetch={false}
      className="text-muted-foreground hover:text-foreground w-fit py-1 text-sm underline underline-offset-4"
    >
      Starsze miesiące: {countLabel(pytania, ['pytanie', 'pytania', 'pytań'])} {uKlientow},{' '}
      {pytania > 1 ? 'najstarsze ' : ''}
      {zMiesiaca(najstarszy)}
    </Link>
  );
}
