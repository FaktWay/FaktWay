'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { toast } from 'sonner';

import { zapiszPojazdZUeAction } from '@/app/actions/pojazd-z-ue';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { StanPojazdu, StanPrzyKoszcie } from '@/lib/expenses/pojazd-z-ue';

const ZAPISANO: Readonly<Record<StanPojazdu, string>> = {
  czeka: 'Koszt czeka na rozliczenie samochodu',
  zalatwione: 'Sprawa załatwiona',
  zwykly: 'Koszt liczy się jak zwykły wydatek',
};

function opis({ stan, maBiuro, mozeZamknac }: StanPrzyKoszcie): string {
  if (stan === 'zwykly') return (mozeZamknac ? '' : 'Po włączeniu wyłączy go tylko biuro rachunkowe. ') + 'Faktura za nowy albo używany samochód od sprzedawcy z innego kraju UE. Paliwo, naprawa i wynajem to zwykłe koszty.';
  if (stan === 'zalatwione') return 'Sprawa jest załatwiona. Ceny samochodu nie ma w kosztach: amortyzację dodaje się wpisem ręcznym w KPiR. U czynnego podatnika VAT kwoty VAT za ten i poprzedni miesiąc rozlicza się poza FaktWay.';
  return (
    'Ceny samochodu nie ma w kosztach ani w VAT do odliczenia, a kwot za ten miesiąc nie liczymy, dopóki sprawa czeka. Część terminów to tylko 14 dni. ' +
    (maBiuro
      ? 'Przełącznik wyłącza i sprawę zamyka tylko biuro rachunkowe, żeby nie przepadł mu żaden termin.'
      : 'Księgowej potrzebne są: faktura, umowa, dzień odbioru, przebieg w dniu odbioru i dzień pierwszej rejestracji.')
  );
}

/**
 * Z-093 (R-0095-v7): przełącznik „Samochód z innego kraju UE” przy koszcie. Poprawia odczyt zdjęcia
 * i oznacza koszt wpisany ręcznie. Zapisuje się od razu, osobno od formularza, żeby „Zapisz” ani
 * „Uwzględnij w KPiR” nie zamykały sprawy.
 */
export function PojazdZUeKarta({ tenantId, expenseId, pojazd }: {
  tenantId: string;
  expenseId: string;
  pojazd: StanPrzyKoszcie | 'blad' | null;
}) {
  const router = useRouter();
  const [zapisuje, startZapisu] = useTransition();

  if (pojazd === null || (pojazd !== 'blad' && pojazd.stan === 'zwykly' && !pojazd.mozeZmienic)) return null;

  const zapisz = (stan: StanPojazdu) =>
    startZapisu(async () => {
      try {
        const wynik = await zapiszPojazdZUeAction({ tenantId, expenseId, stan });
        if (wynik.success) toast.success(ZAPISANO[stan]);
        else toast.error(wynik.error);
      } catch {
        toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
      }
      router.refresh();
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Samochód z UE</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {pojazd === 'blad' ? (
          <p>Nie udało się sprawdzić, czy to samochód z innego kraju UE. Odśwież stronę.</p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="pojazd-z-ue">Samochód z innego kraju UE</Label>
              <Switch
                id="pojazd-z-ue"
                checked={pojazd.stan !== 'zwykly'}
                disabled={zapisuje || !pojazd.mozeZmienic || (pojazd.stan !== 'zwykly' && !pojazd.mozeZamknac)}
                onCheckedChange={(tak: boolean) => zapisz(tak ? 'czeka' : 'zwykly')}
              />
            </div>
            <p className="text-muted-foreground">{opis(pojazd)}</p>
            {pojazd.stan === 'czeka' && pojazd.mozeZamknac ? (
              <Button type="button" variant="outline" className="w-fit" disabled={zapisuje} onClick={() => zapisz('zalatwione')}>
                Sprawa załatwiona
              </Button>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
