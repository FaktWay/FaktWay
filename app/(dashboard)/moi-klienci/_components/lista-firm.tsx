'use client';

import { useRef, useState, type ReactNode } from 'react';
import { RiSearchLine } from '@remixicon/react';

import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { szukajFirm, type FirmaDoSzukania } from '@/lib/dashboard/szukaj-firm';

export interface PozycjaListy extends FirmaDoSzukania {
  id: string;
  /** Karta złożona na serwerze; tu tylko pokazana albo schowana. */
  karta: ReactNode;
}

/**
 * Lista firm z wyszukiwaniem po nazwie i NIP. Wszystkie firmy są już na
 * stronie, więc zawężanie działa w przeglądarce, bez zapytania do bazy,
 * a wpisany tekst nie trafia do adresu.
 */
export function ListaFirm({ firmy }: { firmy: readonly PozycjaListy[] }) {
  const [wpis, setWpis] = useState('');
  const pole = useRef<HTMLInputElement>(null);
  const widoczne = szukajFirm(firmy, wpis);
  const szuka = wpis.trim() !== '';

  const wyczysc = () => {
    setWpis('');
    pole.current?.focus();
  };

  return (
    <div className="flex flex-col gap-4">
      {firmy.length > 1 ? (
        <div role="search" className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
          <InputGroup className="sm:max-w-sm [@media(pointer:coarse)]:h-11">
            <InputGroupAddon>
              <RiSearchLine aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              ref={pole}
              type="search"
              value={wpis}
              onChange={(e) => setWpis(e.target.value)}
              placeholder="Szukaj po nazwie lub NIP"
              aria-label="Szukaj po nazwie lub NIP"
              autoComplete="off"
            />
          </InputGroup>
          <p role="status" className="text-muted-foreground text-sm">
            {szuka ? `Pokazano ${widoczne.length} z ${firmy.length} firm` : ''}
          </p>
        </div>
      ) : null}

      {widoczne.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle className="max-w-full break-words">Nie znaleziono firmy „{wpis.trim()}”</EmptyTitle>
            <EmptyDescription>Sprawdź pisownię nazwy albo wpisz NIP, z kreskami lub bez.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button type="button" variant="outline" className="[@media(pointer:coarse)]:h-11" onClick={wyczysc}>
              Wyczyść wyszukiwanie
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <ul aria-label="Firmy" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {widoczne.map((firma) => (
            <li key={firma.id} className="min-w-0">
              {firma.karta}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
