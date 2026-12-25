'use client';

import { useId, useState, useTransition } from 'react';
import { toast } from 'sonner';

import { odpowiedzOKorekteAction } from '@/app/actions/ksiegowosc-ewidencja';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';

/** Połączenie zerwane po drodze: serwer mógł już zapisać, więc nie mówimy, że nic się nie zmieniło. */
const BEZ_ODPOWIEDZI = 'Nie wiemy, czy odpowiedź się zapisała. Po odświeżeniu strony widać aktualną.';

/** Pytanie programu o korektę (Z-076) na jej stronie: te same pola i ta sama treść co w aplikacji na telefonie. */
export function PytanieOKorekteForm({ firma, miesiac, pytanie, przyczyna }: { firma: string; miesiac: string; pytanie: PytanieTelefonu; /** Zapisana na korekcie: zaznaczona na start. */ przyczyna: string | null }) {
  const id = useId();
  const [wartosci, setWartosci] = useState<Record<string, string>>(pytanie.odpowiedz ?? (przyczyna ? { przyczyna } : {}));
  const [blad, setBlad] = useState<{ pole?: string; tekst: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const pola = pytanie.pola.flatMap((p) => (p.rodzaj === 'wybor' && (!p.gdy || wartosci[p.gdy.klucz] === p.gdy.wartosc) ? [p] : []));

  const zapisz = () =>
    startTransition(async () => {
      setBlad(null);
      const odpowiedz = Object.fromEntries(pola.flatMap((p) => (wartosci[p.klucz] ? [[p.klucz, wartosci[p.klucz]]] : [])));
      const wynik = await odpowiedzOKorekteAction({ firma, korekta: pytanie.dotyczyId, miesiac, odpowiedz }).catch(() => ({ success: false as const, error: BEZ_ODPOWIEDZI, pole: undefined }));
      if (wynik.success) toast.success('Odpowiedź zapisana. Księgowość liczy miesiąc od nowa.');
      else setBlad({ pole: wynik.pole, tekst: wynik.error });
    });

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        zapisz();
      }}
    >
      <div className="space-y-1">
        <h2 className="text-sm font-medium">Do którego miesiąca należy ta korekta</h2>
        <p className="text-muted-foreground text-xs">{pytanie.tresc}</p>
        {pytanie.odpowiedzTekst ? <p className="text-xs">Zapisana odpowiedź: {pytanie.odpowiedzTekst}</p> : null}
      </div>
      {pola.map((pole) => (
        <div key={pole.klucz} className="space-y-2">
          <p id={`${id}-${pole.klucz}`} className="text-xs font-medium">
            {pole.etykieta}
          </p>
          <RadioGroup aria-labelledby={`${id}-${pole.klucz}`} value={wartosci[pole.klucz] ?? ''} disabled={pending} onValueChange={(v) => setWartosci((w) => ({ ...w, [pole.klucz]: String(v) }))}>
            {pole.opcje.map((o) => (
              <div key={o.wartosc} className="flex items-center gap-2">
                <RadioGroupItem id={`${id}-${pole.klucz}-${o.wartosc}`} value={o.wartosc} />
                <Label htmlFor={`${id}-${pole.klucz}-${o.wartosc}`} className="text-xs font-normal">
                  {o.nazwa}
                </Label>
              </div>
            ))}
          </RadioGroup>
          {blad?.pole === pole.klucz ? (
            <p role="alert" className="text-destructive text-xs">
              {blad.tekst}
            </p>
          ) : null}
        </div>
      ))}
      {blad && !pola.some((p) => p.klucz === blad.pole) ? (
        <p role="alert" className="text-destructive text-xs">
          {blad.tekst}
        </p>
      ) : null}
      <Button type="submit" size="sm" disabled={pending}>
        Zapisz odpowiedź
      </Button>
    </form>
  );
}
