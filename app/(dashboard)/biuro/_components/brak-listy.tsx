import { RiBriefcase4Line } from '@remixicon/react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import type { WynikStanuMiesiaca } from '@/lib/biuro/stan-miesiaca';

const BLEDY: Readonly<Record<Extract<WynikStanuMiesiaca, { ok: false }>['powod'], string>> = {
  odczyt: 'Nie udało się wczytać klientów. Odśwież stronę za chwilę.',
  za_duzo_firm: 'Biuro ma więcej klientów, niż ten ekran umie pokazać. Napisz do nas przez Pomoc.',
};

/** Błąd odczytu i pusta lista to dwa różne komunikaty; z klientami nie rysuje nic. */
export function BrakListy({ wynik }: { wynik: WynikStanuMiesiaca }) {
  if (!wynik.ok) {
    return (
      <Alert>
        <AlertDescription>{BLEDY[wynik.powod]}</AlertDescription>
      </Alert>
    );
  }
  if (wynik.wiersze.length > 0) return null;
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <RiBriefcase4Line aria-hidden />
        </EmptyMedia>
        <EmptyTitle>Biuro nie ma jeszcze klientów</EmptyTitle>
        <EmptyDescription>Firma pojawi się tutaj, gdy zostanie przypisana do biura i da Ci dostęp w FaktWay.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
