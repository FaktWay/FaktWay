import { etapDokumentow, type StanFirmy } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { countLabel } from '@/lib/i18n/plural';

import { dzienSlownie } from '../../_components/dzien-slownie';

export const LICZYMY = 'Liczymy stan…';

/** Ile powodów stoi jeszcze na stronie klienta poza tym, który widać; bez nich pusty tekst. */
export const iJeszcze = (pozostale: number) => (pozostale > 0 ? ` I jeszcze ${countLabel(pozostale, ['powód', 'powody', 'powodów'])}.` : '');

/** Dokumenty spółki oznacza biuro, a bez KSeF ich brak ma też przyczynę. */
function brakiSpolki(w: BiuroStanMiesiacaRow): string {
  if (w.ksef_podlaczony) return 'Brakuje: kompletu dokumentów.';
  const ksef = w.ksef_certyfikat_wygasl_o === null ? 'połączenia z KSeF' : `ważnego certyfikatu KSeF (wygasł ${dzienSlownie(w.ksef_certyfikat_wygasl_o)})`;
  return `Brakuje: kompletu dokumentów, ${ksef}.`;
}

function zdanieStanu(w: BiuroStanMiesiacaRow, s: StanFirmy): string {
  switch (s.stan) {
    case 'czeka': {
      const pytania = `odpowiedzi na ${countLabel(s.pytania, ['pytanie', 'pytania', 'pytań'])}`;
      return `${s.zatwierdzony ? 'Miesiąc jest zatwierdzony, ale brakuje' : 'Brakuje'}: ${pytania}.${iJeszcze(s.pozostale)}`;
    }
    case 'do_ponownego':
      return `${s.powod}${iJeszcze(s.pozostale)}`;
    case 'do_decyzji':
      return `${s.zatwierdzony ? 'Miesiąc jest już zatwierdzony. ' : ''}${s.powod}${iJeszcze(s.pozostale)}`;
    case 'do_wyslania':
      return 'Miesiąc jest zatwierdzony, kwoty czekają na wysłanie.';
    case 'zatwierdzony':
      return 'Miesiąc jest zatwierdzony, kwoty są wysłane.';
    case 'brak_dokumentow':
      return brakiSpolki(w);
    case 'trwa':
      return s.bezDokumentow ? 'Miesiąc jeszcze trwa.' : 'Na razie niczego nie brakuje, miesiąc jeszcze trwa.';
    case 'gotowy':
      if (s.bezDokumentow) return 'Miesiąc czeka na zatwierdzenie.';
      return w.rodzaj === 'spolka' ? 'Niczego nie brakuje.' : 'Niczego nie brakuje, miesiąc czeka na zatwierdzenie.';
    case 'nieznany':
    case 'bez_ksef': // Daje go tylko dawna reguła z wierszy listy; znika razem z nią.
      return 'Nie udało się sprawdzić. Odśwież stronę za chwilę.';
  }
}

/** Kolumna „Czego brakuje” i wiersz na „Dziś”: to samo zdanie. `null`: stanu jeszcze nie policzono. */
export function czegoBrakuje(w: BiuroStanMiesiacaRow, s: StanFirmy | null): string {
  if (s === null) return LICZYMY;
  return `${s.bezDokumentow ? '0 dokumentów w tym miesiącu. ' : ''}${zdanieStanu(w, s)}`;
}

/** Dokumenty wiadomo od razu z listy firm, reszta etapów czeka na stan. */
export const etapyWiersza = (w: BiuroStanMiesiacaRow, s: StanFirmy | null, komplet: boolean) =>
  s?.etapy ?? { dokumenty: etapDokumentow(w.rodzaj, w.ksef_podlaczony, komplet) };
