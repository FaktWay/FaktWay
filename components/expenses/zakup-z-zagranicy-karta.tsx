'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import { zapiszZakupZZagranicyAction } from '@/app/actions/zakup-z-zagranicy';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { Odpowiedz } from '@/lib/expenses/zakup-z-zagranicy';

const WYBOR: { value: Odpowiedz; label: string }[] = [
  { value: 'tak', label: 'Tak, bez VAT na dokumencie' },
  { value: 'obcy_vat', label: 'Tak, a na dokumencie jest VAT innego kraju' },
  { value: 'nie', label: 'Nie, z Polski' },
];

/**
 * Z-101: czy sprzedawca jest spoza Polski i dzień usługi. Zapisuje się osobno od formularza kosztu, jak „Samochód z UE”.
 * `odpowiedz` i `dzienUslugi`: zapisane przy koszcie albo wynikające z dokumentu. `blad`: nie wiadomo, więc karta to mówi.
 */
export function ZakupZZagranicyKarta({ tenantId, expenseId, zapisane, pytanie = false }: {
  tenantId: string;
  expenseId: string;
  /** Bez odpowiedzi ten koszt zatrzymuje kwoty VAT i plik JPK_V7M. */
  pytanie?: boolean;
  zapisane: { odpowiedz: Odpowiedz | null; dzienUslugi: string | null } | 'blad';
}) {
  const router = useRouter();
  const [odpowiedz, setOdpowiedz] = useState<Odpowiedz | null>(zapisane === 'blad' ? null : zapisane.odpowiedz);
  const [dzien, setDzien] = useState(zapisane === 'blad' ? '' : (zapisane.dzienUslugi ?? ''));
  const [zapisuje, startZapisu] = useTransition();

  const zapisz = () =>
    startZapisu(async () => {
      try {
        const wynik = await zapiszZakupZZagranicyAction({ tenantId, expenseId, odpowiedz, dzienUslugi: dzien || null });
        if (wynik.success) toast.success('Zapisano dane sprzedawcy');
        else toast.error(wynik.error);
      } catch {
        toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
      }
      router.refresh();
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Zakup za granicą</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {zapisane === 'blad' ? (
          <p>Nie udało się odczytać, czy sprzedawca jest spoza Polski. Odśwież stronę.</p>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <Label htmlFor="zakup-sprzedawca">Sprzedawca spoza Polski</Label>
              <Select items={WYBOR} value={odpowiedz} onValueChange={(wartosc: Odpowiedz | null) => setOdpowiedz(wartosc)}>
                <SelectTrigger id="zakup-sprzedawca" className="w-full">
                  <SelectValue placeholder="Tak czy nie?" />
                </SelectTrigger>
                <SelectContent className="p-1" alignItemWithTrigger={false}>
                  <SelectGroup>
                    {WYBOR.map((w) => (
                      <SelectItem key={w.value} value={w.value}>
                        {w.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              {pytanie ? <p>Bez odpowiedzi czynny podatnik VAT nie ma kwot VAT ani pliku JPK_V7M za miesiąc faktury i miesiąc usługi.</p> : null}
              <p className="text-muted-foreground">Gdy firma z zagranicy nie doliczyła VAT, nalicza go kupujący, a rozlicza go księgowa.</p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="zakup-dzien-uslugi">Dzień usługi albo dostawy (jeśli jest na dokumencie)</Label>
              <Input id="zakup-dzien-uslugi" type="date" value={dzien} onChange={(e) => setDzien(e.target.value)} />
            </div>
            <Button type="button" variant="outline" className="w-fit" disabled={zapisuje} onClick={zapisz}>
              Zapisz dane sprzedawcy
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
