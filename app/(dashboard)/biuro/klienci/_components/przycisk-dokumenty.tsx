'use client';

import { useTransition } from 'react';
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
  const [pending, startTransition] = useTransition();
  const tekst = komplet ? 'Cofnij komplet' : 'Dokumenty kompletne';

  const zapisz = () => {
    startTransition(async () => {
      try {
        const wynik = await oznaczDokumentyAction({ tenantId, miesiac, komplet: !komplet });
        if (wynik.success) onZapisane(!komplet);
        else toast.error(wynik.error);
      } catch {
        // Akcja nie doszła do serwera albo odpowiedź nie wróciła.
        toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
      }
    });
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="[@media(pointer:coarse)]:h-11"
      disabled={pending}
      aria-label={`${tekst}: ${nazwa}`}
      onClick={zapisz}
    >
      {pending ? 'Zapisuję…' : tekst}
    </Button>
  );
}
