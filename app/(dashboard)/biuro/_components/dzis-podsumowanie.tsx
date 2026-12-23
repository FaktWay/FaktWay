import { etapy, stanKlienta, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel, plural } from '@/lib/i18n/plural';

type Firmy = readonly BiuroStanMiesiacaRow[];

const ile = (firmy: Firmy, stan: StanKlienta) => firmy.filter((f) => stanKlienta(f) === stan).length;

const zdanieCzeka = (n: number) => `${countLabel(n, ['czeka', 'czekają', 'czeka'])} na odpowiedź`;
const zdanieDecyzji = (n: number) => `${n} do Twojej decyzji`;

/** Działalność nie ma stanu „brak dokumentów”, więc liczby w zdaniu sumują się do wszystkich. */
function zdanieDzialalnosci(firmy: Firmy): string {
  const zatwierdzone = ile(firmy, 'zatwierdzony');
  const bezKsef = ile(firmy, 'bez_ksef');
  const czesci = [
    countLabel(ile(firmy, 'gotowy'), ['gotowa', 'gotowe', 'gotowych']),
    zatwierdzone > 0 && countLabel(zatwierdzone, ['zatwierdzona', 'zatwierdzone', 'zatwierdzonych']),
    zdanieCzeka(ile(firmy, 'czeka')),
    zdanieDecyzji(ile(firmy, 'do_decyzji')),
    bezKsef > 0 && `${bezKsef} bez połączenia z KSeF`,
  ].filter((c) => c !== false);
  return `${countLabel(firmy.length, ['działalność', 'działalności', 'działalności'])}: ${czesci.join(', ')}`;
}

/** Komplet to fakt, a nie stan: spółka z kompletem też może czekać na odpowiedź, stąd średnik. */
function zdanieSpolek(firmy: Firmy): string {
  const komplet = firmy.filter((f) => etapy(f).dokumenty === 'zrobione').length;
  const brak = `${firmy.length === 1 ? 'nie ma' : 'żadna nie ma'} jeszcze kompletu dokumentów`;
  const dokumenty = komplet === 0 ? brak : `${komplet} ${plural(komplet, ['ma', 'mają', 'ma'])} komplet dokumentów`;
  const czeka = ile(firmy, 'czeka');
  const decyzje = ile(firmy, 'do_decyzji');
  const sprawy = [czeka > 0 && zdanieCzeka(czeka), decyzje > 0 && zdanieDecyzji(decyzje)].filter((c) => c !== false);
  return (
    `${countLabel(firmy.length, ['spółka', 'spółki', 'spółek'])}: ${dokumenty}` +
    (sprawy.length > 0 ? `; ${sprawy.join(', ')}` : '')
  );
}

/** Po jednym zdaniu na rodzaj klienta; rodzaju, którego biuro nie prowadzi, nie ma. */
export function DzisPodsumowanie({ wiersze }: { wiersze: Firmy }) {
  const dzialalnosci = wiersze.filter((w) => w.rodzaj === 'dzialalnosc');
  const spolki = wiersze.filter((w) => w.rodzaj === 'spolka');
  return (
    <div data-podsumowanie className="flex flex-col gap-1 text-base font-medium">
      {dzialalnosci.length > 0 ? <p>{zdanieDzialalnosci(dzialalnosci)}</p> : null}
      {spolki.length > 0 ? <p>{zdanieSpolek(spolki)}</p> : null}
    </div>
  );
}
