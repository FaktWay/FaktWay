import { najblizszyTermin, opisTerminu, type NajblizszyTermin } from '@/lib/dashboard/moi-klienci';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';

const ILE_TERMINOW = 2;

/** Kolejne dni terminów od `dzis` (dzień terminu też się liczy); bez danych kalendarza lista jest krótsza. */
function najblizszeTerminy(dzis: string): NajblizszyTermin[] {
  const wynik: NajblizszyTermin[] = [];
  let od: string | null = dzis;
  while (od !== null && wynik.length < ILE_TERMINOW) {
    const termin = najblizszyTermin(od, { vat: true });
    if (!termin) break;
    wynik.push(termin);
    od = addDaysToIsoDate(termin.data, 1);
  }
  return wynik;
}

/**
 * Terminy działalności: spółka z o.o. płaci ZUS innego dnia, a kalendarz zna tylko
 * terminy działalności. Sama data i nazwa: ekran nie wie, którego klienta termin dotyczy ani czy już zapłacone.
 */
export function DzisTerminy({ dzis }: { dzis: string }) {
  const terminy = najblizszeTerminy(dzis);
  if (terminy.length === 0) return null;
  return (
    <section aria-labelledby="dzis-terminy" className="flex flex-col gap-2">
      <h2 id="dzis-terminy" className="text-sm font-medium">
        Najbliższe terminy działalności
      </h2>
      <ul className="flex flex-col gap-1 text-sm">
        {terminy.map((t) => (
          <li key={t.data} className="flex gap-3">
            <span className="tabular-nums">{formatIsoDatePl(t.data)}</span>
            <span className="text-muted-foreground">{opisTerminu(t.rodzaje)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
