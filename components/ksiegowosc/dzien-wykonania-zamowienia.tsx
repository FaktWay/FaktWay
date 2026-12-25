'use client';

import { useId, useState, useTransition } from 'react';
import { toast } from 'sonner';

import { zapiszDzienWykonaniaAction } from '@/app/actions/ksiegowosc-ewidencja';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { formatPlMoney } from '@/lib/format/pl';
import type { StanWykonania, ZaliczkaZamowienia } from '@/lib/ksiegowosc/wykonanie-zamowienia';

/** Połączenie zerwane po drodze: serwer mógł już zapisać, więc nie mówimy, że nic się nie zmieniło. */
const BEZ_ODPOWIEDZI = 'Nie wiemy, czy dzień się zapisał. Odśwież stronę i sprawdź pole.';
const zl = (gr: number) => `${formatPlMoney(gr / 100)} zł`;

/**
 * Dzień wykonania zamówienia opłaconego w całości zaliczkami (Z-107). Pole jest dopiero wtedy, gdy ta zaliczka, sama albo
 * z zaznaczonymi, daje całą cenę; przy części ceny strona odsyła do faktury rozliczającej. `firma`: firma tej karty.
 */
export function DzienWykonaniaZamowienia({ firma, stan, dzis }: { firma: string; stan: StanWykonania; dzis: string }) {
  return (
    <section className="flex flex-col gap-3" aria-labelledby="dzien-wykonania-tytul">
      <h2 id="dzien-wykonania-tytul" className="text-sm font-medium">
        Dzień wykonania zamówienia
      </h2>
      {stan.rodzaj === 'rozliczona' ? (
        <p className="text-muted-foreground text-xs">
          Zamówienie rozlicza faktura {stan.numer}. Dzień i kwotę przychodu bierzemy z niej, więc tutaj nic się nie wpisuje.
        </p>
      ) : stan.rodzaj === 'bez_wartosci' ? (
        <p className="text-muted-foreground text-xs">
          Ta faktura nie ma zapisanej wartości zamówienia, więc nie wiemy, czy zaliczka obejmuje całą cenę. Dzień wykonania ustalimy po
          zgłoszeniu w Pomocy.
        </p>
      ) : stan.rodzaj === 'waluta' ? (
        <p className="text-muted-foreground text-xs">
          Ta zaliczka jest w walucie {stan.waluta}. Dzień wykonania wpisuje się tylko przy zaliczkach w złotych, więc przychód z tego zamówienia
          ustalimy po zgłoszeniu w Pomocy.
        </p>
      ) : stan.rodzaj === 'zapisany' ? (
        <Pole key={stan.dzien} firma={firma} zaliczki={stan.zaliczki} zapisany={stan.dzien} dzis={dzis} />
      ) : (
        <BezDnia firma={firma} stan={stan} dzis={dzis} />
      )}
    </section>
  );
}

