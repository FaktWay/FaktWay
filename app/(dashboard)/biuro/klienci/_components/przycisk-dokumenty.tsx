'use client';

import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';

import { oznaczDokumentyAction } from './oznacz-dokumenty';

export function PrzyciskDokumenty({ tenantId, nazwa, miesiac, komplet, onZapisane }: {
  tenantId: string;
  nazwa: string;
  miesiac: string;
  komplet: boolean;
  onZapisane: (komplet: boolean) => void;
}) {
  // Nie `useTransition`: trwająca akcja wstrzymałaby wtedy filtry i przejście do klienta.
  const [pending, setPending] = useState(false);
  const tekst = komplet ? 'Cofnij komplet' : 'Dokumenty kompletne';

  const zapisz = async () => {
    setPending(true);
    try {
      const wynik = await oznaczDokumentyAction({ tenantId, miesiac, komplet: !komplet });
      if (wynik.success) {
        onZapisane(!komplet);
        // Przy filtrze stanu wiersz może zaraz zniknąć z listy.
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
      className="[@media(pointer:coarse)]:h-11"
      disabled={pending}
      aria-label={`${tekst}: ${nazwa}`}
      onClick={() => void zapisz()}
    >
      {pending ? 'Zapisuję…' : tekst}
    </Button>
  );
}
