'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import {
  utworzKorekteRachunkuAction,
  zapiszSzkicRachunkuAction,
  zatwierdzRachunekAction,
  type WynikRachunkuAkcji,
} from '@/app/actions/kadry-rachunki';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { formatPlMoney } from '@/lib/format/pl';
import { zlotyNaGrosze } from '@/lib/kadry/kwoty-wejscie';
import type { Rachunek } from '@/lib/kadry/rachunek/typy';

export interface UmowaOpcja {
  id: string;
  etykieta: string;
}

export type TrybFormularza =
  | { rodzaj: 'nowy' }
  | { rodzaj: 'przelicz'; rachunekId: string }
  | { rodzaj: 'korekta'; korygowanyId: string };

export interface DomyslneWartosci {
  umowaId: string;
  dataWyplaty: string;
  dataPostawienia: string;
  przychod: string;
  wlasnyPracodawca: TakNie;
  chorobowe: TakNie;
  ulga: TakNie;
  podstawaInnego: string;
  minuty: string;
  przed: [string, string, string, string];
}

type TakNie = '' | 'tak' | 'nie';

const PUSTE: DomyslneWartosci = {
  umowaId: '',
  dataWyplaty: '',
  dataPostawienia: '',
  przychod: '',
  wlasnyPracodawca: '',
  chorobowe: '',
  ulga: '',
  podstawaInnego: '',
  minuty: '',
  przed: ['', '', '', ''],
};

const takNie = (v: TakNie): boolean | null => (v === '' ? null : v === 'tak');

function Pole({ id, etykieta, children, podpowiedz }: { id: string; etykieta: string; children: React.ReactNode; podpowiedz?: string }) {
  return (
    <div className='space-y-1.5'>
      <Label htmlFor={id}>{etykieta}</Label>
      {children}
      {podpowiedz ? <p className='text-xs text-muted-foreground'>{podpowiedz}</p> : null}
    </div>
  );
}

function WyborTakNie({ id, wartosc, onChange }: { id: string; wartosc: TakNie; onChange: (v: TakNie) => void }) {
  return (
    <select
      id={id}
      value={wartosc}
      onChange={(e) => onChange(e.target.value as TakNie)}
      className='h-9 w-full rounded-md border border-input bg-background px-3 text-sm'
    >
      <option value=''>Nie wiem, uzupełnię</option>
      <option value='tak'>Tak</option>
      <option value='nie'>Nie</option>
    </select>
  );
}

export function PodsumowanieRachunku({ rachunek }: { rachunek: Rachunek }) {
  const wiersze: Array<[string, number]> = [
    ['Przychód', rachunek.przychodGr],
    ['Składka emerytalna', rachunek.emerytalnaGr],
    ['Składka rentowa', rachunek.rentowaGr],
    ['Składka chorobowa', rachunek.chorobowaGr],
    ['Składka zdrowotna', rachunek.zdrowotnaGr],
    ['Koszty uzyskania przychodu', rachunek.kosztyGr],
    ['Podstawa zaliczki na podatek', rachunek.podstawaZaliczkiGr],
    ['Zaliczka na podatek', rachunek.zaliczkaGr],
    ['Do wypłaty (netto)', rachunek.nettoGr],
  ];
  return (
    <div className='space-y-2'>
      <dl className='grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm'>
        {wiersze.map(([nazwa, gr]) => (
          <div key={nazwa} className='contents'>
            <dt className='text-muted-foreground'>{nazwa}</dt>
            <dd className='text-right tabular-nums'>{formatPlMoney(gr / 100)} zł</dd>
          </div>
        ))}
      </dl>
      {rachunek.ostrzezenia.map((o) => (
        <p key={o.kod} className='text-sm text-amber-700 dark:text-amber-400'>
          {o.tekst}
        </p>
      ))}
    </div>
  );
}

