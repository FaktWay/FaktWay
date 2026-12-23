'use client';

import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';

import { oznaczDokumentyAction } from './oznacz-dokumenty';

/** Tyle ms po zapisie kliknięcie to jeszcze druga połowa dwukliku, a trafiłoby już w „Cofnij komplet”. */
const PO_ZAPISIE = 600;

export function PrzyciskDokumenty({ tenantId, nazwa, miesiac, komplet, onStart, onZapisane }: {
  tenantId: string;
  nazwa: string;
  miesiac: string;
  komplet: boolean;
  /** Przed wysłaniem: nowe dane z serwera potrafią przyjść przed odpowiedzią akcji. */
  onStart: () => void;
  onZapisane: (komplet: boolean) => void;
}) {
  // Nie `useTransition`: trwająca akcja wstrzymałaby wtedy filtry i przejście do klienta.
  const [pending, setPending] = useState(false);
  const zapisanoO = useRef<number | null>(null);
  const tekst = komplet ? 'Cofnij komplet' : 'Dokumenty kompletne';

  const zapisz = async () => {
    if (zapisanoO.current !== null && Math.abs(Date.now() - zapisanoO.current) < PO_ZAPISIE) return;
    setPending(true);
    onStart();
    try {
      const wynik = await oznaczDokumentyAction({ tenantId, miesiac, komplet: !komplet });
      if (wynik.success) {
        zapisanoO.current = Date.now();
        onZapisane(!komplet);
        toast.success(komplet ? `Cofnięto komplet dokumentów: ${nazwa}` : `Dokumenty kompletne: ${nazwa}`);
      } else toast.error(wynik.error);
    } catch {
      // Akcja nie doszła do serwera albo odpowiedź nie wróciła.
      toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      setPending(false);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]"
      disabled={pending}
      aria-label={`${tekst}: ${nazwa}`}
      onClick={() => void zapisz()}
    >
      {pending ? 'Zapisuję…' : tekst}
    </Button>
  );
}
