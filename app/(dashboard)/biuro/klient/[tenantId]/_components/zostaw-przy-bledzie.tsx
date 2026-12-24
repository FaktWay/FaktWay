'use client';

import { useState, type ReactNode } from 'react';

/** Nieudany odczyt przy odświeżeniu strony pokazuje błąd, ale nie zabiera formularza, w którym ktoś właśnie pisze. */
export function ZostawPrzyBledzie({ blad, children }: { blad: ReactNode; children: ReactNode }) {
  const [ostatnie, setOstatnie] = useState(children);
  if (!blad && ostatnie !== children) setOstatnie(children);
  return (
    <>
      {blad}
      {blad ? ostatnie : children}
    </>
  );
}
