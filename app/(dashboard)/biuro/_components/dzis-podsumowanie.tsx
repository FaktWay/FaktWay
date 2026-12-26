import { Fragment, type ReactNode } from 'react';
import Link from 'next/link';

import { adresGotowych } from '@/lib/biuro/adresy';
import type { StanNaLiscie, StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel, plural } from '@/lib/i18n/plural';

/** Wiersz listy firm z policzonym stanem. */
export type FirmaZeStanem = BiuroStanMiesiacaRow & { s: StanNaLiscie };
type Firmy = readonly FirmaZeStanem[];

const ile = (firmy: Firmy, stan: StanKlienta) => firmy.filter((f) => f.s.stan === stan).length;

/**
 * Każda firma w dokładnie jednej liczbie. Stany bez firm znikają, chyba że zdanie ma je pokazać także przy zerze.
 * `gotowe` to adres listy, do której prowadzi liczba gotowych.
 */
function liczbyStanow(firmy: Firmy, zawsze: readonly StanKlienta[], gotowe?: string): ReactNode {
  const opisy: readonly [StanKlienta, (n: number) => string][] = [
    ['gotowy', (n) => countLabel(n, ['gotowa', 'gotowe', 'gotowych'])],
    ['trwa', (n) => `${n} bez otwartych spraw`],
    ['zatwierdzony', (n) => countLabel(n, ['zatwierdzona', 'zatwierdzone', 'zatwierdzonych'])],
    ['do_wyslania', (n) => `${n} do wysłania`],
    ['czeka', (n) => `${countLabel(n, ['czeka', 'czekają', 'czeka'])} na odpowiedź`],
    ['do_ponownego', (n) => `${n} do ponownego zatwierdzenia`],
    ['do_decyzji', (n) => `${n} do Twojej decyzji`],
    ['brak_dokumentow', (n) => `${n} z brakiem dokumentów`],
    ['nieznany', (n) => `${n} bez sprawdzonego stanu`],
  ];
  return opisy
    .map(([stan, opis]) => ({ stan, opis, n: ile(firmy, stan) }))
    .filter(({ stan, n }) => n > 0 || zawsze.includes(stan))
    .map(({ stan, opis, n }, i) => (
      <Fragment key={stan}>
        {i > 0 ? ', ' : ''}
        {gotowe && stan === 'gotowy' && n > 0 ? <Link href={gotowe} prefetch={false} className="underline underline-offset-4">{opis(n)}</Link> : opis(n)}
      </Fragment>
    ));
}

/** Liczba gotowych otwiera ich listę (Z-173). W miesiącu, który trwa, nikt nie jest gotowy. */
function ZdanieDzialalnosci({ firmy, miesiac, trwa }: { firmy: Firmy; miesiac: string; trwa: boolean }) {
  return (
    <p>
      {countLabel(firmy.length, ['działalność', 'działalności', 'działalności'])}:{' '}
      {liczbyStanow(firmy, [trwa ? 'trwa' : 'gotowy', 'czeka', 'do_decyzji'], trwa ? undefined : adresGotowych(miesiac))}
    </p>
  );
}

/**
 * Najpierw komplet dokumentów: to fakt, a nie stan, bo spółka z kompletem też może
 * czekać na odpowiedź. Gdy są inne sprawy, po średniku stoi podział wszystkich spółek na stany.
 */
function ZdanieSpolek({ firmy, trwa }: { firmy: Firmy; trwa: boolean }) {
  const komplet = firmy.filter((f) => f.s.komplet ?? f.dokumenty_komplet_o !== null).length;
  const brak = `${firmy.length === 1 ? 'nie ma' : 'żadna nie ma'} jeszcze kompletu dokumentów`;
  const dokumenty = komplet === 0 ? brak : `${komplet} ${plural(komplet, ['ma', 'mają', 'ma'])} komplet dokumentów`;
  const inneSprawy = ile(firmy, trwa ? 'trwa' : 'gotowy') + ile(firmy, 'brak_dokumentow') < firmy.length;
  return (
    <p>
      {countLabel(firmy.length, ['spółka', 'spółki', 'spółek'])}: {dokumenty}
      {inneSprawy ? <>; {liczbyStanow(firmy, [])}</> : null}
    </p>
  );
}

/** Po jednym zdaniu na rodzaj klienta; rodzaju, którego biuro nie prowadzi, nie ma. */
export function DzisPodsumowanie({ firmy, miesiac, trwa }: { firmy: Firmy; miesiac: string; trwa: boolean }) {
  const dzialalnosci = firmy.filter((w) => w.rodzaj === 'dzialalnosc');
  const spolki = firmy.filter((w) => w.rodzaj === 'spolka');
  return (
    <div data-podsumowanie className="flex flex-col gap-1 text-base font-medium">
      {dzialalnosci.length > 0 ? <ZdanieDzialalnosci firmy={dzialalnosci} miesiac={miesiac} trwa={trwa} /> : null}
      {spolki.length > 0 ? <ZdanieSpolek firmy={spolki} trwa={trwa} /> : null}
    </div>
  );
}
