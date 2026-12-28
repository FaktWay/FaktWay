'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { linkPaczkiAction, podsumujPaczkeAction, stanPaczkiAction, zlecPaczkeAction } from '@/app/actions/biuro-paczka';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { PodsumowaniePaczki, StanZlecenia } from '@/lib/biuro/paczka-zlecenie';
import { monthLabel } from '@/lib/expenses/month';
import { formatWarsawDateTime } from '@/lib/format/warsaw-date';
import { countLabel } from '@/lib/i18n/plural';

const CO_ILE_MS = 3_000;
const PRZYCISK = 'max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]';
const KLIENTOW = ['klienta', 'klientów', 'klientów'] as const;
const BRAK_ODPOWIEDZI = 'Serwer nie odpowiedział. Sprawdź połączenie i spróbuj jeszcze raz.';

type Krok = { etap: 'sprawdza' | 'zleca' } | { etap: 'podsumowanie'; dane: PodsumowaniePaczki; uwaga?: string } | { etap: 'blad'; tekst: string };

const megabajty = (bajty: number) => `${Math.max(0.1, bajty / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;

/**
 * „Pobierz paczkę miesiąca” (Z-181): okno mówi, kto wejdzie, a potem ekran pyta o postęp, także po powrocie na stronę.
 * `firmy`: zaznaczone, a bez zaznaczenia wszystkie z widoku.
 */
export function usePaczkaMiesiaca({ miesiac, firmy, zaznaczone, wstrzymane }: { miesiac: string; firmy: readonly string[]; zaznaczone: boolean; wstrzymane: boolean }) {
  const [stan, setStan] = useState<StanZlecenia>({ stan: 'brak' });
  const [bladOdczytu, setBladOdczytu] = useState<string | null>(null);
  const [uwaga, setUwaga] = useState<string | null>(null);
  const [otwarte, setOtwarte] = useState(false);
  const [krok, setKrok] = useState<Krok>({ etap: 'sprawdza' });
  const [pobieram, setPobieram] = useState(false);
  /** Rośnie po każdej odpowiedzi i planuje następne pytanie. */
  const [odpowiedzi, setOdpowiedzi] = useState(0);
  /** Odpowiedź na zamknięte okno albo sprzed zlecenia jest już nieaktualna. */
  const proba = useRef(0);
  const zlecenie = useRef(0);
  /** Dwa szybkie kliknięcia trafiają w ten sam przycisk, zanim ekran go schowa. */
  const zlecam = useRef(false);

  const sprawdz = useCallback(async () => {
    const przy = zlecenie.current;
    const wynik = await stanPaczkiAction().catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (przy === zlecenie.current) {
      if (wynik.success) setStan(wynik.stan);
      setBladOdczytu(wynik.success ? null : wynik.error);
    }
    setOdpowiedzi((n) => n + 1);
  }, []);

  // Od razu po wejściu: paczka mogła powstać, gdy strona była zamknięta.
  useEffect(() => {
    const zegar = setTimeout(() => void sprawdz(), 0);
    return () => clearTimeout(zegar);
  }, [sprawdz]);
  const pytaj = stan.stan === 'trwa' || bladOdczytu !== null;
  useEffect(() => {
    if (!pytaj) return;
    const zegar = setTimeout(() => void sprawdz(), CO_ILE_MS);
    return () => clearTimeout(zegar);
  }, [pytaj, odpowiedzi, sprawdz]);

  const otworz = async () => {
    const ta = ++proba.current;
    setKrok({ etap: 'sprawdza' });
    setOtwarte(true);
    const wynik = await podsumujPaczkeAction({ miesiac, firmy: [...firmy] }).catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (proba.current === ta) setKrok(wynik.success ? { etap: 'podsumowanie', dane: wynik.podsumowanie } : { etap: 'blad', tekst: wynik.error });
  };

  const zlec = async (skrot: string) => {
    if (zlecam.current) return;
    zlecam.current = true;
    setKrok({ etap: 'zleca' });
    zlecenie.current += 1;
    const wynik = await zlecPaczkeAction({ miesiac, firmy: [...firmy], skrot }).catch(() => null);
    zlecenie.current += 1;
    zlecam.current = false;
    if (wynik?.success) {
      setStan(wynik.stan);
      setUwaga(wynik.uwaga ?? null);
      setBladOdczytu(null);
      setOtwarte(false);
    } else if (wynik?.podsumowanie) setKrok({ etap: 'podsumowanie', dane: wynik.podsumowanie, uwaga: wynik.error });
    else {
      setKrok({ etap: 'blad', tekst: wynik?.error ?? BRAK_ODPOWIEDZI });
      // Odpowiedź mogła zginąć po zleceniu, więc o prawdziwy stan pytamy od razu.
      void sprawdz();
    }
    setOdpowiedzi((n) => n + 1);
  };

  const pobierz = async (id: string, nr: number) => {
    setPobieram(true);
    setUwaga(null);
    const wynik = await linkPaczkiAction({ id, nr }).catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (wynik.success) window.location.assign(wynik.url);
    else setUwaga(wynik.error);
    setPobieram(false);
  };

  const wchodza = krok.etap === 'podsumowanie' ? krok.dane.wchodza.length : 0;
  return {
    przycisk: (
      <>
        <Button type="button" variant="outline" className={PRZYCISK} disabled={stan.stan === 'trwa' || firmy.length === 0 || wstrzymane} onClick={() => void otworz()}>
          Pobierz paczkę miesiąca
        </Button>
        <Dialog open={otwarte} onOpenChange={(o) => krok.etap !== 'zleca' && setOtwarte(o)}>
          <DialogContent className="flex max-h-[85dvh] flex-col text-sm sm:max-w-lg" showCloseButton={krok.etap !== 'zleca'}>
            <DialogHeader>
              <DialogTitle>Paczka za {monthLabel(miesiac)}</DialogTitle>
              <DialogDescription>
                {zaznaczone ? 'Dotyczy zaznaczonych klientów.' : 'Dotyczy wszystkich klientów widocznych na liście.'} W pliku ZIP jest folder na klienta: faktury, koszty, KPiR i JPK_FA, a na górze zestawienie.
              </DialogDescription>
            </DialogHeader>
            {/* Przewija się tylko treść, więc przyciski widać od razu. `tabIndex`: przewijanie z klawiatury. */}
            <div data-przewijane tabIndex={0} role="status" aria-label="Klienci w paczce" className="flex min-h-0 flex-col gap-3 overflow-y-auto [overflow-wrap:anywhere]">
              {krok.etap === 'sprawdza' ? <p>Sprawdzam, kto wejdzie do paczki…</p> : null}
              {krok.etap === 'zleca' ? <p>Zlecam…</p> : null}
              {krok.etap === 'blad' ? <p>{krok.tekst}</p> : null}
              {krok.etap === 'podsumowanie' ? (
                <>
                  {krok.uwaga ? <p className="font-medium">{krok.uwaga}</p> : null}
                  <Podsumowanie dane={krok.dane} />
                </>
              ) : null}
            </div>
            <DialogFooter>
              {krok.etap === 'zleca' ? null : (
                <Button type="button" variant="outline" className={PRZYCISK} onClick={() => setOtwarte(false)}>
                  {wchodza > 0 ? 'Anuluj' : 'Zamknij'}
                </Button>
              )}
              {krok.etap === 'podsumowanie' && wchodza > 0 ? (
                <Button type="button" className={PRZYCISK} onClick={() => void zlec(krok.dane.skrot)}>Przygotuj paczkę</Button>
              ) : null}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    ),
    postep: (
      <div role="status" data-paczka className="flex flex-col gap-2 text-sm empty:hidden">
        {uwaga ? <p className="font-medium">{uwaga}</p> : null}
        {stan.stan === 'trwa' ? (
          <p>{`Paczka za ${monthLabel(stan.miesiac)} powstaje: ${stan.gotowych} z ${stan.wszystkich}. Możesz wyjść z tej strony i wrócić po plik.`}</p>
        ) : null}
        {stan.stan === 'blad' ? <p className="text-destructive">{`Paczka za ${monthLabel(stan.miesiac)} nie powstała. ${stan.powod}`}</p> : null}
        {stan.stan === 'gotowa' ? (
          <div className="flex flex-wrap items-center gap-3">
            <p>
              {`Paczka za ${monthLabel(stan.miesiac)} jest gotowa, do pobrania do ${formatWarsawDateTime(stan.wygasa)}. `}
              {stan.gotowych < stan.wszystkich ? `Weszło ${stan.gotowych} z ${stan.wszystkich}, powody są w zestawieniu.` : `W środku: ${countLabel(stan.gotowych, ['klient', 'klienci', 'klientów'])}.`}
            </p>
            {stan.pliki.map((p) => (
              <Button key={p.nr} type="button" className={PRZYCISK} disabled={pobieram} onClick={() => void pobierz(stan.id, p.nr)}>
                {stan.pliki.length === 1 ? 'Pobierz' : `Pobierz plik ${p.nr} z ${stan.pliki.length}`} ({megabajty(p.rozmiar)})
              </Button>
            ))}
          </div>
        ) : null}
        {bladOdczytu ? <p className="text-muted-foreground">{bladOdczytu}</p> : null}
      </div>
    ),
  };
}

function Podsumowanie({ dane: { wchodza, pominieci, bezDostepu } }: { dane: PodsumowaniePaczki }) {
  const ile = pominieci.reduce((razem, g) => razem + g.firmy.length, 0);
  return (
    <>
      {wchodza.length > 0 ? (
        <div data-wchodza>
          <p className="font-medium">Paczka obejmie {countLabel(wchodza.length, KLIENTOW)}:</p>
          <p className="text-muted-foreground">{wchodza.join(', ')}</p>
        </div>
      ) : (
        <p className="font-medium">Nikt z tych klientów nie może teraz wejść do paczki.</p>
      )}
      {ile > 0 ? (
        <>
          <p className="font-medium">Paczka pominie {countLabel(ile, KLIENTOW)}:</p>
          <ul className="flex flex-col gap-2">
            {pominieci.map((g) => (
              <li key={g.powod} data-pominieci>
                <p>{`${g.powod} (${g.firmy.length})`}</p>
                <p className="text-muted-foreground">{g.firmy.join(', ')}</p>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {bezDostepu > 0 ? <p>{`Do ${countLabel(bezDostepu, ['klienta', 'klientów', 'klientów'])} z listy nie masz już dostępu, więc paczka ich nie obejmie.`}</p> : null}
    </>
  );
}
