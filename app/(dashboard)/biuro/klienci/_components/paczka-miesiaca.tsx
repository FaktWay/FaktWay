'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { linkPaczkiAction, podsumujPaczkeAction, ponowPaczkeAction, stanPaczkiAction, zlecPaczkeAction, type WynikStanuPaczki } from '@/app/actions/biuro-paczka';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { BiuroDoWyboru, GotowaPaczka, PodsumowaniePaczki, StanPaczek } from '@/lib/biuro/paczka-zlecenie';
import { monthLabel } from '@/lib/expenses/month';
import { formatWarsawDateTime } from '@/lib/format/warsaw-date';
import { countLabel, plural } from '@/lib/i18n/plural';

const CO_ILE_MS = 3_000;
/** Po kolejnych awariach odstęp rośnie do pół minuty. */
const NAJRZADZIEJ_MS = 30_000;
/** Tyle razy pyta po awarii, gdy nie wiadomo o żadnej paczce, która powstaje. */
const PROB_BEZ_PACZKI = 5;
const PRZYCISK = 'max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]';
const KLIENTOW = ['klienta', 'klientów', 'klientów'] as const;
const BRAK_ODPOWIEDZI = 'Serwer nie odpowiedział. Sprawdź połączenie i spróbuj jeszcze raz.';
const PUSTY: StanPaczek = { trwa: null, blad: null, gotowe: [] };

type Krok =
  | { etap: 'sprawdza' | 'zleca' }
  | { etap: 'biuro'; biura: BiuroDoWyboru[] }
  | { etap: 'podsumowanie'; dane: PodsumowaniePaczki; biuro: string | undefined; uwaga?: string }
  | { etap: 'blad'; tekst: string };

