'use client';

import { useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { cofnijWyjatekAction, sprawdzWyjatekAction, type WynikSprawdzenia } from '@/app/actions/biuro-miesiac';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PARAMETR_MIESIACA, PARAMETR_POWROTU } from '@/lib/biuro/stan-miesiaca';
import type { SprawdzonyWyjatek, Wyjatek } from '@/lib/biuro/wyjatki';

/** Tyle ms po zniknięciu wyjątku kliknięcie to jeszcze druga połowa dwukliku, a trafiłoby już w następny. */
const PO_ZAPISIE = 600;
const terazMs = () => Date.now();

const otworz = (link: string) => (link.startsWith('/reports/ewidencja') ? 'Otwórz ewidencję' : 'Otwórz dokument');

/**
 * Wyjątki miesiąca do obejrzenia i pod nimi zwinięte „Sprawdzone” z „Cofnij” (Z-147). Pozycja zmienia miejsce
 * dopiero po odpowiedzi serwera. Klucz ma w sobie kwotę, więc zmieniony koszt to nowy wyjątek.
 */
export function Wyjatki({ tenantId, miesiac, nazwa, otwarte, sprawdzone, bledy, zatwierdzony, zmienionePoZatwierdzeniu }: {
  tenantId: string;
  miesiac: string;
  nazwa: string;
  otwarte: readonly Wyjatek[];
  sprawdzone: readonly SprawdzonyWyjatek[];
  bledy: readonly string[];
  /** Po zatwierdzeniu sprawdzenia nie da się cofnąć: odmawia też baza (00292). */
  zatwierdzony: boolean;
  /** Dokumenty z tego miesiąca doszły albo zmieniły się po zatwierdzeniu; ich lista stoi przy zatwierdzeniu (Z-149). */
  zmienionePoZatwierdzeniu: boolean;
}) {
  /** Kliknięcia, których nie ma jeszcze w danych z serwera: klucz i to, czy pozycja jest teraz sprawdzona. */
  const [klikniete, setKlikniete] = useState<Readonly<Record<string, boolean>>>({});
  const [zapisywane, setZapisywane] = useState<readonly string[]>([]);
  const zniknalO = useRef<number | null>(null);
  const naglowek = useRef<HTMLHeadingElement>(null);

  // Nowe dane z serwera zastępują kliknięcia: inna osoba mogła w tym czasie cofnąć albo sprawdzić to samo.
  const [zSerwera, setZSerwera] = useState(otwarte);
  if (zSerwera !== otwarte) {
    setZSerwera(otwarte);
    setKlikniete({});
  }

  const doObejrzenia = [...otwarte.filter((w) => w.czekaNaDecyzje || !klikniete[w.klucz]), ...sprawdzone.filter((w) => klikniete[w.klucz] === false)];
  const obejrzane = [...sprawdzone.filter((w) => klikniete[w.klucz] !== false), ...otwarte.filter((w) => !w.czekaNaDecyzje && klikniete[w.klucz])];

  const zapisz = async (klucz: string, akcja: () => Promise<WynikSprawdzenia>, sprawdzona: boolean) => {
    if (zniknalO.current !== null && Math.abs(terazMs() - zniknalO.current) < PO_ZAPISIE) return;
    setZapisywane((z) => [...z, klucz]);
    try {
      const wynik = await akcja();
      if (wynik.success) {
        zniknalO.current = terazMs();
        setKlikniete((k) => ({ ...k, [klucz]: sprawdzona }));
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
  const sprawdz = ({ klucz }: Wyjatek) => zapisz(klucz, () => sprawdzWyjatekAction({ tenantId, miesiac, klucz }), true);
  /** Klucz pozycji też: przed odświeżeniem danych mógł go zapisać przycisk „Sprawdzone”. */
  const cofnij = (w: Wyjatek | SprawdzonyWyjatek) =>
    zapisz(w.klucz, () => cofnijWyjatekAction({ tenantId, miesiac, klucze: [...new Set([...('zapisane' in w ? w.zapisane : []), w.klucz])] }), false);

  const wspolne = { tenantId, miesiac, nazwa };

  return (
    <div className="flex flex-col gap-2">
      <section aria-labelledby="wyjatki" className="flex flex-col gap-2">
        <h2 ref={naglowek} id="wyjatki" tabIndex={-1} className="text-sm font-medium outline-none">
          Do obejrzenia <span className="text-muted-foreground font-normal">({doObejrzenia.length})</span>
        </h2>
        {bledy.length > 0 ? (
          <Alert>
            <AlertDescription className="text-foreground text-sm">{[...new Set(bledy)].join(' ')} Lista może być niepełna.</AlertDescription>
          </Alert>
        ) : null}
        {doObejrzenia.length > 0 ? (
          <ul aria-labelledby="wyjatki" className="bg-card divide-y border text-sm">
            {doObejrzenia.map((w) => (
              <Pozycja key={w.klucz} {...wspolne} w={w}>
                {w.czekaNaDecyzje ? null : <Guzik tekst="Sprawdzone" w={w} zapisywany={zapisywane.includes(w.klucz)} onClick={() => void sprawdz(w)} />}
              </Pozycja>
            ))}
          </ul>
        ) : null}
        {doObejrzenia.length === 0 && bledy.length === 0 ? (
          <p className="bg-card text-muted-foreground border px-4 py-3 text-sm">
            {zmienionePoZatwierdzeniu
              ? 'Dokumenty zmienione po zatwierdzeniu są niżej, w części „Zatwierdzenie miesiąca”. Poza nimi nie ma nic do obejrzenia.'
              : 'Nie ma nic do obejrzenia w tym miesiącu.'}
          </p>
        ) : null}
      </section>
      {obejrzane.length > 0 ? (
        <details data-czesc="sprawdzone" className="text-sm">
          <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer underline underline-offset-4">Sprawdzone ({obejrzane.length})</summary>
          <ul aria-label="Sprawdzone" className="bg-card mt-2 divide-y border">
            {obejrzane.map((w) => (
              <Pozycja key={w.klucz} {...wspolne} w={w}>
                {zatwierdzony || ('bezCofania' in w && w.bezCofania) ? null : <Guzik tekst="Cofnij" w={w} zapisywany={zapisywane.includes(w.klucz)} onClick={() => void cofnij(w)} />}
              </Pozycja>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function Pozycja({ tenantId, miesiac, nazwa, w, children }: { tenantId: string; miesiac: string; nazwa: string; w: Wyjatek; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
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
        {children}
      </div>
    </li>
  );
}

function Guzik({ tekst, w, zapisywany, onClick }: { tekst: string; w: Wyjatek; zapisywany: boolean; onClick: () => void }) {
  return (
    <Button type="button" variant="outline" className="[@media(pointer:coarse)]:h-11" disabled={zapisywany} aria-label={`${tekst}: ${w.tytul}`} onClick={onClick}>
      {zapisywany ? 'Zapisuję…' : tekst}
    </Button>
  );
}
