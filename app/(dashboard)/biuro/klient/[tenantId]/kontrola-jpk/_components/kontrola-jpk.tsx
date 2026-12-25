'use client';

import { useState, type ChangeEvent } from 'react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import type { Potwierdzenia } from '@/lib/biuro/ocena-jpk';
import { formatUploadSize, UPLOAD_FILE_LIMIT_BYTES, UPLOAD_FILE_LIMIT_LABEL } from '@/lib/upload-limit';
import { postKontrolaJpk } from '@/lib/uploads/client';

import { WynikJpk } from './wynik-jpk';

type Stan =
  | { etap: 'brak' }
  | { etap: 'trwa'; nazwa: string }
  | { etap: 'blad'; komunikat: string }
  | { etap: 'wynik'; plik: File; numer: number; dopasowanie: DopasowanieJpk; odcisk: string; zmienione: boolean };
type Wynik = Extract<Stan, { etap: 'wynik' }>;

const ZMIENIONE = 'Faktury tej firmy zmieniły się od porównania, więc wynik nie jest zapisany. Sprawdź nową listę i zapisz wynik jeszcze raz. Poprzednie potwierdzenia już nie obowiązują.';

/** Wgranie pliku. Wynik poprzedniego znika od razu, żeby nie stał obok odmowy albo pod nazwą następnego. */
export function KontrolaJpk({ tenantId, miesiac }: { tenantId: string; miesiac: string }) {
  const [stan, setStan] = useState<Stan>({ etap: 'brak' });
  const [numer, setNumer] = useState(0);
  /** Bez nowego pliku w trakcie zapisu: wolny zapis poprzedniego zostałby ostatnią kontrolą na liście. */
  const [zapisuje, setZapisuje] = useState(false);

  const wgraj = async (e: ChangeEvent<HTMLInputElement>) => {
    const pole = e.currentTarget;
    const plik = pole.files?.[0];
    if (!plik) return;
    if (plik.size > UPLOAD_FILE_LIMIT_BYTES) {
      setStan({ etap: 'blad', komunikat: `Plik ma ${formatUploadSize(plik.size)}, a można wgrać najwyżej ${UPLOAD_FILE_LIMIT_LABEL}.` });
    } else {
      setStan({ etap: 'trwa', nazwa: plik.name });
      const wynik = await postKontrolaJpk(plik, tenantId, miesiac);
      setNumer((n) => n + 1);
      setStan(wynik.success ? { etap: 'wynik', plik, numer, dopasowanie: wynik.dopasowanie, odcisk: wynik.odcisk, zmienione: false } : { etap: 'blad', komunikat: wynik.error });
    }
    // Poprawiony plik ma często tę samą nazwę, a bez tego jego wybór nie byłby zmianą.
    pole.value = '';
  };

  /**
   * Ten sam plik idzie jeszcze raz, a wynik liczy serwer. Gdy faktury zmieniły się od porównania, serwer niczego nie zapisuje:
   * nowy numer pokazuje nową listę bez potwierdzeń, bo dotyczyły poprzedniej.
   */
  const zapisz = async ({ plik, odcisk, ...reszta }: Wynik, potwierdzenia: Potwierdzenia): Promise<string | null> => {
    setZapisuje(true);
    const wynik = await postKontrolaJpk(plik, tenantId, miesiac, { ...potwierdzenia, odcisk });
    setZapisuje(false);
    if (!wynik.success) return wynik.error;
    if (wynik.zapisano) {
      setStan({ ...reszta, plik, odcisk, zmienione: false });
      return null;
    }
    setNumer((n) => n + 1);
    setStan({ etap: 'wynik', plik, numer, dopasowanie: wynik.dopasowanie, odcisk: wynik.odcisk, zmienione: true });
    return ZMIENIONE;
  };

  return (
    <div className="flex flex-col gap-6">
      <section className="bg-card flex flex-col gap-3 border p-4 text-sm">
        <Label htmlFor="plik-jpk" className="text-sm font-medium">Plik JPK_V7M z programu biura</Label>
        <Input id="plik-jpk" type="file" accept=".xml,text/xml,application/xml" className="max-w-md" disabled={stan.etap === 'trwa' || zapisuje} onChange={(e) => void wgraj(e)} />
        <p className="text-muted-foreground">
          Gdy za ten miesiąc jest kilka plików, liczy się ostatni, który ma ewidencję. Porównujemy go z fakturami z KSeF, a samego pliku nigdzie nie zapisujemy.
        </p>
        <p role="status" className="empty:hidden">
          {stan.etap === 'trwa' ? `Sprawdzamy plik ${stan.nazwa}…` : null}
          {stan.etap === 'wynik' ? `Wynik dla pliku ${stan.plik.name}` : null}
        </p>
      </section>
      {stan.etap === 'blad' ? (
        <Alert variant="destructive">
          <AlertDescription>{stan.komunikat}</AlertDescription>
        </Alert>
      ) : null}
      {stan.etap === 'wynik' && stan.zmienione ? (
        <Alert variant="destructive" data-zmienione>
          <AlertDescription>{ZMIENIONE}</AlertDescription>
        </Alert>
      ) : null}
      {/* Klucz: potwierdzenia i wyjątki dotyczą jednego pliku i jednej listy faktur. */}
      {stan.etap === 'wynik' ? <WynikJpk key={stan.numer} dopasowanie={stan.dopasowanie} zapisz={(p) => zapisz(stan, p)} /> : null}
    </div>
  );
}
