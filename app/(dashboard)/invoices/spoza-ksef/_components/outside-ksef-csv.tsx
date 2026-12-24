'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';

import { wliczCsvDoKsiegAction } from '@/app/actions/faktury-spoza-ksef';
import { useFirmaKarty } from '@/components/dashboard/firma-karty';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { CSV_OPIS, CSV_TYTUL, CSV_ZRODLA, opisWynikuCsv } from '@/lib/import/outside-ksef-csv-ekran';
import type { WynikWliczeniaCsv } from '@/lib/import/outside-ksef-csv-zapis';

const POLE =
  'border-input bg-background h-9 w-full rounded-md border px-3 text-sm shadow-xs focus-visible:ring-ring/50 focus-visible:ring-[3px] focus-visible:outline-none';

/**
 * Import CSV z opcją „wlicz do ksiąg” (krok 1.6, część 2b, PR E; D25c).
 * Dwa kroki: podgląd (akcja bez `potwierdzam`, nic nie zapisuje) i zapis po
 * jawnym potwierdzeniu tym samym plikiem. Zmiana pliku albo programu kasuje
 * podgląd, więc zapis nigdy nie dotyczy innego pliku niż pokazany.
 */
export function OutsideKsefCsvImport() {
  const router = useRouter();
  const firma = useFirmaKarty();
  const [pending, startTransition] = useTransition();
  const [plik, setPlik] = useState<File | null>(null);
  const [zrodlo, setZrodlo] = useState<string>(CSV_ZRODLA[0].value);
  const [podglad, setPodglad] = useState<WynikWliczeniaCsv | null>(null);
  const [wynik, setWynik] = useState<WynikWliczeniaCsv | null>(null);
  const [blad, setBlad] = useState<string | null>(null);

  function wyslij(potwierdzam: boolean) {
    if (!plik) {
      setBlad('Wybierz plik CSV.');
      return;
    }
    setBlad(null);
    const dane = new FormData();
    dane.set('file', plik);
    dane.set('source', zrodlo);
    dane.set('tenantId', firma);
    if (potwierdzam) dane.set('potwierdzam', '1');
    startTransition(async () => {
      const odp = await wliczCsvDoKsiegAction(dane);
      if (!odp.success) {
        setBlad(odp.error);
        return;
      }
      if (odp.zapisano) {
        setPodglad(null);
        setWynik(odp);
        toast.success('Faktury z pliku wliczone do ksiąg.');
        router.refresh();
      } else {
        setWynik(null);
        setPodglad(odp);
      }
    });
  }

  const pokazany = wynik ?? podglad;
  const opis = pokazany ? opisWynikuCsv(pokazany) : null;

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4 p-4" aria-labelledby="sk-csv-tytul">
      <div className="space-y-2">
        <h2 id="sk-csv-tytul" className="text-lg font-semibold">
          {CSV_TYTUL}
        </h2>
        <p className="text-muted-foreground text-sm">{CSV_OPIS}</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="sk-csv-zrodlo">Program, z którego jest plik</Label>
          <select
            id="sk-csv-zrodlo"
            className={POLE}
            value={zrodlo}
            disabled={pending}
            onChange={(e) => {
              setZrodlo(e.target.value);
              setPodglad(null);
              setWynik(null);
            }}
          >
            {CSV_ZRODLA.map((z) => (
              <option key={z.value} value={z.value}>
                {z.label}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="sk-csv-plik">Plik CSV</Label>
          <input
            id="sk-csv-plik"
            type="file"
            accept=".csv,text/csv"
            disabled={pending}
            className="text-sm"
            onChange={(e) => {
              setPlik(e.target.files?.[0] ?? null);
              setPodglad(null);
              setWynik(null);
              setBlad(null);
            }}
          />
        </div>
      </div>

      {blad ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{blad}</AlertDescription>
        </Alert>
      ) : null}

      {opis ? (
        <Alert role="status">
          <AlertDescription>
            <p className="font-medium">{opis.naglowek}</p>
            {opis.linie.length > 0 ? (
              <ul className="mt-2 list-disc space-y-1 pl-4">
                {opis.linie.map((l, i) => (
                  <li key={`${i}-${l}`}>{l}</li>
                ))}
              </ul>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={pending || !plik} onClick={() => wyslij(false)}>
          {pending ? 'Sprawdzam…' : 'Pokaż podgląd'}
        </Button>
        {podglad && podglad.wliczone > 0 ? (
          <Button type="button" disabled={pending} onClick={() => wyslij(true)}>
            Wlicz do ksiąg
          </Button>
        ) : null}
      </div>
    </section>
  );
}
