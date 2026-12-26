'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';

import { zapiszAutaAction } from '@/app/actions/biuro-miesiac';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MAX_AUT, nazwyAut } from '@/lib/biuro/auta';

const doPol = (auta: readonly string[]) => Array.from({ length: MAX_AUT }, (_, i) => auta[i] ?? '');

/**
 * Nazwy aut klienta (Z-137), odpowiedzi w pytaniu „Do którego auta?”. Wpisuje się je raz, więc na co dzień to jeden
 * wiersz, a formularz otwiera się po kliknięciu (Z-169). Nazwy sprawdza serwer; przy odmowie i przy braku sieci
 * formularz zostaje otwarty z tym, co wpisano.
 */
export function AutaForm({ tenantId, auta, spolka }: {
  tenantId: string;
  auta: readonly string[];
  /** Miesiąca spółki program nie zatwierdza, więc zdanie o tym jej nie dotyczy. */
  spolka: boolean;
}) {
  const id = useId();
  const [zapisane, setZapisane] = useState(() => doPol(auta));
  const [pola, setPola] = useState(zapisane);
  const [otwarte, setOtwarte] = useState(false);
  const [blad, setBlad] = useState<string | null>(null);
  const [zapisuje, setZapisuje] = useState(false);
  const [poZapisie, setPoZapisie] = useState(false);
  const przycisk = useRef<HTMLButtonElement>(null);
  const formularz = useRef<HTMLFormElement>(null);
  const pierwsze = useRef<HTMLInputElement>(null);
  /** Pola z tej chwili: ktoś mógł pisać dalej, zanim serwer odpowiedział. */
  const terazWPolach = useRef(pola);
  const zmienione = pola.some((p, i) => p !== zapisane[i]);

  // Nowe dane z serwera: nazwy mogła zmienić inna osoba z biura. Otwartych pól nie ruszają.
  const [zSerwera, setZSerwera] = useState(auta);
  if (zSerwera !== auta) {
    setZSerwera(auta);
    setZapisane(doPol(auta));
  }

  useEffect(() => {
    if (otwarte) pierwsze.current?.focus();
  }, [otwarte]);

  const ustawPola = (nowe: string[]) => {
    terazWPolach.current = nowe;
    setPola(nowe);
  };
  const otworz = () => {
    ustawPola(zapisane);
    setBlad(null);
    setPoZapisie(false);
    setOtwarte(true);
  };
  const zamknij = () => {
    setOtwarte(false);
    // Pole albo przycisk z kursorem znika razem z formularzem. Kto w trakcie zapisu przeszedł w inne miejsce strony, zostaje tam.
    const kursor = document.activeElement;
    if (kursor === null || kursor === document.body || formularz.current?.contains(kursor)) przycisk.current?.focus();
  };
  // Bez `disabled` w trakcie zapisu: po nim wraca tu kursor.
  const przelacz = () => {
    if (zapisuje) return;
    if (otwarte) zamknij();
    else otworz();
  };

  const zapisz = async (e: FormEvent) => {
    e.preventDefault();
    const wyslane = pola;
    setZapisuje(true);
    setBlad(null);
    try {
      const wynik = await zapiszAutaAction({ tenantId, auta: wyslane });
      if (wynik.success) {
        // Serwer zapisał nazwy po `nazwyAut`, więc wiersz pokazuje to samo.
        const nazwy = nazwyAut(wyslane);
        setZapisane(nazwy.ok ? doPol(nazwy.auta) : wyslane);
        // Kto pisał dalej, ma formularz otwarty z „Zmiany nie są zapisane”.
        if (terazWPolach.current.every((p, i) => p === wyslane[i])) {
          setPoZapisie(true);
          zamknij();
        }
      } else setBlad(wynik.error);
    } catch {
      // Akcja nie doszła do serwera albo odpowiedź nie wróciła; ponowienie nic nie psuje.
      setBlad('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      setZapisuje(false);
    }
  };

  const nazwy = zapisane.filter((n) => n !== '');
  const czynnosc = nazwy.length > 0 ? 'Zmień' : 'Wpisz';

  return (
    <div className="bg-card border text-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <p className="min-w-0 [overflow-wrap:anywhere]">{nazwy.length > 0 ? nazwy.join(', ') : 'Nie wpisano aut'}</p>
        <Button
          ref={przycisk}
          type="button"
          variant="outline"
          aria-label={`${czynnosc} auta klienta`}
          aria-expanded={otwarte}
          aria-controls={otwarte ? `${id}-formularz` : undefined}
          onClick={przelacz}
        >
          {czynnosc}
        </Button>
        <p role="status">{poZapisie ? 'Zapisane.' : null}</p>
      </div>
      {otwarte ? (
        <form ref={formularz} id={`${id}-formularz`} onSubmit={(e) => void zapisz(e)} aria-labelledby="auta-klienta" aria-describedby={`${id}-opis`} className="flex flex-col gap-3 border-t p-4">
          <p id={`${id}-opis`} className="text-muted-foreground">
            Wpisz nazwy, po których klient pozna swoje auta, np. „Bus dostawczy”. Gdy są co najmniej dwa, a firma ma włączone pytania, program pyta go
            w aplikacji, do którego auta jest koszt z kategorią „Paliwo”{spolka ? '' : ' z miesiąca, który nie jest jeszcze zatwierdzony'}. Przy jednym nie pyta, bo odpowiedź jest znana. Zmiana nazw działa dla następnych pytań.
          </p>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {pola.map((nazwa, i) => (
              <div key={i} className="flex flex-col gap-1">
                <label htmlFor={`${id}-${i}`}>Auto {i + 1}</label>
                <Input
                  ref={i === 0 ? pierwsze : undefined}
                  id={`${id}-${i}`}
                  autoComplete="off"
                  value={nazwa}
                  aria-describedby={blad ? `${id}-blad` : undefined}
                  onChange={(e) => ustawPola(pola.map((stara, nr) => (nr === i ? e.target.value : stara)))}
                />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" variant="outline" disabled={zapisuje || !zmienione}>Zapisz auta</Button>
            <Button type="button" variant="ghost" disabled={zapisuje} onClick={zamknij}>Anuluj</Button>
            <p role="status">{zmienione ? 'Zmiany nie są zapisane.' : null}</p>
          </div>
          {blad ? <p id={`${id}-blad`} role="alert" className="text-destructive">{blad}</p> : null}
        </form>
      ) : null}
    </div>
  );
}
