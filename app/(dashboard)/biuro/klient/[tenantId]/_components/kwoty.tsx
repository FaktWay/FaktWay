import { kwotyKlienta, type PozycjaKlienta } from '@/lib/biuro/kwoty-miesiaca';
import type { DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { NAZWY_SKLADEK } from '@/lib/biuro/zatwierdzenie';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';

const NAZWY: Readonly<Record<PozycjaKlienta['rodzaj'], string>> = {
  ...NAZWY_SKLADEK,
  podatek_dochodowy: 'Podatek dochodowy',
  vat: 'VAT',
};

/**
 * Kwoty działalności. Pozycje układa `kwotyKlienta`, więc kwota podatku dochodowego
 * i VAT tu nie dochodzi. Błąd odczytu to powód przy obu składkach, nie pusta sekcja.
 */
export function Kwoty({ wyliczenie }: { wyliczenie: DaneKlienta['wyliczenie'] }) {
  // `null` jest tylko u spółki, a jej strona tej sekcji nie ma.
  if (wyliczenie.ok && wyliczenie.dane === null) return null;
  const pozycje = kwotyKlienta(
    wyliczenie.ok ? wyliczenie.dane! : { ok: false, braki: [wyliczenie.komunikat], rozliczenia: [], zaplatyReczne: [] },
  );
  return (
    <section aria-labelledby="kwoty" className="flex flex-col gap-2">
      <h2 id="kwoty" className="text-sm font-medium">Kwoty</h2>
      <ul aria-labelledby="kwoty" className="bg-card divide-y border text-sm">
        {pozycje.map((p) => (
          <li key={p.rodzaj} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[11rem_1fr]">
            <span className="font-medium">{NAZWY[p.rodzaj]}</span>
            <Tresc pozycja={p} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Tresc({ pozycja: p }: { pozycja: PozycjaKlienta }) {
  if (p.stan === 'liczy_program') return <span className="text-muted-foreground">{p.tekst}</span>;
  if (p.stan === 'brak') return <span>Brak kwoty. {p.powod}</span>;
  return (
    <div className="flex flex-col gap-1">
      <p>
        <span className="font-medium tabular-nums">{formatPlnPlain(p.kwotaGr / 100)}</span>, termin {formatIsoDatePl(p.termin)}
      </p>
      {p.uwaga ? <p className="text-muted-foreground">{p.uwaga}</p> : null}
    </div>
  );
}