function BezDnia({ firma, stan, dzis }: { firma: string; stan: Extract<StanWykonania, { rodzaj: 'bez_dnia' }>; dzis: string }) {
  const id = useId();
  const [wybrane, setWybrane] = useState<ReadonlySet<string>>(new Set());
  const zaliczki = [stan.ta, ...stan.inne.filter((z) => wybrane.has(z.id))];
  const razem = zaliczki.reduce((s, z) => s + z.bruttoGr, 0);
  return (
    <>
      {stan.inne.length > 0 ? (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-xs">Inne zaliczki tego nabywcy przy tej samej wartości zamówienia. Zaznacza się te, które są na to samo zamówienie:</legend>
          {stan.inne.map((z) => (
            <div key={z.id} className="flex items-center gap-2">
              <Checkbox
                id={`${id}-${z.id}`}
                checked={wybrane.has(z.id)}
                onCheckedChange={(tak) => setWybrane(new Set(tak === true ? [...wybrane, z.id] : [...wybrane].filter((w) => w !== z.id)))}
              />
              <Label htmlFor={`${id}-${z.id}`} className="text-xs font-normal">
                {z.nazwa}, {zl(z.bruttoGr)}
              </Label>
            </div>
          ))}
        </fieldset>
      ) : null}
      {razem === stan.wartoscGr ? (
        <Pole firma={firma} zaliczki={zaliczki} zapisany={null} dzis={dzis} />
      ) : (
        <p className="text-muted-foreground text-xs" role="status">
          {razem < stan.wartoscGr
            ? `Zaliczki obejmują ${zl(razem)} z ${zl(stan.wartoscGr)} brutto, czyli część ceny. Potrzebna jest faktura rozliczająca: przychód wejdzie do księgi w dniu wykonania, który ona podaje. Jeśli zamówienie już wykonano, a takiej faktury nie ma w FaktWay, przychód ustalimy po zgłoszeniu w Pomocy.`
            : `Zaznaczone zaliczki dają razem ${zl(razem)}, więcej niż wartość zamówienia ${zl(stan.wartoscGr)} brutto, więc nie są na jedno zamówienie.`}
        </p>
      )}
    </>
  );
}

function Pole({ firma, zaliczki, zapisany, dzis }: { firma: string; zaliczki: ZaliczkaZamowienia[]; zapisany: string | null; dzis: string }) {
  const id = useId();
  const [dzien, setDzien] = useState(zapisany ?? '');
  const [blad, setBlad] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const najwczesniej = zaliczki.reduce((max, z) => (z.otrzymana > max ? z.otrzymana : max), '');

  const zapisz = (nowy: string | null) =>
    startTransition(async () => {
      setBlad(null);
      const wynik = await zapiszDzienWykonaniaAction({ firma, zaliczki: zaliczki.map((z) => z.id), dzien: nowy }).catch(() => ({ success: false as const, error: BEZ_ODPOWIEDZI }));
      if (!wynik.success) return setBlad(wynik.error);
      if (nowy === null) setDzien('');
      toast.success(nowy === null ? 'Dzień wykonania usunięty' : 'Dzień wykonania zapisany');
    });

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id} className="text-xs font-normal">
        {zaliczki.length > 1 ? `Dzień wykonania (zaliczki: ${zaliczki.map((z) => z.nazwa).join(', ')})` : 'Dzień wykonania'}
      </Label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          type="date"
          className="w-44"
          value={dzien}
          min={najwczesniej}
          max={dzis}
          disabled={pending}
          aria-describedby={blad ? `${id}-opis ${id}-blad` : `${id}-opis`}
          aria-invalid={blad ? true : undefined}
          onChange={(e) => setDzien(e.target.value)}
        />
        <Button type="button" size="sm" disabled={pending || dzien === '' || dzien === zapisany} onClick={() => zapisz(dzien)}>
          Zapisz
        </Button>
        {zapisany ? (
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => zapisz(null)}>
            Usuń dzień
          </Button>
        ) : null}
      </div>
      {blad ? (
        <p id={`${id}-blad`} role="alert" className="text-destructive text-xs">
          {blad}
        </p>
      ) : null}
      <p id={`${id}-opis`} className="text-muted-foreground text-xs">
        Zaliczki obejmują całą cenę, więc faktury rozliczającej może nie być. Dzień wydania towaru albo wykonania usługi mówi, w którym miesiącu
        pełna kwota netto wejdzie do przychodu. Najwcześniej {formatIsoDatePl(najwczesniej)}, czyli w dniu otrzymania {zaliczki.length > 1 ? 'ostatniej zaliczki' : 'zaliczki'}. Jeśli zamówienie
        wykonano wcześniej, przychód ustalimy po zgłoszeniu w Pomocy. VAT się nie zmienia.
        Po zmianie dnia kwoty z obu miesięcy liczą się od nowa.
      </p>
    </div>
  );
}
