import type { ReactNode } from 'react';

import { Card, CardContent } from '@/components/ui/card';
import type { StatystykiBiura } from '@/lib/demo/tryb-danych';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { countLabel } from '@/lib/i18n/plural';

import { WykresSlupkowy } from './wykres-slupkowy';

const ileKlientow = (n: number) => countLabel(n, ['klient', 'klienci', 'klientów']);

function Sekcja({ id, tytul, opis, children }: { id: string; tytul: string; opis: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="min-w-0">
      <Card className="h-full">
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <h2 id={id} className="text-base font-medium">
              {tytul}
            </h2>
            <p className="text-muted-foreground text-sm">{opis}</p>
          </div>
          {children}
        </CardContent>
      </Card>
    </section>
  );
}

function Terminy({ terminy }: { terminy: StatystykiBiura['terminy'] }) {
  if (terminy === null) return <p className="text-sm">Kalendarz nie ma jeszcze dat na ten czas.</p>;
  if (terminy.length === 0) return <p className="text-sm">W najbliższych 14 dniach nie ma miesięcznych terminów ZUS, podatku dochodowego ani VAT.</p>;
  return (
    <ul data-terminy className="flex flex-col gap-3 text-sm">
      {terminy.map((t) => (
        <li key={`${t.data} ${t.nazwa}`} className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span>
            <span className="tabular-nums">{formatIsoDatePl(t.data)}</span> {t.nazwa}
          </span>
          <span className="text-muted-foreground tabular-nums">{ileKlientow(t.klienci)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Statystyki biura demo. Napis i dane są w jednym składniku, więc nie da się pokazać jednego bez drugiego. */
export function StatystykiPrzykladowe({ dane }: { dane: StatystykiBiura }) {
  const najwiecejNaEtapie = Math.max(...dane.etapy.map((e) => e.klienci));
  const najdluzej = Math.max(...dane.czas.map((c) => c.minutNaKlienta));

  return (
    <div className="flex flex-col gap-6">
      <div role="note" className="flex flex-col gap-1 bg-amber-500/15 p-4 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300">
        <p className="text-base font-semibold">Liczby przykładowe</p>
        <p className="text-sm">Pokazują, jak będzie wyglądał ten ekran po uruchomieniu pomiaru. Są takie same w każdym miesiącu.</p>
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Sekcja id="statystyki-etapy" tytul="Stan miesiąca" opis={`Razem ${ileKlientow(dane.klienci)}, każdy na jednym etapie.`}>
          <WykresSlupkowy
            tytulId="statystyki-etapy"
            slupki={dane.etapy.map((e) => ({ nazwa: e.nazwa, opis: ileKlientow(e.klienci), wartosc: e.klienci, pelny: najwiecejNaEtapie }))}
          />
        </Sekcja>
        <Sekcja
          id="statystyki-zespol"
          tytul="Praca zespołu"
          opis={`Zatwierdzone miesiące: ${dane.zatwierdzone} z ${dane.klienci}.`}
        >
          <WykresSlupkowy
            tytulId="statystyki-zespol"
            slupki={dane.zespol.map((p) => ({ nazwa: p.nazwa, opis: `${p.zatwierdzone} z ${p.klienci} zatwierdzonych`, wartosc: p.zatwierdzone, pelny: p.klienci }))}
          />
        </Sekcja>
        <Sekcja id="statystyki-czas" tytul="Czas na klienta" opis={`Średnio ${dane.sredniCzasMin} min na klienta w miesiącu.`}>
          <WykresSlupkowy
            tytulId="statystyki-czas"
            slupki={dane.czas.map((c) => ({
              nazwa: c.nazwa,
              opis: `${c.minutNaKlienta} min, ${ileKlientow(c.klienci)}`,
              wartosc: c.minutNaKlienta,
              pelny: najdluzej,
            }))}
          />
        </Sekcja>
        <Sekcja
          id="statystyki-terminy"
          tytul="Miesięczne terminy działalności, najbliższe 14 dni"
          opis="Daty są z kalendarza, a liczba klientów jest przykładowa."
        >
          <Terminy terminy={dane.terminy} />
        </Sekcja>
      </div>
    </div>
  );
}
