'use client';

import { useId, useOptimistic, useTransition } from 'react';
import { toast } from 'sonner';

import { oznaczSprzedazMajatkuAction } from '@/app/actions/ksiegowosc-ewidencja';
import { Switch } from '@/components/ui/switch';

const ETYKIETY = {
  sprzedaz: 'To sprzedaż rzeczy używanej w firmie, a nie towaru',
  koszt: 'To koszt niezamortyzowanej części sprzedanej rzeczy używanej w firmie',
} as const;
/** Połączenie zerwane po drodze: serwer mógł już zapisać, więc nie mówimy, że nic się nie zmieniło. */
const BEZ_ODPOWIEDZI = 'Nie wiemy, czy oznaczenie się zapisało. Odśwież stronę i sprawdź przełącznik.';

/**
 * Oznaczenie sprzedaży rzeczy używanej w firmie (Z-087) przy fakturze sprzedaży
 * i wpisie ręcznym: składka zdrowotna jej nie obejmuje. Przełącznik zmienia się
 * od razu, a odmowa serwera cofa go i pokazuje powód. `firma` to firma, dla
 * której serwer wyrenderował tę kartę.
 */
export function PrzelacznikSprzedazyMajatku({
  firma,
  zrodlo,
  dokument,
  oznaczona,
  rodzaj = 'sprzedaz',
  opis,
}: {
  firma: string;
  zrodlo: { faktura: string } | { wpis: string };
  /** Numer dokumentu: na liście wpisów jest wiele przełączników. */
  dokument: string;
  oznaczona: boolean;
  rodzaj?: keyof typeof ETYKIETY;
  opis?: string;
}) {
  const id = useId();
  // Po zapisie serwer odsyła stronę z nowym `oznaczona`; po odmowie wraca stara wartość.
  const [wlaczony, setWlaczony] = useOptimistic(oznaczona);
  const [pending, startTransition] = useTransition();

  const zmien = (nowy: boolean) =>
    startTransition(async () => {
      setWlaczony(nowy);
      const wynik = await oznaczSprzedazMajatkuAction({ firma, ...zrodlo, oznacz: nowy }).catch(() => ({ success: false as const, error: BEZ_ODPOWIEDZI }));
      if (!wynik.success) toast.error(wynik.error);
    });

  return (
    <div className="flex items-start gap-2 whitespace-normal">
      <Switch
        id={id}
        size="sm"
        className="mt-0.5"
        checked={wlaczony}
        disabled={pending}
        onCheckedChange={zmien}
        aria-label={`${ETYKIETY[rodzaj]}: ${dokument}`}
        aria-describedby={opis ? `${id}-opis` : undefined}
      />
      <div className="space-y-1">
        <label htmlFor={id} className="block text-xs">
          {ETYKIETY[rodzaj]}
        </label>
        {opis ? (
          <p id={`${id}-opis`} className="text-muted-foreground text-xs">
            {opis}
          </p>
        ) : null}
      </div>
    </div>
  );
}
