'use client';

import { useEffect, useTransition } from 'react';
import { useRouter } from 'next/navigation';

import { Button } from '@/components/ui/button';

/** Powrót do karty przeglądarki czyta dane od nowa, bez przeładowania strony. */
export function OdswiezPoPowrocie() {
  const router = useRouter();
  useEffect(() => {
    const poZmianie = () => {
      // Bez sieci nieudane odświeżenie zamieniłoby ekran na stronę błędu przeglądarki.
      if (document.visibilityState === 'visible' && navigator.onLine) router.refresh();
    };
    document.addEventListener('visibilitychange', poZmianie);
    return () => document.removeEventListener('visibilitychange', poZmianie);
  }, [router]);
  return null;
}

/** Ponowienie odczytu po błędzie. */
export function PrzyciskPonow() {
  const router = useRouter();
  const [trwa, start] = useTransition();
  return (
    <Button type="button" variant="outline" size="sm" className="w-fit" disabled={trwa} onClick={() => start(() => router.refresh())}>
      Spróbuj ponownie
    </Button>
  );
}
