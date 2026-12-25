'use client';

import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { sprawdzWyjatekAction } from '@/app/actions/biuro-miesiac';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PARAMETR_MIESIACA, PARAMETR_POWROTU } from '@/lib/biuro/stan-miesiaca';
import type { Wyjatek } from '@/lib/biuro/wyjatki';

/** Tyle ms po zniknięciu wyjątku kliknięcie to jeszcze druga połowa dwukliku, a trafiłoby już w następny. */
const PO_ZAPISIE = 600;
const terazMs = () => Date.now();

const otworz = (link: string) => (link.startsWith('/reports/ewidencja') ? 'Otwórz ewidencję' : 'Otwórz dokument');

/**
 * Wyjątki miesiąca do obejrzenia. Wyjątek znika dopiero po odpowiedzi serwera i nie wraca:
 * klucz ma w sobie kwotę, więc zmieniony koszt to nowy wyjątek.
 */
export function Wyjatki({ tenantId, miesiac, nazwa, otwarte, bledy, zmienionePoZatwierdzeniu }: {
  tenantId: string;
  miesiac: string;
  nazwa: string;
  otwarte: readonly Wyjatek[];
  bledy: readonly string[];
  /** Dokumenty z tego miesiąca doszły albo zmieniły się po zatwierdzeniu; ich lista stoi przy zatwierdzeniu (Z-149). */
  zmienionePoZatwierdzeniu: boolean;
}) {
  const [sprawdzone, setSprawdzone] = useState<readonly string[]>([]);
  const [zapisywane, setZapisywane] = useState<readonly string[]>([]);
  const zniknalO = useRef<number | null>(null);
  const naglowek = useRef<HTMLHeadingElement>(null);
  const lista = otwarte.filter((w) => w.czekaNaDecyzje || !sprawdzone.includes(w.klucz));

  const sprawdz = async (klucz: string) => {
    if (zniknalO.current !== null && Math.abs(terazMs() - zniknalO.current) < PO_ZAPISIE) return;
    setZapisywane((z) => [...z, klucz]);
    try {
      const wynik = await sprawdzWyjatekAction({ tenantId, miesiac, klucz });
      if (wynik.success) {
        zniknalO.current = terazMs();
        setSprawdzone((s) => [...s, klucz]);
        // Przycisk z fokusem znika razem z wyjątkiem; klawiatura i czytnik zostają przy liście.
        naglowek.current?.focus({ preventScroll: true });
      } else toast.error(wynik.error);
    } catch {
      // Akcja nie doszła do serwera albo odpowiedź nie wróciła.
      toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
    } finally {
      setZapisywane((z) => z.filter((k) => k !== klucz));
    }
  };

  return (
    <section aria-labelledby="wyjatki" className="flex flex-col gap-2">
      <h2 ref={naglowek} id="wyjatki" tabIndex={-1} className="text-sm font-medium outline-none">
        Do obejrzenia <span className="text-muted-foreground font-normal">({lista.length})</span>
      </h2>
      {bledy.length > 0 ? (
        <Alert>
          <AlertDescription className="text-foreground text-sm">{[...new Set(bledy)].join(' ')} Lista może być niepełna.</AlertDescription>
        </Alert>
      ) : null}
      {lista.length > 0 ? (
        <ul aria-labelledby="wyjatki" className="bg-card divide-y border text-sm">
          {lista.map((w) => (
            <li key={w.klucz} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-60 flex-1">
                <p className="font-medium [overflow-wrap:anywhere]">{w.tytul}</p>
                <p className="text-muted-foreground [overflow-wrap:anywhere]">{w.powod}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {w.link === null ? null : (
                  <OtworzFirme
                    organizationId={tenantId}
                    nazwa={nazwa}
                    // Sam miesiąc: powrót układa serwer (`lib/biuro/powrot.ts`). Ewidencja ma w adresie własny miesiąc, więc miesiąc powrotu niesie osobno.
                    cel={w.link.includes('?') ? `${w.link}&${PARAMETR_POWROTU}=${miesiac}` : `${w.link}?${PARAMETR_MIESIACA}=${miesiac}`}
                    tekst={otworz(w.link)}
                    etykieta={`${otworz(w.link)}: ${w.tytul}`}
                  />
                )}
                {w.czekaNaDecyzje ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    className="[@media(pointer:coarse)]:h-11"
                    disabled={zapisywane.includes(w.klucz)}
                    aria-label={`Sprawdzone: ${w.tytul}`}
                    onClick={() => void sprawdz(w.klucz)}
                  >
                    {zapisywane.includes(w.klucz) ? 'Zapisuję…' : 'Sprawdzone'}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {lista.length === 0 && bledy.length === 0 ? (
        <p className="bg-card text-muted-foreground border px-4 py-3 text-sm">
          {zmienionePoZatwierdzeniu
            ? 'Dokumenty zmienione po zatwierdzeniu są niżej, w części „Zatwierdzenie miesiąca”. Poza nimi nie ma nic do obejrzenia.'
            : 'Nie ma nic do obejrzenia w tym miesiącu.'}
        </p>
      ) : null}
    </section>
  );
}
