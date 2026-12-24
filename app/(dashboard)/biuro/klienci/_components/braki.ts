import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { etapy, stanKlienta } from '@/lib/biuro/stan-miesiaca';
import { countLabel } from '@/lib/i18n/plural';

import { dzienSlownie } from '../../_components/dzien-slownie';

/** Kolumna „Czego brakuje”: jedno zdanie ze wszystkimi brakami, także po zatwierdzeniu. */
export function czegoBrakuje(w: BiuroStanMiesiacaRow, trwa: boolean): string {
  const e = etapy(w);
  const braki = [
    e.pytania === 'otwarte' && `odpowiedzi na ${countLabel(w.pytania_otwarte, ['pytanie', 'pytania', 'pytań'])}`,
    e.przeglad === 'otwarte' && `opisu ${countLabel(w.koszty_do_opisania, ['kosztu', 'kosztów', 'kosztów'])}`,
    // Dokumenty działalności przychodzą z KSeF, więc brakuje jej połączenia albo certyfikatu, a nie kompletu.
    e.dokumenty === 'otwarte' && w.rodzaj === 'spolka' && 'kompletu dokumentów',
    // Po oznaczeniu kompletu biuro ma dokumenty inną drogą, więc KSeF niczego nie wstrzymuje.
    e.dokumenty === 'otwarte' &&
      !w.ksef_podlaczony &&
      (w.ksef_certyfikat_wygasl_o === null
        ? 'połączenia z KSeF'
        : `ważnego certyfikatu KSeF (wygasł ${dzienSlownie(w.ksef_certyfikat_wygasl_o)})`),
  ].filter((b) => b !== false);
  const zatwierdzony = e.zatwierdzenie === 'zrobione';

  if (braki.length === 0) {
    if (stanKlienta(w, trwa) === 'trwa') return 'Na razie niczego nie brakuje, miesiąc jeszcze trwa.';
    // Miesiąca spółki nikt nie zatwierdza (etapy()), więc na nic nie czeka.
    if (e.zatwierdzenie === undefined) return 'Niczego nie brakuje.';
    return `Niczego nie brakuje, miesiąc ${zatwierdzony ? 'jest zatwierdzony' : 'czeka na zatwierdzenie'}.`;
  }
  return `${zatwierdzony ? 'Miesiąc jest zatwierdzony, ale brakuje' : 'Brakuje'}: ${braki.join(', ')}.`;
}