const megabajty = (bajty: number) => `${Math.max(0.1, bajty / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;

/**
 * „Pobierz paczkę miesiąca” (Z-181): okno mówi, kto wejdzie, a potem ekran pyta o postęp, także po powrocie na stronę.
 * `firmy`: zaznaczone, a bez zaznaczenia wszystkie z widoku.
 */
export function usePaczkaMiesiaca({ miesiac, firmy, zaznaczone, wstrzymane }: { miesiac: string; firmy: readonly string[]; zaznaczone: boolean; wstrzymane: boolean }) {
  const [stan, setStan] = useState<StanPaczek>(PUSTY);
  /** `koniec`: odmowa, której następne pytanie nie zmieni. */
  const [bladOdczytu, setBladOdczytu] = useState<{ tekst: string; koniec: boolean; razy: number } | null>(null);
  const [juzTrwa, setJuzTrwa] = useState<string | null>(null);
  const [bladCzynnosci, setBladCzynnosci] = useState<string | null>(null);
  const [otwarte, setOtwarte] = useState(false);
  const [krok, setKrok] = useState<Krok>({ etap: 'sprawdza' });
  const [zajete, setZajete] = useState(false);
  /** Rośnie po każdej odpowiedzi i planuje następne pytanie. */
  const [odpowiedzi, setOdpowiedzi] = useState(0);
  /** Odpowiedź na zamknięte okno albo sprzed zlecenia jest już nieaktualna. */
  const proba = useRef(0);
  const zlecenie = useRef(0);
  /** Dwa szybkie kliknięcia trafiają w ten sam przycisk, zanim ekran go schowa. */
  const zlecam = useRef(false);
  const obszar = useRef<HTMLDivElement>(null);

  const przyjmij = useCallback((wynik: WynikStanuPaczki) => {
    if (wynik.success) setStan(wynik.stan);
    setBladOdczytu((b) => (wynik.success ? null : { tekst: wynik.error, koniec: wynik.koniec === true, razy: (b?.razy ?? 0) + 1 }));
  }, []);
  const sprawdz = useCallback(async () => {
    const przy = zlecenie.current;
    const wynik = await stanPaczkiAction().catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (przy === zlecenie.current) przyjmij(wynik);
    setOdpowiedzi((n) => n + 1);
  }, [przyjmij]);

  // Od razu po wejściu: paczka mogła powstać, gdy strona była zamknięta.
  useEffect(() => {
    const zegar = setTimeout(() => void sprawdz(), 0);
    return () => clearTimeout(zegar);
  }, [sprawdz]);
  const pytaj = bladOdczytu ? !bladOdczytu.koniec && (stan.trwa !== null || bladOdczytu.razy < PROB_BEZ_PACZKI) : stan.trwa !== null;
  const odstep = Math.min(NAJRZADZIEJ_MS, CO_ILE_MS * 2 ** (bladOdczytu?.razy ?? 0));
  useEffect(() => {
    if (!pytaj) return;
    const zegar = setTimeout(() => void sprawdz(), odstep);
    return () => clearTimeout(zegar);
  }, [pytaj, odstep, odpowiedzi, sprawdz]);

  const podsumuj = async (biuro?: string) => {
    const ta = ++proba.current;
    setKrok({ etap: 'sprawdza' });
    setOtwarte(true);
    const wynik = await podsumujPaczkeAction({ miesiac, firmy: [...firmy], biuro }).catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (proba.current !== ta) return;
    if (!wynik.success) setKrok({ etap: 'blad', tekst: wynik.error });
    else setKrok('biura' in wynik ? { etap: 'biuro', biura: wynik.biura } : { etap: 'podsumowanie', dane: wynik.podsumowanie, biuro });
  };

  const zlec = async (skrot: string, biuro: string | undefined) => {
    if (zlecam.current) return;
    zlecam.current = true;
    setKrok({ etap: 'zleca' });
    setBladCzynnosci(null);
    zlecenie.current += 1;
    const wynik = await zlecPaczkeAction({ miesiac, firmy: [...firmy], biuro, skrot }).catch(() => null);
    zlecenie.current += 1;
    zlecam.current = false;
    if (wynik?.success) {
      setStan(wynik.stan);
      setJuzTrwa(wynik.juzTrwa ?? null);
      setBladOdczytu(null);
      setOtwarte(false);
    } else if (wynik?.podsumowanie) setKrok({ etap: 'podsumowanie', dane: wynik.podsumowanie, biuro, uwaga: wynik.error });
    else {
      setKrok({ etap: 'blad', tekst: wynik?.error ?? BRAK_ODPOWIEDZI });
      // Odpowiedź mogła zginąć po zleceniu, więc o prawdziwy stan pytamy od razu.
      void sprawdz();
    }
    setOdpowiedzi((n) => n + 1);
  };

  const pobierz = async (id: string, nr: number) => {
    setZajete(true);
    setBladCzynnosci(null);
    const wynik = await linkPaczkiAction({ id, nr }).catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (wynik.success) window.location.assign(wynik.url);
    else setBladCzynnosci(wynik.error);
    setZajete(false);
  };
  const ponow = async () => {
    setZajete(true);
    setBladCzynnosci(null);
    const wynik = await ponowPaczkeAction().catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (wynik.success) setStan({ ...wynik.stan, trwa: wynik.stan.trwa && { ...wynik.stan.trwa, utknela: false } });
    else setBladCzynnosci(wynik.error);
    setZajete(false);
  };

  const { trwa, blad, gotowe } = stan;
  const wchodza = krok.etap === 'podsumowanie' ? krok.dane.wchodza.length : 0;
  return {
    przycisk: (
      <>
        <Button type="button" variant="outline" className={PRZYCISK} disabled={trwa !== null || firmy.length === 0 || wstrzymane} onClick={() => void podsumuj()}>
          Pobierz paczkę miesiąca
        </Button>
        <Dialog open={otwarte} onOpenChange={(o) => krok.etap !== 'zleca' && setOtwarte(o)}>
          {/* Po zleceniu przycisk jest nieaktywny, więc fokus idzie do postępu. */}
          <DialogContent className="flex max-h-[85dvh] flex-col text-sm sm:max-w-lg" showCloseButton={krok.etap !== 'zleca'} finalFocus={() => (trwa ? obszar.current : null)}>
            <DialogHeader>
              <DialogTitle>Paczka za {monthLabel(miesiac)}</DialogTitle>
              <DialogDescription>
                {zaznaczone ? 'Dotyczy zaznaczonych klientów.' : 'Dotyczy wszystkich klientów widocznych na liście.'} W pliku ZIP jest folder na klienta z fakturami i kosztami, a KPiR i JPK_FA wtedy, gdy da się je zrobić. Na górze stoi zestawienie z brakami.
              </DialogDescription>
            </DialogHeader>
            {/* Przewija się tylko treść, więc przyciski widać od razu. `tabIndex`: przewijanie z klawiatury. */}
            <div data-przewijane tabIndex={0} role="region" aria-label="Klienci w paczce" className="flex min-h-0 flex-col gap-3 overflow-y-auto [overflow-wrap:anywhere]">
              {/* Czytnik ogłasza krótkie zdanie, a listę klientów czyta się samemu. */}
              <div role="status" className="font-medium">{zdanieKroku(krok)}</div>
              {krok.etap === 'podsumowanie' ? <Podsumowanie dane={krok.dane} /> : null}
            </div>
            <DialogFooter>
              {krok.etap === 'zleca' ? null : (
                <Button type="button" variant="outline" className={PRZYCISK} onClick={() => setOtwarte(false)}>
                  {wchodza > 0 ? 'Anuluj' : 'Zamknij'}
                </Button>
              )}
              {krok.etap === 'biuro' ? krok.biura.map((b) => (
                <Button key={b.id} type="button" className={PRZYCISK} onClick={() => void podsumuj(b.id)}>{b.nazwa}</Button>
              )) : null}
              {krok.etap === 'podsumowanie' && wchodza > 0 ? (
                <Button type="button" className={PRZYCISK} onClick={() => void zlec(krok.dane.skrot, krok.biuro)}>Przygotuj paczkę</Button>
              ) : null}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    ),
    postep: (
      <div ref={obszar} tabIndex={-1} data-paczka className="flex flex-col gap-2 text-sm outline-none">
        {/* Zawsze w drzewie: czytnik ogłasza tylko zmianę w obszarze, który już zna. Przyciski stoją poza nim. */}
        <div role="status" className="flex flex-col gap-2">
          {trwa && juzTrwa ? <p className="font-medium">{juzTrwa}</p> : null}
          {trwa ? <p>{`Paczka za ${monthLabel(trwa.miesiac)} powstaje: ${trwa.gotowych} z ${trwa.wszystkich}. Możesz wyjść z tej strony i wrócić po plik.`}</p> : null}
          {blad ? (
            <div className="text-destructive">
              <p>{`Paczka za ${monthLabel(blad.miesiac)} nie powstała. ${blad.powod}`}</p>
              {blad.powody.map((p) => <p key={p.powod}>{`${p.powod} (${p.ile})`}</p>)}
            </div>
          ) : null}
          {gotowe.map((g) => <p key={g.id}>{zdanieGotowej(g)}</p>)}
          {bladCzynnosci ? <p className="font-medium">{bladCzynnosci}</p> : null}
          {bladOdczytu ? <p className="text-muted-foreground">{pytaj || bladOdczytu.koniec ? bladOdczytu.tekst : 'Nie udało się sprawdzić, co z paczką. Odśwież stronę za chwilę.'}</p> : null}
        </div>
        {trwa?.utknela ? (
          <div className="flex flex-wrap items-center gap-3">
            <p>Od kilku minut nic się nie dzieje.</p>
            <Button type="button" variant="outline" className={PRZYCISK} disabled={zajete} onClick={() => void ponow()}>Spróbuj jeszcze raz</Button>
          </div>
        ) : null}
        {gotowe.length > 0 ? (
          <div className="flex flex-wrap gap-3">
            {gotowe.flatMap((g) => g.pliki.map((p) => (
              <Button key={`${g.id}-${p.nr}`} type="button" className={PRZYCISK} disabled={zajete} onClick={() => void pobierz(g.id, p.nr)}>
                {`Pobierz ${gotowe.length > 1 ? `${monthLabel(g.miesiac)} ` : ''}${g.pliki.length > 1 ? `plik ${p.nr} z ${g.pliki.length} ` : ''}(${megabajty(p.rozmiar)})`}
              </Button>
            )))}
          </div>
        ) : null}
      </div>
    ),
  };
}

function zdanieKroku(krok: Krok): string {
  switch (krok.etap) {
    case 'sprawdza': return 'Sprawdzam, kto wejdzie do paczki…';
    case 'zleca': return 'Zlecam…';
    case 'blad': return krok.tekst;
    case 'biuro': return 'Ci klienci należą do kilku biur, a paczka jest dla jednego. Wybierz biuro.';
    case 'podsumowanie': {
      const ilu = krok.dane.wchodza.length;
      const zdanie = ilu > 0 ? `Paczka obejmie ${countLabel(ilu, KLIENTOW)}.` : 'Nikt z tych klientów nie może teraz wejść do paczki.';
      return krok.uwaga ? `${krok.uwaga} ${zdanie}` : zdanie;
    }
  }
}

function zdanieGotowej({ miesiac, wygasa, gotowych, wszystkich }: GotowaPaczka): string {
  const srodek = gotowych < wszystkich ? `Weszło ${gotowych} z ${wszystkich}, powody są w zestawieniu.` : `W środku: ${countLabel(gotowych, ['klient', 'klienci', 'klientów'])}.`;
  return `Paczka za ${monthLabel(miesiac)} jest gotowa, do pobrania do ${formatWarsawDateTime(wygasa)}. ${srodek}`;
}

function Podsumowanie({ dane: { wchodza, pominieci, bezDostepu } }: { dane: PodsumowaniePaczki }) {
  const ile = pominieci.reduce((razem, g) => razem + g.firmy.length, 0);
  return (
    <>
      {wchodza.length > 0 ? <p className="text-muted-foreground">{wchodza.join(', ')}</p> : null}
      {ile > 0 ? (
        <>
          <p className="font-medium">Paczka pominie {countLabel(ile, KLIENTOW)}:</p>
          <ul className="flex flex-col gap-2">
            {pominieci.map((g) => (
              <li key={g.powod}>
                <p>{`${g.powod} (${g.firmy.length})`}</p>
                <p className="text-muted-foreground">{g.firmy.join(', ')}</p>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {bezDostepu > 0 ? <p>{`Paczka nie obejmie ${countLabel(bezDostepu, KLIENTOW)}, do ${plural(bezDostepu, ['którego', 'których', 'których'])} nie masz już dostępu.`}</p> : null}
    </>
  );
}
