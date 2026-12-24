import { Alert, AlertDescription } from '@/components/ui/alert';
import type { DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';

import { dzienSlownie } from '../../../_components/dzien-slownie';

/** Ostrzeżenie o wygasłym certyfikacie KSeF. Błąd odczytu też je daje: brak daty z awarii to nie ważny certyfikat. */
export function Certyfikat({ firma }: { firma: DaneKlienta['firma'] }) {
  if (firma.ok && firma.dane.certyfikatWygaslO === null) return null;
  return (
    <Alert data-certyfikat>
      <AlertDescription className="text-foreground text-sm">
        {firma.ok
          ? `Od ${dzienSlownie(firma.dane.certyfikatWygaslO!)} faktury z KSeF nie spływają, bo tego dnia wygasł certyfikat klienta. ` +
            'Ten miesiąc może być przez to niepełny. Nowy certyfikat wgrywa właściciel firmy.'
          : `${firma.komunikat} Nie wiemy, czy certyfikat KSeF klienta jest ważny, więc miesiąc może być niepełny. Odśwież stronę.`}
      </AlertDescription>
    </Alert>
  );
}
