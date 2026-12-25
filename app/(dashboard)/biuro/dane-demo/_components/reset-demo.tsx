'use client';

import { RiLoader4Line } from '@remixicon/react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { stanResetuDemoAction, zresetujDaneDemoAction } from '@/app/actions/biuro-demo';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Field, FieldLabel } from '@/components/ui/field';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { MIESIAC_DEMO_DOMYSLNY } from '@/lib/biuro/dane-demo';
import { monthLabel } from '@/lib/expenses/month';
import { formatWarsawDateTime } from '@/lib/format/warsaw-date';
import type { StanResetu } from '@/lib/jobs/biuro-demo-reset';

const CO_ILE_MS = 3_000;

const BRAK_ODPOWIEDZI = 'Nie udało się sprawdzić stanu resetu. Spróbujemy jeszcze raz za chwilę.';
const BLAD_POLACZENIA = 'Nie wiadomo, czy reset się uruchomił. Sprawdź połączenie i stan poniżej.';

/** `poczatkowy: null`: serwer nie odczytał stanu, więc ekran pyta dalej sam. */
export function ResetDemo({ poczatkowy, miesiace }: { poczatkowy: StanResetu | null; miesiace: readonly string[] }) {
  const [stan, setStan] = useState<StanResetu>(poczatkowy ?? { stan: 'brak' });
  const [bladOdczytu, setBladOdczytu] = useState<string | null>(poczatkowy ? null : BRAK_ODPOWIEDZI);
  const [bladStartu, setBladStartu] = useState<string | null>(null);
  const [juzTrwal, setJuzTrwal] = useState(false);
  const [miesiac, setMiesiac] = useState(MIESIAC_DEMO_DOMYSLNY);
  const [otwarte, setOtwarte] = useState(false);
  const [wysylam, setWysylam] = useState(false);
  /** Rośnie po każdej odpowiedzi i planuje następne pytanie. */
  const [odpowiedzi, setOdpowiedzi] = useState(0);
  /** Zmienia się przy uruchomieniu resetu: odpowiedź na wcześniejsze pytanie jest już nieaktualna. */
  const uruchomienie = useRef(0);

  const trwa = stan.stan === 'trwa';
  // Także po błędzie: zadanie wznowione w trakcie pierwszego przebiegu ma chwilę „błąd”, a potem wynik tamtego.
  const pytaj = trwa || stan.stan === 'blad' || bladOdczytu !== null;

  const sprawdz = useCallback(async () => {
    const przy = uruchomienie.current;
    const wynik = await stanResetuDemoAction().catch(() => ({ success: false as const, error: BRAK_ODPOWIEDZI }));
    if (przy === uruchomienie.current) {
      if (wynik.success) {
        setStan(wynik.stan);
        // Reset jednak trwa, więc błąd uruchomienia jest nieaktualny. Skończony mógł być wcześniejszy, wtedy błąd zostaje.
        if (wynik.stan.stan === 'trwa') setBladStartu(null);
        else setJuzTrwal(false);
      }
      setBladOdczytu(wynik.success ? null : wynik.error);
    }
    setOdpowiedzi((n) => n + 1);
  }, []);

  // Pytanie od razu po wejściu: strona przywrócona przyciskiem „Wstecz” ma stan sprzed wyjścia.
  useEffect(() => {
    const zegar = setTimeout(() => void sprawdz(), 0);
    return () => clearTimeout(zegar);
  }, [sprawdz]);

  useEffect(() => {
    if (!pytaj) return;
    const zegar = setTimeout(() => void sprawdz(), CO_ILE_MS);
    return () => clearTimeout(zegar);
  }, [pytaj, odpowiedzi, sprawdz]);

  async function uruchom() {
    setOtwarte(false);
    setWysylam(true);
    setBladStartu(null);
    setJuzTrwal(false);
    uruchomienie.current += 1;
    const wynik = await zresetujDaneDemoAction(miesiac).catch(() => ({ success: false as const, error: BLAD_POLACZENIA }));
    uruchomienie.current += 1;
    if (wynik.success) {
      setStan(wynik.stan);
      setJuzTrwal(!wynik.dodano);
      setBladOdczytu(null);
    } else {
      setBladStartu(wynik.error);
      // Odpowiedź mogła zginąć po dodaniu zadania, więc o prawdziwy stan pytamy od razu.
      void sprawdz();
    }
    setOdpowiedzi((n) => n + 1);
    setWysylam(false);
  }

  const opcje = miesiace.map((value) => ({ value, label: monthLabel(value) }));

  return (
    <section aria-labelledby="reset-demo" className="flex max-w-xl flex-col gap-4 border p-4 sm:p-6">
      <div>
        <h2 id="reset-demo" className="text-lg font-semibold">Reset danych demo</h2>
        <p className="text-muted-foreground text-sm">
          Firmy, dokumenty i pytania wracają do stanu sprzed pokazu. Nazwa i logo biura zostają.
        </p>
      </div>

      <Field>
        <FieldLabel htmlFor="reset-demo-miesiac">Miesiąc demo</FieldLabel>
        <Select items={opcje} value={miesiac} onValueChange={(v) => { if (v) setMiesiac(v); }} disabled={trwa || wysylam}>
          <SelectTrigger id="reset-demo-miesiac" className="w-full max-lg:min-h-[44px] sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} className="p-1">
            <SelectGroup>
              {opcje.map((o) => (
                <SelectItem key={o.value} value={o.value} className="max-lg:min-h-[44px]">{o.label}</SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>

      <div>
        <Button type="button" variant="outline" disabled={trwa || wysylam} onClick={() => setOtwarte(true)} className="max-lg:min-h-[44px]">
          {trwa || wysylam ? <RiLoader4Line className="animate-spin" aria-hidden /> : null}
          {stan.stan === 'blad' ? 'Spróbuj ponownie' : 'Zresetuj dane demo'}
        </Button>
      </div>

      {bladStartu ? <p role="alert" className="text-destructive text-sm">{bladStartu}</p> : null}
      <div role="status" className="flex flex-col gap-1 text-sm">
        {trwa ? (
          <>
            {juzTrwal ? <p>Poprzedni reset jeszcze trwa, więc drugiego nie dodaliśmy.</p> : null}
            <p>{`Reset trwa od ${formatWarsawDateTime(stan.od)}. Możesz wyjść z tej strony, reset się dokończy.`}</p>
            <p className="text-muted-foreground">Gdy trwa dłużej niż 5 minut, sprawdź, czy działa worker.</p>
          </>
        ) : null}
        {stan.stan === 'gotowe' ? <p>{`Dane przywrócone ${formatWarsawDateTime(stan.o)}.`}</p> : null}
        {stan.stan === 'blad' ? (
          <>
            <p className="text-destructive">
              {`Reset nie udał się ${formatWarsawDateTime(stan.o)}. Części dokumentów może brakować, więc uruchom go jeszcze raz.`}
            </p>
            {/* Powód z dziennika zadań, już oczyszczony i skrócony; widzi go tylko właściciel biura demo, poza produkcją. */}
            <p className="text-muted-foreground">{`Powód: ${stan.powod}`}</p>
          </>
        ) : null}
        {bladOdczytu && bladOdczytu !== bladStartu ? <p className="text-muted-foreground">{bladOdczytu}</p> : null}
      </div>

      <AlertDialog open={otwarte} onOpenChange={setOtwarte}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Zresetować dane demo?</AlertDialogTitle>
            <AlertDialogDescription>
              {`Zatwierdzenia, wysłane kwoty i odpowiedzi z pokazu znikną, a firmy demo dostaną od nowa dokumenty za ${monthLabel(miesiac)}. Tego nie można cofnąć.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Anuluj</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void uruchom()}>Zresetuj</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
