import Link from 'next/link';

import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { Alert, AlertDescription } from '@/components/ui/alert';
import type { PojazdBiura } from '@/lib/biuro/pojazdy-z-ue';
import { PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';
import { formatIsoDatePl } from '@/lib/format/iso-date';

/**
 * Samochody z innego kraju UE, które czekają na biuro (Z-093, R-0095-v7). Stoją
 * nad listą (wyżej jest tylko miniony termin składek, Z-146) i nie zależą od
 * wybranego miesiąca: „Dziś” pokazuje domyślnie poprzedni miesiąc, a część
 * terminów mija wcześniej. Załatwia się je przy koszcie.
 */
export function DzisPojazdy({ pojazdy, filtry }: { pojazdy: readonly PojazdBiura[] | null; filtry: string }) {
  if (pojazdy === null) {
    return (
      <Alert variant="destructive">
        <AlertDescription>
          Nie udało się sprawdzić, czy któryś klient kupił samochód z innego kraju UE. Odśwież stronę.
        </AlertDescription>
      </Alert>
    );
  }
  if (pojazdy.length === 0) return null;
  return (
    <section aria-labelledby="dzis-pojazdy" className="flex flex-col gap-2">
      <h2 id="dzis-pojazdy" className="text-sm font-medium">
        Samochody z innego kraju UE <span className="text-muted-foreground font-normal">({pojazdy.length})</span>
      </h2>
      <ul className="divide-y rounded-lg border">
        {pojazdy.map((p) => (
          <li key={p.expense_id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-col gap-0.5">
              <Link
                href={`/biuro/klient/${p.tenant_id}?${PARAMETR_MIESIACA}=${p.data.slice(0, 7)}${filtry}`}
                prefetch={false}
                className="text-sm font-medium break-words underline-offset-4 hover:underline"
              >
                {p.nazwa}
              </Link>
              <p className="text-muted-foreground text-sm [overflow-wrap:anywhere]">
                Samochód z innego kraju UE, dokument {p.dokument?.trim() || 'bez numeru'} z {formatIsoDatePl(p.data)}. Część
                terminów to tylko 14 dni.
              </p>
            </div>
            <OtworzFirme
              organizationId={p.tenant_id}
              nazwa={p.nazwa}
              cel={`/expenses/${p.expense_id}`}
              tekst="Otwórz koszt"
              etykieta={`Otwórz koszt za samochód: ${p.nazwa}`}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
