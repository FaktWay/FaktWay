import Link from 'next/link';

import { PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';
import { countLabel } from '@/lib/i18n/plural';

import type { FirmaZeStanem } from './dzis-podsumowanie';

/** „z października 2026”, „ze stycznia 2026”. Dopełniacz nazwy miesiąca `Intl` daje tylko w dacie z dniem. */
function zMiesiaca(dzien: string): string {
  const czesci = new Intl.DateTimeFormat('pl-PL', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
    .formatToParts(new Date(dzien));
  const nazwa = czesci.find((c) => c.type === 'month')?.value;
  const rok = czesci.find((c) => c.type === 'year')?.value;
  return `${dzien.slice(5, 7) === '01' ? 'ze' : 'z'} ${nazwa} ${rok}`;
}

/**
 * Sprawy sprzed wybranego miesiąca (Z-168, Z-174): sama liczba i link do najstarszego z tych miesięcy.
 * Podsumowanie i lista pracy ich nie liczą. Liczbę daje to samo miejsce co stan klienta (`stany-klientow.ts`).
 */
export function DzisStarszePytania({ firmy, filtry }: { firmy: readonly FirmaZeStanem[]; filtry: string }) {
  // Po „u” jest dopełniacz: „u 1 klienta”, „u 2 klientów”, „u 5 klientów”.
  const uKlientow = (ile: number) => `u ${countLabel(ile, ['klienta', 'klientów', 'klientów'])}`;
  const niepelne = firmy.filter(({ s }) => s.starsze.niepelne).length;
  const zeSprawami = firmy.map(({ s }) => s.starsze).filter((s) => s.najstarszyMiesiac !== null);
  const [najstarszy] = zeSprawami.flatMap((s) => s.najstarszyMiesiac ?? []).sort();
  if (najstarszy === undefined) {
    return niepelne > 0 ? <p className="text-muted-foreground py-1 text-sm">Nie udało się sprawdzić starszych miesięcy {uKlientow(niepelne)}.</p> : null;
  }

  const pytania = zeSprawami.reduce((suma, s) => suma + s.pytania, 0);
  const dlaBiura = zeSprawami.reduce((suma, s) => suma + s.doObejrzenia + s.doPonownego, 0);
  const ile = pytania + dlaBiura;
  // „Pytanie” tylko wtedy, gdy na każde klient może jeszcze odpowiedzieć.
  const [liczba, odNajstarszej] = dlaBiura > 0 ? [countLabel(ile, ['sprawa', 'sprawy', 'spraw']), 'najstarsza '] : [countLabel(ile, ['pytanie', 'pytania', 'pytań']), 'najstarsze '];
  return (
    <Link
      href={`/biuro?${PARAMETR_MIESIACA}=${najstarszy}${filtry}`}
      prefetch={false}
      className="text-muted-foreground hover:text-foreground w-fit py-1 text-sm underline underline-offset-4"
    >
      Starsze miesiące: {niepelne > 0 ? 'co najmniej ' : ''}
      {liczba} {uKlientow(zeSprawami.length)}, {ile > 1 ? odNajstarszej : ''}
      {zMiesiaca(`${najstarszy}-01`)}
    </Link>
  );
}
