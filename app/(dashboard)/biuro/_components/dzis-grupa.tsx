'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';

/** Tyle firm grupa pokazuje od razu. */
const ILE_NA_START = 5;

/** Lista jednej grupy: pierwsze firmy i przycisk, który rozwija resztę w miejscu. */
export function DzisGrupa({ id, nazwa, pozycje }: { id: string; nazwa: string; pozycje: readonly ReactNode[] }) {
  const [rozwinieta, setRozwinieta] = useState(false);
  const lista = useRef<HTMLUListElement>(null);
  const przycisk = useRef<HTMLButtonElement>(null);
  /** Tylko kliknięcie rusza fokus i widok, nie odświeżenie danych. */
  const poKliknieciu = useRef(false);

  useEffect(() => {
    if (!poKliknieciu.current) return;
    poKliknieciu.current = false;
    // Przycisk stoi za listą: bez tego klawiatura i czytnik ominęłyby odsłonięte firmy.
    if (rozwinieta) lista.current?.children[ILE_NA_START]?.querySelector('a')?.focus({ preventScroll: true });
    else przycisk.current?.scrollIntoView?.({ block: 'nearest' });
  }, [rozwinieta]);

  return (
    <>
      <ul ref={lista} id={`dzis-lista-${id}`} aria-labelledby={`dzis-${id}`} className="bg-card divide-y border">
        {rozwinieta ? pozycje : pozycje.slice(0, ILE_NA_START)}
      </ul>
      {pozycje.length > ILE_NA_START ? (
        <Button
          ref={przycisk}
          type="button"
          variant="outline"
          size="sm"
          className="w-fit max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]"
          aria-expanded={rozwinieta}
          aria-controls={`dzis-lista-${id}`}
          onClick={() => {
            poKliknieciu.current = true;
            setRozwinieta(!rozwinieta);
          }}
        >
          {rozwinieta ? 'Pokaż mniej' : `Pokaż wszystkie (${pozycje.length})`}
          <span className="sr-only">: {nazwa}</span>
        </Button>
      ) : null}
    </>
  );
}
