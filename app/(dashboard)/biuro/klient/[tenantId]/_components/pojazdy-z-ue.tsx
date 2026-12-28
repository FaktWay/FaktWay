import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { adresZPowrotem } from '@/lib/biuro/adresy';
import type { SprawaPojazdu } from '@/lib/biuro/pojazdy-z-ue-fakty';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { SPRAWY_BIURA, terminyPojazdu, ZDANIE_14_DNI, type Ustalenia } from '@/lib/ksiegowosc/pojazd-z-ue-terminy';

import { FaktyPojazduForm } from './fakty-pojazdu-form';
import { ZostawPrzyBledzie } from './zostaw-przy-bledzie';

function Terminy({ ustalenia }: { ustalenia: Ustalenia }) {
  if (ustalenia.grupa === null) {
    return (
      <div className="flex flex-col gap-2">
        <h4 className="font-medium">Terminy</h4>
        <p>{ZDANIE_14_DNI} Z zapisanych faktów program ich nie wyliczy, więc ustala je biuro.</p>
        <ul aria-label="Dlaczego nie ma terminów" className="text-muted-foreground list-disc pl-5">
          {ustalenia.przeszkody.map((p) => <li key={p}>{p}</li>)}
        </ul>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <h4 className="font-medium">Terminy</h4>
      <p className="text-muted-foreground">
        {ustalenia.nowy ? 'Samochód nowy' : 'Samochód używany'} w rozumieniu ustawy o VAT, obowiązek podatkowy{' '}
        {formatIsoDatePl(ustalenia.dzienObowiazku)}. Według zapisanych faktów.
      </p>
      <ul aria-label="Terminy" className="divide-y border">
        {ustalenia.terminy.map((t) => (
          <li key={t.co} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-2">
            <span>
              {t.co}
              {t.uwaga ? <span className="text-muted-foreground"> {t.uwaga}</span> : null}
            </span>
            <span className="font-medium">do {formatIsoDatePl(t.dzien)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface Props {
  tenantId: string;
  /** RRRR-MM: z nim koszt ma powrót do tej strony (`lib/biuro/powrot.ts`). */
  miesiac: string;
  filtry: string;
  nazwa: string;
}

/**
 * Samochody z innego kraju UE w „Miesiącu klienta” (Z-095, R-0095-v7): terminy z zapisanych faktów,
 * sprawy, których program nie rozstrzyga, i formularz faktów. Bez kwot.
 */
export function PojazdyZUe({ sprawy, ...firma }: Props & { sprawy: readonly SprawaPojazdu[] | null }) {
  const blad = sprawy === null && (
    <Alert variant="destructive">
      <AlertDescription>
        Nie udało się sprawdzić, czy w tym miesiącu jest samochód z innego kraju UE. {ZDANIE_14_DNI} Odśwież stronę.
      </AlertDescription>
    </Alert>
  );
  return <ZostawPrzyBledzie blad={blad}>{sprawy?.length ? <Sprawy {...firma} sprawy={sprawy} /> : null}</ZostawPrzyBledzie>;
}

function Sprawy({ tenantId, miesiac, filtry, nazwa, sprawy }: Props & { sprawy: readonly SprawaPojazdu[] }) {
  return (
    <section aria-labelledby="pojazdy-z-ue" className="flex flex-col gap-2">
      <h2 id="pojazdy-z-ue" className="text-sm font-medium">Samochód z innego kraju UE</h2>
      {sprawy.map((s) => (
        <article key={s.expenseId} aria-label={`Samochód, dokument ${s.dokument}`} className="bg-card flex flex-col gap-5 border px-4 py-4 text-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-60 flex-1">
              <h3 className="font-medium [overflow-wrap:anywhere]">Dokument {s.dokument} z {formatIsoDatePl(s.data)}</h3>
              <p className="text-muted-foreground">
                {s.stan === 'czeka' ? 'Sprawa czeka na rozliczenie. Zamyka się ją przy koszcie, a zapis faktów jej nie zamyka.' : 'Sprawa załatwiona.'}{' '}
                VAT i JPK_V7M z tym zakupem rozlicza się poza FaktWay, także po zapisaniu faktów.
              </p>
            </div>
            <OtworzFirme
              organizationId={tenantId}
              nazwa={nazwa}
              cel={adresZPowrotem(`/expenses/${s.expenseId}`, miesiac, filtry)}
              tekst="Otwórz koszt"
              etykieta={`Otwórz koszt za samochód: ${s.dokument}`}
            />
          </div>
          {s.fakty.faktura !== null && s.fakty.faktura !== s.data ? (
            <p>
              Dzień faktury w faktach ({formatIsoDatePl(s.fakty.faktura)}) jest inny niż data dokumentu przy koszcie ({formatIsoDatePl(s.data)}).
            </p>
          ) : null}
          <Terminy ustalenia={terminyPojazdu(s.fakty)} />
          <div className="flex flex-col gap-2">
            <h4 className="font-medium">Tego program nie rozstrzyga</h4>
            <ul aria-label="Sprawy dla biura" className="list-disc pl-5">
              {SPRAWY_BIURA.map(({ nazwa, zdanie }) => (
                <li key={nazwa}>
                  {nazwa}. <span className="text-muted-foreground">{zdanie}</span>
                </li>
              ))}
            </ul>
          </div>
          <FaktyPojazduForm tenantId={tenantId} expenseId={s.expenseId} fakty={s.fakty} zmienionoO={s.zmienionoO} />
        </article>
      ))}
    </section>
  );
}
