'use client';

import { useId, useState, type FormEvent } from 'react';

import { zapiszAutaAction } from '@/app/actions/biuro-miesiac';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MAX_AUT } from '@/lib/biuro/auta';

/**
 * Nazwy aut klienta (Z-137), odpowiedzi w pytaniu „Do którego auta?”. Nazwy sprawdza serwer;
 * przy odmowie i przy braku sieci wpisane zostają w polach.
 */
export function AutaForm({ tenantId, auta, spolka }: {
  tenantId: string;
  auta: readonly string[];
  /** Miesiąca spółki program nie zatwierdza, więc zdanie o tym jej nie dotyczy. */
  spolka: boolean;
}) {
  const id = useId();
  const [pola, setPola] = useState(() => Array.from({ length: MAX_AUT }, (_, i) => auta[i] ?? ''));
  const [zapisane, setZapisane] = useState(pola);
  const [blad, setBlad] = useState<string | null>(null);
  const [zapisuje, setZapisuje] = useState(false);
  const [poZapisie, setPoZapisie] = useState(false);
  const zmienione = pola.some((p, i) => p !== zapisane[i]);

  const zapisz = async (e: FormEvent) => {
    e.preventDefault();
    const wyslane = pola;
    setZapisuje(true);
    setBlad(null);
    try {
      const wynik = await zapiszAutaAction({ tenantId, auta: wyslane });
      if (wynik.success) {
        setZapisane(wyslane);
        setPoZapisie(true);
      } else setBlad(wynik.error);
    } catch {
      // Akcja nie doszła do serwera albo odpowiedź nie wróciła; ponowienie nic nie psuje.
      setBlad('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      setZapisuje(false);
    }
  };

  return (
    <form onSubmit={(e) => void zapisz(e)} aria-labelledby="auta-klienta" aria-describedby={`${id}-opis`} className="bg-card flex flex-col gap-3 border p-4 text-sm">
      <p id={`${id}-opis`} className="text-muted-foreground">
        Wpisz nazwy, po których klient pozna swoje auta, np. „Bus dostawczy”. Gdy są co najmniej dwa, a firma ma włączone pytania, program pyta go
        w aplikacji, do którego auta jest koszt z kategorią „Paliwo”{spolka ? '' : ' z miesiąca, który nie jest jeszcze zatwierdzony'}. Przy jednym nie pyta, bo odpowiedź jest znana. Zmiana nazw działa dla następnych pytań.
      </p>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {pola.map((nazwa, i) => (
          <div key={i} className="flex flex-col gap-1">
            <label htmlFor={`${id}-${i}`}>Auto {i + 1}</label>
            <Input
              id={`${id}-${i}`}
              autoComplete="off"
              value={nazwa}
              aria-describedby={blad ? `${id}-blad` : undefined}
              onChange={(e) => setPola((p) => p.map((stara, nr) => (nr === i ? e.target.value : stara)))}
            />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="outline" disabled={zapisuje || !zmienione}>Zapisz auta</Button>
        <p role="status">{zmienione ? 'Zmiany nie są zapisane.' : poZapisie ? 'Zapisane.' : null}</p>
      </div>
      {blad ? <p id={`${id}-blad`} role="alert" className="text-destructive">{blad}</p> : null}
    </form>
  );
}
