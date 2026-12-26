import { zmianaKwoty, type SkladkaOdBiura as Skladka, type WyslaneKwoty } from '@/lib/biuro/kwoty-klienta';
import { formatIsoDatePl, formatTimestampDatePl } from '@/lib/format/iso-date';
import { formatPlMoney } from '@/lib/format/pl';
import type { Rozliczenie } from '@/lib/ksiegowosc/ten-miesiac-dane';

/** Zapłata, którą klient sam zapisał na stronie (K7.2): aplikacja jej nie zna, a bez niej strona kazałaby zapłacić drugi raz. */
export type ZapisanaZaplata = Pick<Rozliczenie, 'kwotaGr' | 'zaplaconeO'>;

const zl = (gr: number) => `${formatPlMoney(gr / 100)} zł`;

/** Stan zapłaty; po zmianie zapłaconej kwoty termin nie straszy, bo o resztę klient pyta biuro (`zmianaKwoty`). */
function stanZaplaty(s: Skladka, dzis: string, poZaplacie: boolean, zapisana?: ZapisanaZaplata): string {
  if (s.zaplaconoO !== null) return `Zapłacone ${formatTimestampDatePl(s.zaplaconoO)}.`;
  const poTerminie = !poZaplacie && s.termin < dzis;
  if (zapisana) {
    const zapis = `W „Zapłaty spoza wyliczenia” zapisano zapłatę tej składki: ${zl(zapisana.kwotaGr)}, ${formatIsoDatePl(zapisana.zaplaconeO)}.`;
    // Po zmianie zapłaconej kwoty (`poZaplacie`) klient zapłacił też w aplikacji, więc o różnicę pyta biuro.
    const brakujeGr = poZaplacie ? 0 : s.kwotaGr - zapisana.kwotaGr;
    if (brakujeGr <= 0) return `${zapis} Kwoty od biura jeszcze nie oznaczono jako zapłaconej.`;
    return `${zapis} Do kwoty od biura brakuje ${zl(brakujeGr)}${poTerminie ? ', a termin minął' : ''}.`;
  }
  if (s.kwotaGr === 0) return 'Nic do zapłaty.';
  return poTerminie ? 'Termin minął, a zapłaty jeszcze nie oznaczono.' : 'Zapłaty tej kwoty jeszcze nie oznaczono.';
}

/** Składka z kwotą wysłaną przez biuro (Z-166), w pozycji „Do zapłaty”. Tylko do odczytu: zapłatę oznacza się w aplikacji. */
export function SkladkaOdBiura({ skladka: s, kwoty, dzis, zapisana }: { skladka: Skladka; kwoty: WyslaneKwoty; dzis: string; zapisana?: ZapisanaZaplata }) {
  const zmiana = zmianaKwoty(s, kwoty.dawne);
  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-medium">{s.nazwa}</span>
        <span className="text-sm font-medium tabular-nums">{zl(s.kwotaGr)}</span>
      </div>
      <p className="text-xs">
        Kwotę wysłało {kwoty.kto} {formatTimestampDatePl(kwoty.wyslanoO)}.
      </p>
      {zmiana ? (
        <p className="text-xs font-medium">
          {zmiana.poprzednia}. {zmiana.zdanie}
        </p>
      ) : null}
      <p className="text-muted-foreground text-xs">Termin: {formatIsoDatePl(s.termin)}.</p>
      {s.kwotaGr > 0 ? <p className="text-muted-foreground text-xs">{kwoty.przelew}</p> : null}
      <p className="text-xs">{stanZaplaty(s, dzis, zmiana?.poZaplacie ?? false, zapisana)}</p>
    </>
  );
}