export function RachunekFormularz({
  umowy,
  tryb,
  domyslne = PUSTE,
}: {
  umowy: UmowaOpcja[];
  tryb: TrybFormularza;
  domyslne?: DomyslneWartosci;
}) {
  const router = useRouter();
  const [w, setW] = useState<DomyslneWartosci>(domyslne);
  const [wynik, setWynik] = useState<WynikRachunkuAkcji | null>(null);
  const [zatwierdzony, setZatwierdzony] = useState(false);
  const [trwa, start] = useTransition();
  const ustaw = <K extends keyof DomyslneWartosci>(k: K, v: DomyslneWartosci[K]) => setW((s) => ({ ...s, [k]: v }));
  const umowaStala = tryb.rodzaj !== 'nowy';

  function zbierz() {
    const przychodGr = zlotyNaGrosze(w.przychod);
    const przed = w.przed.map(zlotyNaGrosze);
    const inna = w.podstawaInnego.trim() === '' ? null : zlotyNaGrosze(w.podstawaInnego);
    const minuty = w.minuty.trim() === '' ? null : Number(w.minuty);
    if (
      !w.umowaId ||
      !w.dataWyplaty ||
      przychodGr === null ||
      przed.some((p) => p === null) ||
      (w.podstawaInnego.trim() !== '' && inna === null) ||
      (minuty !== null && (!Number.isInteger(minuty) || minuty < 1))
    ) {
      return null;
    }
    return {
      umowaId: w.umowaId,
      dataWyplaty: w.dataWyplaty,
      dataPostawieniaDoDyspozycji: w.dataPostawienia || null,
      przychodGr,
      naRzeczWlasnegoPracodawcy: takNie(w.wlasnyPracodawca),
      chorobowe: takNie(w.chorobowe),
      ulgaDlaMlodych: takNie(w.ulga),
      podstawaInnegoTytuluGr: inna,
      minuty,
      dotychczasPrzed: {
        podstawaLimituSpolecznychGr: przed[0] as number,
        kosztyAutorskieGr: przed[1] as number,
        podstawaZaliczkiGr: przed[2] as number,
        przychodZwolnionyGr: przed[3] as number,
      },
    };
  }

  function zapisz() {
    const dane = zbierz();
    if (!dane) {
      setWynik({ success: false, error: 'Uzupełnij umowę, datę wypłaty, przychód i kwoty z początku roku. Kwoty wpisz w złotych, np. 1234,56.' });
      return;
    }
    setZatwierdzony(false);
    start(async () => {
      const r =
        tryb.rodzaj === 'korekta'
          ? await utworzKorekteRachunkuAction(tryb.korygowanyId, dane)
          : await zapiszSzkicRachunkuAction(tryb.rodzaj === 'przelicz' ? { ...dane, rachunekId: tryb.rachunekId } : dane);
      setWynik(r);
      if (r.success) router.refresh();
    });
  }

  function zatwierdz(id: string) {
    start(async () => {
      const r = await zatwierdzRachunekAction(id);
      setWynik(r);
      if (r.success) {
        setZatwierdzony(true);
        router.refresh();
      }
    });
  }

  return (
    <form
      className='space-y-4'
      onSubmit={(e) => {
        e.preventDefault();
        zapisz();
      }}
    >
      <div className='grid gap-3 sm:grid-cols-2'>
        <Pole id='umowa' etykieta='Umowa'>
          <select
            id='umowa'
            value={w.umowaId}
            disabled={umowaStala}
            onChange={(e) => ustaw('umowaId', e.target.value)}
            className='h-9 w-full rounded-md border border-input bg-background px-3 text-sm'
          >
            <option value=''>Wybierz umowę</option>
            {umowy.map((u) => (
              <option key={u.id} value={u.id}>
                {u.etykieta}
              </option>
            ))}
          </select>
        </Pole>
        <Pole id='przychod' etykieta='Kwota brutto z umowy (zł)'>
          <Input id='przychod' inputMode='decimal' value={w.przychod} onChange={(e) => ustaw('przychod', e.target.value)} />
        </Pole>
        <Pole id='data-wyplaty' etykieta='Data wypłaty'>
          <Input id='data-wyplaty' type='date' value={w.dataWyplaty} onChange={(e) => ustaw('dataWyplaty', e.target.value)} />
        </Pole>
        <Pole id='data-postawienia' etykieta='Data postawienia do dyspozycji (jeśli wcześniejsza)'>
          <Input id='data-postawienia' type='date' value={w.dataPostawienia} onChange={(e) => ustaw('dataPostawienia', e.target.value)} />
        </Pole>
        <Pole id='wlasny' etykieta='Umowa z własnym pracodawcą zleceniobiorcy'>
          <WyborTakNie id='wlasny' wartosc={w.wlasnyPracodawca} onChange={(v) => ustaw('wlasnyPracodawca', v)} />
        </Pole>
        <Pole id='chorobowe' etykieta='Dobrowolne ubezpieczenie chorobowe'>
          <WyborTakNie id='chorobowe' wartosc={w.chorobowe} onChange={(v) => ustaw('chorobowe', v)} />
        </Pole>
        <Pole id='ulga' etykieta='Oświadczenie o uldze dla młodych'>
          <WyborTakNie id='ulga' wartosc={w.ulga} onChange={(v) => ustaw('ulga', v)} />
        </Pole>
        <Pole id='inna-podstawa' etykieta='Podstawa składek z innego tytułu (zł)' podpowiedz='Tylko gdy w karcie osoby jest inny tytuł ubezpieczenia.'>
          <Input id='inna-podstawa' inputMode='decimal' value={w.podstawaInnego} onChange={(e) => ustaw('podstawaInnego', e.target.value)} />
        </Pole>
        <Pole id='minuty' etykieta='Czas pracy w minutach' podpowiedz='Opcjonalnie, do ostrzeżenia o stawce godzinowej.'>
          <Input id='minuty' inputMode='numeric' value={w.minuty} onChange={(e) => ustaw('minuty', e.target.value)} />
        </Pole>
      </div>

      <fieldset className='space-y-3 rounded-md border p-3'>
        <legend className='px-1 text-sm font-medium'>Od początku roku, sprzed rachunków w FaktWay</legend>
        <p className='text-xs text-muted-foreground'>
          Wpisz kwoty z wcześniejszych wypłat tej osoby w tym roku, jeśli były poza FaktWay. Gdy ich nie było, wpisz 0. Rachunki zatwierdzone w FaktWay doliczamy sami.
        </p>
        <div className='grid gap-3 sm:grid-cols-2'>
          {['Podstawa składek emerytalnej i rentowej (zł)', 'Koszty autorskie (zł)', 'Podstawa zaliczki na podatek (zł)', 'Przychód zwolniony z podatku (zł)'].map((nazwa, i) => (
            <Pole key={nazwa} id={`przed-${i}`} etykieta={nazwa}>
              <Input
                id={`przed-${i}`}
                inputMode='decimal'
                value={w.przed[i]}
                onChange={(e) => {
                  const kopia = [...w.przed] as DomyslneWartosci['przed'];
                  kopia[i] = e.target.value;
                  ustaw('przed', kopia);
                }}
              />
            </Pole>
          ))}
        </div>
      </fieldset>

      <Button type='submit' disabled={trwa}>
        {trwa ? 'Liczę…' : tryb.rodzaj === 'korekta' ? 'Przygotuj korektę' : tryb.rodzaj === 'przelicz' ? 'Przelicz szkic' : 'Policz i zapisz szkic'}
      </Button>

      {wynik && !wynik.success ? (
        <Alert variant='destructive'>
          <AlertTitle>Rachunku nie policzyliśmy</AlertTitle>
          <AlertDescription>{wynik.error}</AlertDescription>
        </Alert>
      ) : null}
      {wynik && wynik.success ? (
        <div className='space-y-3 rounded-md border p-3'>
          <p className='text-sm font-medium'>
            {zatwierdzony || wynik.juzZatwierdzony ? 'Rachunek zatwierdzony. Nie można go już zmienić, poprawia się go korektą.' : 'Szkic rachunku zapisany. Zatwierdzenie jest ostateczne.'}
          </p>
          <PodsumowanieRachunku rachunek={wynik.rachunek} />
          {!(zatwierdzony || wynik.juzZatwierdzony) ? (
            <Button type='button' variant='outline' disabled={trwa} onClick={() => zatwierdz(wynik.rachunekId)}>
              Zatwierdź rachunek
            </Button>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
