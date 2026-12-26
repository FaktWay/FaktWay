import type { ReactNode } from 'react';

import { biuroDemo, wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { biezacyMiesiac } from '@/lib/biuro/stan-miesiaca';

import { PasekBiura } from './_components/pasek-biura';

/**
 * Ramka panelu biura (Z-019): dostęp, zakładki i wybór miesiąca. Odstęp na dole
 * jest na dymek pomocy, który na szerokim ekranie zasłaniał przycisk w ostatnim wierszu.
 * `relative`: ukryte podpisy dla czytnika (`sr-only`) liczą pozycję od tej ramki. Bez tego liczyły ją od `<main>`,
 * który miał przez to nadmiar i przewijał się razem ze stopką, a pod nią zostawało puste miejsce (Z-169).
 */
export default async function BiuroLayout({ children }: { children: ReactNode }) {
  await wymagajDostepuDoBiura();
  const teraz = new Date();

  return (
    <div className="relative flex flex-col gap-6 lg:pb-16">
      <PasekBiura biezacy={biezacyMiesiac(teraz)} teraz={teraz.toISOString()} daneDemo={(await biuroDemo()) !== null} />
      {children}
    </div>
  );
}
