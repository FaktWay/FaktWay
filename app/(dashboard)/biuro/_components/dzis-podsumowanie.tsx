import Link from 'next/link';

import { adresGotowych, type Widok } from '@/lib/biuro/adresy';
import type { StanNaLiscie, StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel, plural } from '@/lib/i18n/plural';

/** Wiersz listy firm z policzonym stanem. */
export type FirmaZeStanem = BiuroStanMiesiacaRow & { s: StanNaLiscie };
type Firmy = readonly FirmaZeStanem[];

const ile = (firmy: Firmy, stan: StanKlienta) => firmy.filter((f) => f.s.stan === stan).length;

/** Każda firma w dokładnie jednej liczbie. Stany bez firm znikają, chyba że zdanie ma je pokazać także przy zerze. */
function liczbyStanow(firmy: Firmy, zawsze: readonly StanKlienta[]): string[] {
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
    .map(({ opis, n }) => opis(n));
}

/** Liczba gotowych stoi zawsze pierwsza i otwiera ich listę (Z-173); przy zerze i w miesiącu, który trwa, jest samym tekstem. */
function ZdanieDzialalnosci({ firmy, miesiac, trwa, widok }: { firmy: Firmy; miesiac: string; trwa: boolean; widok: Widok | null }) {
  const [pierwsza, ...reszta] = liczbyStanow(firmy, [trwa ? 'trwa' : 'gotowy', 'czeka', 'do_decyzji']);
  return (
    <p>
      {countLabel(firmy.length, ['działalność', 'działalności', 'działalności'])}:{' '}
      {ile(firmy, 'gotowy') > 0 ? <Link href={adresGotowych(miesiac, widok)} prefetch={false} className="underline underline-offset-4">{pierwsza}</Link> : pierwsza}
      {`, ${reszta.join(', ')}`}
    </p>
  );
}

/**
 * Najpierw komplet dokumentów: to fakt, a nie stan, bo spółka z kompletem też może
 * czekać na odpowiedź. Gdy są inne sprawy, po średniku stoi podział wszystkich spółek na stany.
 */
function zdanieSpolek(firmy: Firmy, trwa: boolean): string {
  const komplet = firmy.filter((f) => f.s.komplet ?? f.dokumenty_komplet_o !== null).length;
  const brak = `${firmy.length === 1 ? 'nie ma' : 'żadna nie ma'} jeszcze kompletu dokumentów`;
  const dokumenty = komplet === 0 ? brak : `${komplet} ${plural(komplet, ['ma', 'mają', 'ma'])} komplet dokumentów`;
  const inneSprawy = ile(firmy, trwa ? 'trwa' : 'gotowy') + ile(firmy, 'brak_dokumentow') < firmy.length;
  return `${countLabel(firmy.length, ['spółka', 'spółki', 'spółek'])}: ${dokumenty}${inneSprawy ? `; ${liczbyStanow(firmy, []).join(', ')}` : ''}`;
}

/** Po jednym zdaniu na rodzaj klienta; rodzaju, którego biuro nie prowadzi, nie ma. */
export function DzisPodsumowanie({ firmy, miesiac, trwa, widok }: { firmy: Firmy; miesiac: string; trwa: boolean; widok: Widok | null }) {
  const dzialalnosci = firmy.filter((w) => w.rodzaj === 'dzialalnosc');
  const spolki = firmy.filter((w) => w.rodzaj === 'spolka');
  return (
    <div data-podsumowanie className="flex flex-col gap-1 text-base font-medium">
      {dzialalnosci.length > 0 ? <ZdanieDzialalnosci firmy={dzialalnosci} miesiac={miesiac} trwa={trwa} widok={widok} /> : null}
      {spolki.length > 0 ? <p>{zdanieSpolek(spolki, trwa)}</p> : null}
    </div>
  );
}
