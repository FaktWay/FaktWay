import { Progress } from '@/components/ui/progress';

export interface Slupek {
  nazwa: string;
  /** Wartość słowami, np. „11 klientów”: to ona jest treścią, słupek tylko ją rysuje. */
  opis: string;
  wartosc: number;
  /** Długość pełnego słupka. */
  pelny: number;
}

/**
 * Słupki poziome jako lista. Nazwa i wartość każdego słupka stoją w tekście, więc
 * czytnik ekranu dostaje to samo co oko, a sam słupek jest dla niego ukryty.
 */
export function WykresSlupkowy({ tytulId, slupki }: { tytulId: string; slupki: readonly Slupek[] }) {
  return (
    <ul data-wykres aria-labelledby={tytulId} className="flex flex-col gap-3">
      {slupki.map(({ nazwa, opis, wartosc, pelny }) => (
        <li key={nazwa} className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
            <span>{nazwa}</span>
            <span className="text-muted-foreground tabular-nums">{opis}</span>
          </div>
          <Progress aria-hidden data-slupek value={wartosc} max={pelny} className="[&_[data-slot=progress-track]]:h-2" />
        </li>
      ))}
    </ul>
  );
}
