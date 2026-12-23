'use client';

import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';

import { oznaczDokumentyAction } from './oznacz-dokumenty';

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
  const tekst = komplet ? 'Cofnij komplet' : 'Dokumenty kompletne';

  const zapisz = async () => {
    setPending(true);
    onStart();
    try {
      const wynik = await oznaczDokumentyAction({ tenantId, miesiac, komplet: !komplet });
      if (wynik.success) {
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
      onClick={(e) => {
        // Drugie kliknięcie dwukliku trafiłoby już w „Cofnij komplet”.
        if (e.detail < 2) void zapisz();
      }}
    >
      {pending ? 'Zapisuję…' : tekst}
    </Button>
  );
}
