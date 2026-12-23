import type { ReactNode } from 'react';

import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { biezacyMiesiac } from '@/lib/biuro/stan-miesiaca';

import { PasekBiura } from './_components/pasek-biura';

/** Ramka panelu biura (Z-019): dostęp, zakładki i wybór miesiąca. */
export default async function BiuroLayout({ children }: { children: ReactNode }) {
  await wymagajDostepuDoBiura();
  const teraz = new Date();

  return (
    <div className="flex flex-col gap-6">
      <PasekBiura biezacy={biezacyMiesiac(teraz)} teraz={teraz.toISOString()} />
      {children}
    </div>
  );
}
