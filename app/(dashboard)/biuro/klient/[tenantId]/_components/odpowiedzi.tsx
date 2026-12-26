'use client';

import { useEffect, useRef, useState } from 'react';
import { unstable_isUnrecognizedActionError, useRouter } from 'next/navigation';

import { dzienSlownie } from '@/app/(dashboard)/biuro/_components/dzien-slownie';
import { odpowiedziKlientaAction } from '@/app/actions/biuro-odpowiedzi';
import { Alert, AlertDescription } from '@/components/ui/alert';
import type { OdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { monthLabel } from '@/lib/expenses/month';
import { formatWarsawDateTime } from '@/lib/format/warsaw-date';
import { ODPOWIEDZI_POLL, startPollLoop } from '@/lib/polling/poll-loop';

import { PrzyciskPonow } from '../../../_components/dzis-odswiezanie';

/** Tyle nieudanych pytań z rzędu daje komunikat; pojedyncze to zwykle chwilowy brak sieci. */
const NIEUDANE_DO_KOMUNIKATU = 3;

/**
 * Pytania, które czekają na klienta, i jego odpowiedzi. Otwarta strona pyta o nie sama,
 * tylko na widocznej karcie przeglądarki. Zmiana odświeża też resztę strony, bo wyjątki
 * i lista kontrolna liczą te same pytania.
 */
export function Odpowiedzi({ tenantId, miesiac, poczatkowe }: {
  tenantId: string;
  miesiac: string;
  /** `null`: odczyt na serwerze się nie udał. */
  poczatkowe: OdpowiedziKlienta | null;
}) {
  const router = useRouter();
  const [dane, setDane] = useState(poczatkowe);
  const [zeStrony, setZeStrony] = useState(poczatkowe);
  const [nieaktualne, setNieaktualne] = useState(false);
  if (zeStrony !== poczatkowe) {
    setZeStrony(poczatkowe);
    // Nieudany odczyt przy odświeżeniu strony nie zabiera listy, która już jest na ekranie.
    if (poczatkowe) {
      setDane(poczatkowe);
      setNieaktualne(false);
    }
  }
  const pokazane = useRef(dane);
  useEffect(() => {
    pokazane.current = dane;
  });

  useEffect(() => {
    let aktywne = true;
    let nieudane = 0;
    const nieUdaloSie = () => {
      nieudane += 1;
      if (nieudane >= NIEUDANE_DO_KOMUNIKATU) setNieaktualne(true);
    };
    const stop: () => void = startPollLoop({
      schedule: ODPOWIEDZI_POLL,
      poll: async () => {
        try {
          const wynik = await odpowiedziKlientaAction({ tenantId, miesiac });
          if (!aktywne) return;
          if (!wynik.success) return nieUdaloSie();
          nieudane = 0;
          setNieaktualne(false);
          if (JSON.stringify(wynik.dane) === JSON.stringify(pokazane.current)) return;
          setDane(wynik.dane);
          router.refresh();
        } catch (blad) {
          if (!aktywne) return;
          if (!unstable_isUnrecognizedActionError(blad)) return nieUdaloSie();
          // Po nowym wdrożeniu serwer nie zna akcji z otwartej strony. „Spróbuj ponownie” wczyta ją od nowa.
          stop();
          setNieaktualne(true);
        }
      },
    });
    return () => {
      aktywne = false;
      stop();
    };
  }, [tenantId, miesiac, router]);

  return (
    <section aria-labelledby="odpowiedzi-klienta" className="flex flex-col gap-2">
      <h2 id="odpowiedzi-klienta" className="text-sm font-medium">Odpowiedzi klienta</h2>
      {dane === null || nieaktualne ? (
        <Alert>
          <AlertDescription className="text-foreground flex flex-col gap-3 text-sm">
            {dane === null
              ? 'Nie udało się odczytać pytań do klienta i jego odpowiedzi.'
              : 'Nie udało się sprawdzić, czy są nowe odpowiedzi. Lista może być nieaktualna.'}
            <PrzyciskPonow />
          </AlertDescription>
        </Alert>
      ) : null}
      {dane ? (
        <div className="bg-card divide-y border text-sm">
          <div aria-live="polite">
            {dane.odpowiedzi.length > 0 ? (
              <ul aria-labelledby="odpowiedzi-klienta" className="divide-y">
                {dane.odpowiedzi.map((o) => (
                  <li key={o.id} data-odpowiedz={o.id} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[1fr_1fr]">
                    <Pytanie {...o} />
                    <div className="min-w-0">
                      <p className="font-medium [overflow-wrap:anywhere]">{o.odpowiedz ?? (o.zBiura ? 'Odpowiedź jest zapisana, ale bez treści.' : 'Klient odpowiedział, ale treści odpowiedzi nie ma w zapisie.')}</p>
                      <p className="text-muted-foreground [overflow-wrap:anywhere]">{o.kto}, {formatWarsawDateTime(o.kiedy)}{o.zBiura ? ', odpowiedziała osoba z biura' : null}</p>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground px-4 py-3">
                Od {dzienSlownie(`${miesiac}-01T12:00:00Z`)} nie ma żadnej odpowiedzi klienta.
              </p>
            )}
          </div>
          <div className="flex flex-col">
            <h3 id="pytania-czekaja" className="px-4 pt-3 font-medium">
              Czekają na klienta <span className="text-muted-foreground font-normal">({dane.czekaja.length})</span>
            </h3>
            {dane.czekaja.length > 0 ? (
              <ul aria-labelledby="pytania-czekaja" className="divide-y">
                {dane.czekaja.map((p) => (
                  <li key={p.id} data-czeka={p.id} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[1fr_1fr]">
                    <Pytanie {...p} />
                    <div className="min-w-0">
                      <p>Czeka od {dzienSlownie(p.od)}</p>
                      {p.zamykaKomplet ? (
                        <p className="text-muted-foreground">
                          Klient nie odpowiada? Na liście klientów wybierz {monthLabel(p.miesiac)} i kliknij „Dokumenty kompletne”. To zamknie pytanie.
                        </p>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground px-4 py-3">Żadne pytanie nie czeka na odpowiedź.</p>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function Pytanie({ pytanie, szczegoly, miesiac }: { pytanie: string; szczegoly: string | null; miesiac: string }) {
  return (
    <div className="min-w-0">
      <p className="[overflow-wrap:anywhere]">{pytanie}</p>
      {szczegoly ? <p className="[overflow-wrap:anywhere]">{szczegoly}</p> : null}
      <p className="text-muted-foreground">{monthLabel(miesiac)}</p>
    </div>
  );
}
