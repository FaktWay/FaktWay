import { etapy, stanKlienta, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel, plural } from '@/lib/i18n/plural';

type Firmy = readonly BiuroStanMiesiacaRow[];

const ile = (firmy: Firmy, stan: StanKlienta, trwa: boolean) => firmy.filter((f) => stanKlienta(f, trwa) === stan).length;

/** Każda firma w dokładnie jednej liczbie. Stany bez firm znikają, chyba że zdanie ma je pokazać także przy zerze. */
function liczbyStanow(firmy: Firmy, trwa: boolean, zawsze: readonly StanKlienta[]): string {
  const opisy: readonly [StanKlienta, (n: number) => string][] = [
    ['gotowy', (n) => countLabel(n, ['gotowa', 'gotowe', 'gotowych'])],
    ['trwa', (n) => `${n} bez otwartych spraw`],
    ['zatwierdzony', (n) => countLabel(n, ['zatwierdzona', 'zatwierdzone', 'zatwierdzonych'])],
    ['czeka', (n) => `${countLabel(n, ['czeka', 'czekają', 'czeka'])} na odpowiedź`],
    ['do_decyzji', (n) => `${n} do Twojej decyzji`],
    ['brak_dokumentow', (n) => `${n} z brakiem dokumentów`],
    ['bez_ksef', (n) => `${n} bez połączenia z KSeF`],
  ];
  return opisy
    .map(([stan, opis]) => ({ stan, opis, n: ile(firmy, stan, trwa) }))
    .filter(({ stan, n }) => n > 0 || zawsze.includes(stan))
    .map(({ opis, n }) => opis(n))
    .join(', ');
}

function zdanieDzialalnosci(firmy: Firmy, trwa: boolean): string {
  const ileFirm = countLabel(firmy.length, ['działalność', 'działalności', 'działalności']);
  return `${ileFirm}: ${liczbyStanow(firmy, trwa, [trwa ? 'trwa' : 'gotowy', 'czeka', 'do_decyzji'])}`;
}

/**
 * Najpierw komplet dokumentów: to fakt, a nie stan, bo spółka z kompletem też może
 * czekać na odpowiedź. Gdy są inne sprawy, po średniku stoi podział wszystkich spółek na stany.
 */
function zdanieSpolek(firmy: Firmy, trwa: boolean): string {
  const komplet = firmy.filter((f) => etapy(f).dokumenty === 'zrobione').length;
  const brak = `${firmy.length === 1 ? 'nie ma' : 'żadna nie ma'} jeszcze kompletu dokumentów`;
  const dokumenty = komplet === 0 ? brak : `${komplet} ${plural(komplet, ['ma', 'mają', 'ma'])} komplet dokumentów`;
  const inneSprawy = ile(firmy, trwa ? 'trwa' : 'gotowy', trwa) + ile(firmy, 'brak_dokumentow', trwa) < firmy.length;
  return `${countLabel(firmy.length, ['spółka', 'spółki', 'spółek'])}: ${dokumenty}${inneSprawy ? `; ${liczbyStanow(firmy, trwa, [])}` : ''}`;
}

/** Po jednym zdaniu na rodzaj klienta; rodzaju, którego biuro nie prowadzi, nie ma. */
export function DzisPodsumowanie({ wiersze, trwa }: { wiersze: Firmy; trwa: boolean }) {
  const dzialalnosci = wiersze.filter((w) => w.rodzaj === 'dzialalnosc');
  const spolki = wiersze.filter((w) => w.rodzaj === 'spolka');
  return (
    <div data-podsumowanie className="flex flex-col gap-1 text-base font-medium">
      {dzialalnosci.length > 0 ? <p>{zdanieDzialalnosci(dzialalnosci, trwa)}</p> : null}
      {spolki.length > 0 ? <p>{zdanieSpolek(spolki, trwa)}</p> : null}
    </div>
  );
}
