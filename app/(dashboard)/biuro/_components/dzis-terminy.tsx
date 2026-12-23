import { najblizszyTermin, opisTerminu, type NajblizszyTermin } from '@/lib/dashboard/moi-klienci';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { addDaysToIsoDate } from '@/lib/format/warsaw-date';

const ILE_TERMINOW = 2;

/** Stan miesiąca nie mówi, kto rozlicza VAT ani czy kwartalnie, więc nazwa mówi, kogo termin dotyczy. */
function nazwaTerminu({ rodzaje }: NajblizszyTermin): string {
  const bezVat = opisTerminu(rodzaje.filter((r) => r !== 'vatJpk'));
  const vat = rodzaje.includes('vatJpk') ? 'VAT i JPK_V7 klientów, którzy rozliczają VAT' : '';
  return [bezVat, vat].filter(Boolean).join('; ');
}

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
 * Terminy działalności: kalendarz (RP-TERM-01) opisuje ryczałt, PIT, ZUS i VAT
 * działalności, a terminów spółki nie zna. Sama data i nazwa: ekran nie wie, którego klienta termin dotyczy ani czy już zapłacone.
 */
export function DzisTerminy({ dzis }: { dzis: string }) {
  const terminy = najblizszeTerminy(dzis);
  if (terminy.length === 0) return null;
  return (
    <section aria-labelledby="dzis-terminy" className="flex flex-col gap-2 xl:w-80 xl:shrink-0">
      <h2 id="dzis-terminy" className="text-sm font-medium">
        Najbliższe terminy działalności
      </h2>
      <ul className="flex flex-col gap-1 text-sm">
        {terminy.map((t) => (
          <li key={t.data} className="flex gap-3">
            <span className="tabular-nums">{formatIsoDatePl(t.data)}</span>
            <span className="text-muted-foreground">{nazwaTerminu(t)}</span>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground text-xs">Daty z kalendarza. Nie każdy termin dotyczy każdego klienta.</p>
    </section>
  );
}
