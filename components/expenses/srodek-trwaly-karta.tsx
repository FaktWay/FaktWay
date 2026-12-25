'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { toast } from 'sonner';

import { zapiszSrodekTrwalyAction } from '@/app/actions/srodek-trwaly';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { DECYZJE, type Decyzja, type DecyzjaPrzyKoszcie, type StanZakupu } from '@/lib/expenses/srodek-trwaly';

const NAZWY: Readonly<Record<Decyzja, string>> = { zwykly_koszt: 'Zwykły koszt', srodek_trwaly: 'Środek trwały' };

const OPISY: Readonly<Record<StanZakupu, string>> = {
  czeka:
    'Ten koszt czeka na decyzję, czy to środek trwały. Do tego czasu nie ma go w KPiR, a kwot za ten miesiąc nie liczymy. ' +
    'Zwykły koszt wejdzie do KPiR w całości. Środka trwałego nie będzie w kosztach, a jego odpisy dodaje się wpisem ręcznym w KPiR. VAT do odliczenia od tego nie zależy.',
  zwykly_koszt: 'Zwykły koszt: w KPiR jest w całości. Po zmianie kwoty decyzja jest potrzebna jeszcze raz.',
  srodek_trwaly: 'Środek trwały: ceny nie ma w kosztach. Odpisów FaktWay nie liczy, dodaje się je wpisem ręcznym w KPiR. Po zmianie kwoty decyzja jest potrzebna jeszcze raz.',
};

const OPIS_KOREKTY =
  'Ta korekta może dotyczyć zakupu od tego samego sprzedawcy, który czeka na decyzję albo jest środkiem trwałym. Do decyzji nie ma jej w KPiR, a kwot za ten miesiąc nie liczymy. ' +
  'Korekta zwykłego kosztu wejdzie do KPiR w całości, a korekty środka trwałego nie będzie w kosztach. VAT do odliczenia od tego nie zależy.';

/** Z-106: decyzja przy zakupie powyżej 10 000 zł i przy korekcie jego ceny. Zapisuje się od razu, osobno od formularza, żeby „Zapisz” jej nie zastępowało. */
export function SrodekTrwalyKarta({ tenantId, expenseId, decyzja }: { tenantId: string; expenseId: string; decyzja: DecyzjaPrzyKoszcie | 'blad' | null }) {
  const router = useRouter();
  const [zapisuje, startZapisu] = useTransition();
  if (decyzja === null) return null;

  const zapisz = (nowa: Decyzja, brutto: number) =>
    startZapisu(async () => {
      try {
        const wynik = await zapiszSrodekTrwalyAction({ tenantId, expenseId, decyzja: nowa, brutto });
        if (wynik.success) toast.success(`Zapisano: ${NAZWY[nowa].toLowerCase()}`);
        else toast.error(wynik.error);
      } catch {
        toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
      }
      router.refresh();
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Zakup powyżej 10 000 zł</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {decyzja === 'blad' ? (
          <p>Nie udało się sprawdzić, czy ten koszt czeka na decyzję. Odśwież stronę.</p>
        ) : (
          <>
            <p className="text-muted-foreground">{decyzja.stan === 'czeka' && decyzja.korekta ? OPIS_KOREKTY : OPISY[decyzja.stan]}</p>
            {decyzja.moze ? (
              <div className="flex flex-wrap gap-2">
                {DECYZJE.filter((d) => d !== decyzja.stan).map((d) => (
                  <Button key={d} type="button" variant="outline" disabled={zapisuje} onClick={() => zapisz(d, decyzja.brutto)}>
                    {decyzja.stan === 'czeka' ? NAZWY[d] : `Zmień na: ${NAZWY[d].toLowerCase()}`}
                  </Button>
                ))}
              </div>
            ) : (
              <p>{decyzja.maBiuro ? 'Decyduje biuro rachunkowe.' : 'Decyduje właściciel albo administrator firmy.'}</p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
