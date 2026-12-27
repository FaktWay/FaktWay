'use client';

import type { ReactNode } from 'react';

import { Checkbox } from '@/components/ui/checkbox';
import { countLabel } from '@/lib/i18n/plural';

const KLIENTOW = ['klienta', 'klientów', 'klientów'] as const;

/** Zaznaczanie na liście klientów (Z-180): wszyscy widoczni naraz i czynności dla zaznaczonych (`children`). */
export function PasekZaznaczonych({ widoczni, zaznaczeni, ukryci, wstrzymane, onWszyscy, children }: {
  /** Ilu klientów jest teraz na liście i ilu z nich jest zaznaczonych. */
  widoczni: number;
  zaznaczeni: number;
  /** Zaznaczeni, których chowają filtry. Czynności obejmują też ich. */
  ukryci: number;
  /** Stany się jeszcze liczą, więc filtr stanu pokazuje więcej klientów, niż do niego pasuje. */
  wstrzymane: boolean;
  onWszyscy: (zaznacz: boolean) => void;
  children: ReactNode;
}) {
  const razem = zaznaczeni + ukryci;
  return (
    <div role="group" aria-label="Zaznaczeni klienci" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <label className="flex items-center gap-2 max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]">
        <Checkbox
          checked={widoczni > 0 && zaznaczeni === widoczni}
          indeterminate={zaznaczeni > 0 && zaznaczeni < widoczni}
          disabled={widoczni === 0 || wstrzymane}
          onCheckedChange={(v) => onWszyscy(v)}
        />
        Zaznacz wszystkich widocznych
      </label>
      {razem > 0 ? (
        <p>
          Zaznaczono {countLabel(razem, KLIENTOW)}
          {ukryci > 0 ? `, w tym ${ukryci} poza filtrami` : ''}
        </p>
      ) : null}
      {children}
    </div>
  );
}
