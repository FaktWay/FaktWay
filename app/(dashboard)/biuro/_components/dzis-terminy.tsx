import type { ReactNode } from 'react';
import Link from 'next/link';

import { PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';
import { opisTerminu } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { terminDla, type RodzajTerminu } from '@/lib/ksiegowosc/kalendarz';

import type { FirmaZeStanem } from './dzis-podsumowanie';

const RODZAJE: readonly RodzajTerminu[] = ['zus', 'ryczalt', 'zaliczkaPit', 'vatJpk'];

/** Ten sam dzień co na stronie klienta (`terminDla`). `null`: kalendarz nie zna terminów tego miesiąca. */
function dzienTerminu(rodzaj: RodzajTerminu, miesiac: string): string | null {
  return terminDla({ rodzaj, rok: Number(miesiac.slice(0, 4)), miesiac: Number(miesiac.slice(5, 7)) })?.faktyczny ?? null;
}

/** Dni terminów miesiąca od najwcześniejszego, każdy z rozliczeniami, które wtedy wypadają. */
function terminyMiesiaca(miesiac: string): { data: string; rodzaje: RodzajTerminu[] }[] {
  const dni = new Map<string, RodzajTerminu[]>();
  for (const rodzaj of RODZAJE) {
    const data = dzienTerminu(rodzaj, miesiac);
    if (data !== null) dni.set(data, [...(dni.get(data) ?? []), rodzaj]);
  }
  return [...dni].map(([data, rodzaje]) => ({ data, rodzaje })).sort((a, b) => a.data.localeCompare(b.data));
}

/** Stan miesiąca nie mówi, kto rozlicza VAT ani czy kwartalnie, więc nazwa mówi, kogo termin dotyczy. */
function nazwaTerminu(rodzaje: readonly RodzajTerminu[]): string {
  const bezVat = opisTerminu(rodzaje.filter((r) => r !== 'vatJpk'));
  const vat = rodzaje.includes('vatJpk') ? 'VAT i JPK_V7 klientów, którzy rozliczają VAT' : '';
  return [bezVat, vat].filter(Boolean).join('; ');
}

/** Dzień, w którym minął termin składek za miesiąc; `null`, dopóki trwa (także w dniu terminu). */
export function minionyTerminSkladek(miesiac: string, dzis: string): string | null {
  const dzien = dzienTerminu('zus', miesiac);
  return dzien !== null && dzien < dzis ? dzien : null;
}

/**
 * „12 z 45 bez wysłanych kwot” z etapu „Kwoty”, tego samego, który ma tablica, więc kwoty do ponownego zatwierdzenia też się liczą.
 * Bez spółek: im kwot się nie wysyła. Firma z nieznanymi etapami ma osobną liczbę i inne słowa niż
 * „bez sprawdzonego stanu” w podsumowaniu, bo może mieć stan „Czeka na klienta”. `null`: wszyscy mają kwoty.
 */
function ileBezKwot(firmy: readonly FirmaZeStanem[]): string | null {
  const dzialalnosci = firmy.filter((f) => f.rodzaj === 'dzialalnosc');
  const nieznane = dzialalnosci.filter((f) => f.s.etapy === null).length;
  const bez = dzialalnosci.filter((f) => f.s.etapy !== null && f.s.etapy.kwoty !== 'zrobione').length;
  const zIlu = `z ${dzialalnosci.length}`;
  if (bez === 0) return nieznane === 0 ? null : `${nieznane} ${zIlu} nie udało się sprawdzić`;
  return `${bez} ${zIlu} bez wysłanych kwot${nieznane === 0 ? '' : `, ${nieznane} nie udało się sprawdzić`}`;
}

/** Przed terminem: zdanie przy terminie składek. */
export function KwotyPrzyTerminie({ firmy }: { firmy: readonly FirmaZeStanem[] }) {
  const zdanie = ileBezKwot(firmy);
  return zdanie === null ? null : <span>{zdanie}</span>;
}

/** Po terminie: pierwsze zdanie ekranu, z linkiem na tablicę klientów za ten sam miesiąc, na te same działalności, które liczy. */
export function KwotyPoTerminie({ firmy, miesiac, termin, filtry }: { firmy: readonly FirmaZeStanem[]; miesiac: string; termin: string; filtry: string }) {
  const zdanie = ileBezKwot(firmy);
  if (zdanie === null) return null;
  return (
    <p data-po-terminie className="text-base font-medium">
      Termin składek za {monthLabel(miesiac)} minął {formatIsoDatePl(termin)}.{' '}
      <Link href={`/biuro/klienci?${PARAMETR_MIESIACA}=${miesiac}&rodzaj=dzialalnosc${filtry}`} prefetch={false} className="underline underline-offset-4">
        Działalności: {zdanie}
      </Link>
      .
    </p>
  );
}

/**
 * Terminy działalności za miesiąc z ekranu: kalendarz (RP-TERM-01) opisuje ryczałt, PIT, ZUS i VAT działalności, a terminów
 * spółki nie zna. Miniony termin zostaje. `kwoty` to zdanie przy terminie składek; po terminie stoi ono na górze ekranu.
 */
export function DzisTerminy({ miesiac, dzis, kwoty }: { miesiac: string; dzis: string; kwoty: ReactNode }) {
  const terminy = terminyMiesiaca(miesiac);
  if (terminy.length === 0) return null;
  return (
    <section aria-labelledby="dzis-terminy" className="flex flex-col gap-2 xl:w-80 xl:shrink-0">
      <h2 id="dzis-terminy" className="text-sm font-medium">
        Terminy działalności za {monthLabel(miesiac)}
      </h2>
      <ul className="flex flex-col gap-1 text-sm">
        {terminy.map(({ data, rodzaje }) => (
          <li key={data} className="flex gap-3">
            <span className="tabular-nums">{formatIsoDatePl(data)}</span>
            <span className="flex min-w-0 flex-col">
              <span className="text-muted-foreground">{nazwaTerminu(rodzaje)}</span>
              {data < dzis ? <span>Termin minął.</span> : rodzaje.includes('zus') ? kwoty : null}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground text-xs">Daty z kalendarza. Nie każdy termin dotyczy każdego klienta.</p>
    </section>
  );
}
