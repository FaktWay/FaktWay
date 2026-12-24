import { RiBriefcase4Line } from '@remixicon/react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import type { WynikStanuMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';

import { PrzyciskPonow } from './dzis-odswiezanie';

const TYTUL_PUSTEJ = {
  bez_klientow: 'Biuro nie ma jeszcze klientów',
  bez_dostepu: 'Nie masz dostępu do żadnego klienta biura',
  nieznane: 'Nie widzisz żadnego klienta biura',
} as const;

const BLEDY: Readonly<Record<Extract<WynikStanuMiesiaca, { ok: false }>['powod'], string>> = {
  odczyt: 'Nie udało się wczytać klientów. Spróbuj ponownie za chwilę.',
  za_duzo_firm: 'Biuro ma więcej klientów, niż ten ekran umie pokazać. Napisz do nas przez Pomoc.',
};

interface BrakListyProps {
  wynik: WynikStanuMiesiaca;
  /** Klienci biura bez dostępu dla zalogowanego (00257); `null`, gdy nie wiadomo, ilu ich jest. */
  bezDostepu?: number | null;
}

/** Błąd odczytu i pusta lista to dwa różne komunikaty; z klientami nie rysuje nic. */
export function BrakListy({ wynik, bezDostepu = 0 }: BrakListyProps) {
  if (!wynik.ok) {
    return (
      <Alert>
        <AlertDescription className="flex flex-col gap-3">
          {BLEDY[wynik.powod]}
          {wynik.powod === 'odczyt' ? <PrzyciskPonow /> : null}
        </AlertDescription>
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
        <EmptyTitle>{TYTUL_PUSTEJ[bezDostepu === null ? 'nieznane' : bezDostepu > 0 ? 'bez_dostepu' : 'bez_klientow']}</EmptyTitle>
        <EmptyDescription>Firma pojawi się tutaj, gdy zostanie przypisana do biura i da Ci dostęp w FaktWay.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
