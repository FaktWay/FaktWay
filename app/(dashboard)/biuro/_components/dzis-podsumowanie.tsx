import { etapy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel, plural } from '@/lib/i18n/plural';

import { stanNaDzis } from './dzis-lista';

/** Zatwierdzony miesiąc też jest gotowy, a działalność nie ma stanu „brak dokumentów”, więc trzy liczby sumują się do wszystkich. */
function zdanieDzialalnosci(firmy: readonly BiuroStanMiesiacaRow[]): string {
  const stany = firmy.map(stanNaDzis);
  const czeka = stany.filter((s) => s === 'czeka').length;
  const decyzje = stany.filter((s) => s === 'do_decyzji').length;
  const gotowe = stany.filter((s) => s === 'gotowy' || s === 'zatwierdzony').length;
  const bezKsef = firmy.filter((f, i) => stany[i] === 'gotowy' && !f.ksef_podlaczony).length;
  return (
    `${countLabel(firmy.length, ['działalność', 'działalności', 'działalności'])}: ` +
    `${countLabel(gotowe, ['gotowa', 'gotowe', 'gotowych'])}${bezKsef > 0 ? ` (w tym ${bezKsef} bez KSeF)` : ''}, ` +
    `${countLabel(czeka, ['czeka', 'czekają', 'czeka'])} na odpowiedź, ` +
    `${decyzje} do Twojej decyzji`
  );
}

function zdanieSpolek(firmy: readonly BiuroStanMiesiacaRow[]): string {
  const komplet = firmy.filter((f) => etapy(f).dokumenty === 'zrobione').length;
  return (
    `${countLabel(firmy.length, ['spółka', 'spółki', 'spółek'])}: ` +
    `${komplet} ${plural(komplet, ['ma', 'mają', 'ma'])} komplet dokumentów`
  );
}

/** Po jednym zdaniu na rodzaj klienta; rodzaju, którego biuro nie prowadzi, nie ma. */
export function DzisPodsumowanie({ wiersze }: { wiersze: readonly BiuroStanMiesiacaRow[] }) {
  const dzialalnosci = wiersze.filter((w) => w.rodzaj === 'dzialalnosc');
  const spolki = wiersze.filter((w) => w.rodzaj === 'spolka');
  return (
    <div className="flex flex-col gap-1 text-base font-medium">
      {dzialalnosci.length > 0 ? <p>{zdanieDzialalnosci(dzialalnosci)}</p> : null}
      {spolki.length > 0 ? <p>{zdanieSpolek(spolki)}</p> : null}
    </div>
  );
}
