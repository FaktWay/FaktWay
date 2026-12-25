'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { wpiszKwoteBiuraAction, wycofajKwoteBiuraAction, type WynikSprawdzenia } from '@/app/actions/biuro-miesiac';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { RodzajKwoty } from '@/lib/biuro/kwoty-zapis';

import { stanPola, useZglosNiezapisana } from './niezapisane-kwoty';

const TEKSTY: Readonly<Record<RodzajKwoty, { czego: string; opis: string }>> = {
  zus_spoleczne: { czego: 'składek społecznych', opis: 'Cała część przelewu do ZUS poza składką zdrowotną: za wszystkie osoby i razem z funduszami.' },
  zdrowotna: { czego: 'składki zdrowotnej', opis: 'Cała składka zdrowotna z przelewu do ZUS, za wszystkie osoby.' },
};

/** Kwota składki z programu biura (Z-103). Format sprawdza serwer; przy odmowie wpisana wartość zostaje w polu. */
export function PoleKwotyBiura({ tenantId, miesiac, rodzaj, wpisana }: {
  tenantId: string;
  miesiac: string;
  rodzaj: RodzajKwoty;
  /** Obowiązująca kwota z serwera, np. „830,58”. Tylko ona jest zapisana: po udanym zapisie akcja odświeża stronę. */
  wpisana: string | null;
}) {
  const [kwota, setKwota] = useState(wpisana ?? '');
  const pole = useRef<HTMLInputElement>(null);
  const [blad, setBlad] = useState<string | null>(null);
  const [zapisuje, setZapisuje] = useState(false);
  const id = useId();
  const { czego, opis } = TEKSTY[rodzaj];
  // Kwotę wpisaną, zanim załadował się skrypt strony, React zostawia w polu, ale o niej nie mówi.
  useEffect(() => {
    if (pole.current) setKwota(pole.current.value);
  }, []);
  const stan = stanPola(kwota, wpisana ?? '');
  useZglosNiezapisana(
    rodzaj,
    stan === 'inna' ? `Zapisz wpisaną kwotę ${czego}.`
    : stan === 'puste' ? `Pole ${czego} jest puste, ale kwota jest dalej zapisana. Kliknij „Wycofaj” albo wpisz kwotę.`
    : null,
  );

  const wykonaj = async (akcja: () => Promise<WynikSprawdzenia>) => {
    setZapisuje(true);
    setBlad(null);
    try {
      const wynik = await akcja();
      if (!wynik.success) setBlad(wynik.error);
    } catch {
      // Akcja nie doszła do serwera albo odpowiedź nie wróciła; ponowienie nic nie psuje.
      setBlad('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      setZapisuje(false);
    }
  };
  const zapisz = (e: FormEvent) => {
    e.preventDefault();
    void wykonaj(() => wpiszKwoteBiuraAction({ tenantId, miesiac, rodzaj, kwota }));
  };

  return (
    <form onSubmit={zapisz} className="flex flex-col gap-1">
      <label htmlFor={`${id}-kwota`}>Kwota z programu biura, w złotych</label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          ref={pole}
          id={`${id}-kwota`}
          className="w-36 tabular-nums"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0,00"
          value={kwota}
          aria-invalid={blad ? true : undefined}
          aria-describedby={blad ? `${id}-opis ${id}-blad` : `${id}-opis`}
          onChange={(e) => setKwota(e.target.value)}
        />
        <Button type="submit" variant="outline" disabled={zapisuje} aria-label={`Zapisz kwotę ${czego}`}>Zapisz</Button>
        {wpisana !== null ? (
          <Button
            type="button"
            variant="ghost"
            disabled={zapisuje}
            aria-label={`Wycofaj kwotę ${czego}`}
            onClick={() => void wykonaj(() => wycofajKwoteBiuraAction({ tenantId, miesiac, rodzaj }))}
          >
            Wycofaj
          </Button>
        ) : null}
      </div>
      <p role="status">
        {stan === 'inna' ? `Ta kwota nie jest zapisana. Zapisz ją albo ${wpisana === null ? 'wyczyść pole' : `przywróć ${wpisana}`}.` : null}
        {stan === 'puste' ? 'Poprzednia kwota jest dalej zapisana. Kliknij „Wycofaj”, żeby ją usunąć.' : null}
      </p>
      {blad ? <p id={`${id}-blad`} role="alert" className="text-destructive">{blad}</p> : null}
      <p id={`${id}-opis`} className="text-muted-foreground">{opis}</p>
    </form>
  );
}
