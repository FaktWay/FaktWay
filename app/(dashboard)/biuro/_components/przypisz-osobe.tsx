'use client';

import { useState } from 'react';
import { RiArrowDownSLine } from '@remixicon/react';

import { przypiszOsobeAction } from '@/app/actions/biuro-osoba';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { prowadzacy, zdaniaPoZapisie, type OsobaBiura } from '@/lib/biuro/osoby';

const WYSOKOSC = 'max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]';

export interface FirmaDoPrzypisania {
  tenantId: string;
  nazwa: string;
}

/**
 * Kto prowadzi podanych klientów (Z-180): na liście dla zaznaczonych, na stronie klienta dla niego. Właściciel
 * biura wybiera osobę z listy, a pracownik ma „Biorę” i „Oddaję”. Zdania po zapisie zostają na ekranie, bo
 * wymieniają firmy, przy których nic się nie zmieniło. `onZapisane` jest po każdym udanym zapisie.
 */
export function PrzypiszOsobe({ firmy, osoby, onZapisane, jeden = false }: {
  firmy: readonly FirmaDoPrzypisania[];
  osoby: readonly OsobaBiura[];
  onZapisane?: () => void;
  /** Strona jednego klienta: cudzego pracownik nie przejmie, więc nie ma „Biorę”. Na liście zostaje, bo zaznaczeni bywają mieszani. */
  jeden?: boolean;
}) {
  const [zapisuje, setZapisuje] = useState(false);
  const [zdania, setZdania] = useState<readonly string[]>([]);
  const ja = osoby.find((o) => o.ja);
  if (!ja) return null;

  const kto = prowadzacy(osoby);
  const moje = firmy.filter((f) => kto.get(f.tenantId)?.ja);
  const nieMoje = firmy.filter((f) => (jeden ? !kto.has(f.tenantId) : !kto.get(f.tenantId)?.ja));

  const zapisz = async (te: readonly FirmaDoPrzypisania[], osoba: string | null) => {
    // Na ekranie nikt ich nie prowadzi, więc kto w międzyczasie kliknął „Biorę”, zostaje.
    const tylkoWolne = osoba !== null && te.every((f) => !kto.has(f.tenantId));
    const nazwy = new Map(te.map((f) => [f.tenantId, f.nazwa]));
    setZapisuje(true);
    setZdania([]);
    try {
      const wynik = await przypiszOsobeAction({ firmy: te.map((f) => f.tenantId), osoba, tylkoWolne });
      if (!wynik.success) return setZdania([wynik.error]);
      setZdania(zdaniaPoZapisie(wynik.wyniki, osoba, osoby, (id) => nazwy.get(id) ?? 'firma'));
      onZapisane?.();
    } catch {
      setZdania(['Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.']);
    } finally {
      setZapisuje(false);
    }
  };

  const przyciski = ja.wlasciciel ? (
    firmy.length > 0 ? (
      <DropdownMenu>
        <DropdownMenuTrigger disabled={zapisuje} render={<Button type="button" variant="outline" size="sm" className={WYSOKOSC} />}>
          {zapisuje ? 'Zapisuję…' : 'Przypisz osobę'}
          <RiArrowDownSLine aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-auto max-w-72 min-w-48">
          {osoby.map((o) => (
            <DropdownMenuItem key={o.id} className={WYSOKOSC} onClick={() => void zapisz(firmy, o.id)}>
              {o.ja ? `${o.nazwa} (Ty)` : o.nazwa}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem className={WYSOKOSC} onClick={() => void zapisz(firmy, null)}>
            Bez osoby prowadzącej
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null
  ) : (
    <>
      {nieMoje.length > 0 ? (
        <Button type="button" variant="outline" size="sm" className={WYSOKOSC} disabled={zapisuje} onClick={() => void zapisz(nieMoje, ja.id)}>
          Biorę
        </Button>
      ) : null}
      {moje.length > 0 ? (
        <Button type="button" variant="outline" size="sm" className={WYSOKOSC} disabled={zapisuje} onClick={() => void zapisz(moje, null)}>
          Oddaję
        </Button>
      ) : null}
    </>
  );

  return (
    <>
      {przyciski}
      <div role="status" className="basis-full text-sm [overflow-wrap:anywhere] empty:hidden">
        {zdania.map((z) => (
          <p key={z}>{z}</p>
        ))}
      </div>
    </>
  );
}
