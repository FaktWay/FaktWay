/**
 * Zdanie pod stanem połączenia z KSeF („Więcej”, „KSeF”). Bez React Native: czyta je
 * test strony (`tests/unit/mobile-ksef-opis.test.ts`), stąd importy względne.
 */
import type { UstawieniaOdpowiedz } from './api/kontrakt';
import { dataPelna } from './format';

/** Połączenie bez daty (firma pokazowa albo nieznana data certyfikatu) zostaje samym stanem, bez zdania. */
export function opisPolaczeniaKsef({ stan, certyfikatDo }: UstawieniaOdpowiedz['ksef']): string | undefined {
  if (stan === 'polaczono') return certyfikatDo ? `Certyfikat ważny do ${dataPelna(certyfikatDo)}` : undefined;
  if (stan === 'do_potwierdzenia') return 'Certyfikat wgrany, ale trzeba go potwierdzić ponownie';
  return 'Podłącz KSeF, aby móc wysyłać faktury';
}
