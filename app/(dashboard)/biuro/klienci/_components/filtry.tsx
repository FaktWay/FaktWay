'use client';

import type { RefObject } from 'react';
import { RiSearchLine } from '@remixicon/react';

import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { RODZAJE, STANY, type Opcja, type Rodzaj } from '@/lib/biuro/adresy';
import type { StanKlienta } from '@/lib/biuro/stan-miesiaca';
import { cn } from '@/lib/utils';

const WSZYSTKIE = 'wszystkie';
/** W pikselach: `h-11` ma na telefonie 39 px, bo motyw ma mniejszy odstęp bazowy, a w liście wyboru przegrywa z jej wysokością. */
const WYSOKOSC = 'max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]';

function Filtr<T extends string>({ nazwa, wszystkie, opcje, wartosc, onZmiana }: {
  nazwa: string;
  wszystkie: string;
  opcje: readonly Opcja<T>[];
  wartosc: T | null;
  onZmiana: (wartosc: string) => void;
}) {
  const pozycje = [{ value: WSZYSTKIE, label: wszystkie }, ...opcje];
  return (
    <Select items={pozycje} value={wartosc ?? WSZYSTKIE} onValueChange={(v) => onZmiana(v === WSZYSTKIE || !v ? '' : v)}>
      <SelectTrigger className={cn('w-full sm:w-56', WYSOKOSC)} aria-label={nazwa}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} className="p-1">
        <SelectGroup>
          {pozycje.map((p) => (
            <SelectItem key={p.value} value={p.value} className={WYSOKOSC}>
              {p.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

export interface FiltryProps {
  pole: RefObject<HTMLInputElement | null>;
  wpis: string;
  rodzaj: Rodzaj | null;
  stan: StanKlienta | null;
  onWpis: (wpis: string) => void;
  onRodzaj: (rodzaj: string) => void;
  onStan: (stan: string) => void;
}

export function Filtry({ pole, wpis, rodzaj, stan, onWpis, onRodzaj, onStan }: FiltryProps) {
  return (
    <div role="search" className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
      <InputGroup className={cn('sm:w-72', WYSOKOSC)}>
        <InputGroupAddon>
          <RiSearchLine aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          ref={pole}
          type="search"
          value={wpis}
          onChange={(e) => onWpis(e.target.value)}
          placeholder="Szukaj po nazwie lub NIP"
          aria-label="Szukaj po nazwie lub NIP"
          autoComplete="off"
        />
      </InputGroup>
      <Filtr nazwa="Rodzaj" wszystkie="Każdy rodzaj" opcje={RODZAJE} wartosc={rodzaj} onZmiana={onRodzaj} />
      <Filtr nazwa="Stan" wszystkie="Każdy stan" opcje={STANY} wartosc={stan} onZmiana={onStan} />
    </div>
  );
}
