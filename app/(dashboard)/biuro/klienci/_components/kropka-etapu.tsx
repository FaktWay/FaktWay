import { RiCheckboxCircleFill, RiCircleLine } from '@remixicon/react';

import type { Etap, StanEtapu } from '@/lib/biuro/stan-miesiaca';
import { cn } from '@/lib/utils';

/** Kolejność etapów na tablicy. */
export const ETAPY: readonly { etap: Etap; nazwa: string }[] = [
  { etap: 'dokumenty', nazwa: 'Dokumenty' },
  { etap: 'pytania', nazwa: 'Pytania' },
  { etap: 'przeglad', nazwa: 'Przegląd' },
  { etap: 'zatwierdzenie', nazwa: 'Zatwierdzenie' },
  { etap: 'kwoty', nazwa: 'Kwoty' },
];

const TEKST: Readonly<Record<StanEtapu, string>> = { zrobione: 'zrobione', otwarte: 'do zrobienia' };

/** Komórka etapu, którego firma nie ma (spółka: „Zatwierdzenie” i „Kwoty”). */
export function EtapNieDotyczy() {
  return <span className="text-muted-foreground">nie dotyczy</span>;
}

/** Stanu firmy jeszcze nie policzono albo nie udało się go sprawdzić. */
export function EtapNieznany() {
  return (
    <span className="text-muted-foreground">
      <span aria-hidden>…</span>
      <span className="sr-only">nie wiadomo</span>
    </span>
  );
}

/** Pełna z ptaszkiem albo pusta: stan widać po kształcie, a tekst czyta czytnik ekranu. */
export function KropkaEtapu({ etap, nazwa, stan, podpis = false }: {
  etap: Etap;
  nazwa: string;
  stan: StanEtapu;
  /** Karta nie ma nagłówków kolumn, więc pokazuje tekst. */
  podpis?: boolean;
}) {
  const Ikona = stan === 'zrobione' ? RiCheckboxCircleFill : RiCircleLine;
  return (
    <span data-etap={etap} className="inline-flex items-center gap-1.5">
      <Ikona aria-hidden className={cn('size-4 shrink-0', stan === 'otwarte' && 'text-muted-foreground')} />
      <span className={podpis ? undefined : 'sr-only'}>{`${nazwa}: ${TEKST[stan]}`}</span>
    </span>
  );
}
