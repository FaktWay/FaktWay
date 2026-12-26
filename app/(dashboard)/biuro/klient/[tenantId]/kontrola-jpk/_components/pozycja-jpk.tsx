import { Checkbox } from '@/components/ui/checkbox';
import type { KwotyGr } from '@/lib/biuro/kontrola-jpk';
import type { PozycjaOceny } from '@/lib/biuro/ocena-jpk';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { cn } from '@/lib/utils';

const REJESTR = { sprzedaz: 'sprzedaż', zakupy: 'zakupy' } as const;

/** Brak kwoty to nie zero. */
const zl = (gr: number | null) => (gr === null ? 'nieznana' : formatPlnPlain(gr / 100));

function Kwoty({ skad, kwoty, brak, inne }: { skad: string; kwoty: KwotyGr | null; brak: string; inne: KwotyGr | null }) {
  const rozna = (pole: keyof KwotyGr) => kwoty !== null && inne !== null && kwoty[pole] !== inne[pole];
  return (
    <div className="flex flex-wrap gap-x-3 tabular-nums">
      <dt className="text-muted-foreground w-12">{skad}</dt>
      {kwoty === null ? <dd>{brak}</dd> : (
        <>
          <dd className={cn(rozna('nettoGr') && 'font-semibold')}>netto {zl(kwoty.nettoGr)}</dd>
          <dd className={cn(rozna('vatGr') && 'font-semibold')}>VAT {zl(kwoty.vatGr)}</dd>
        </>
      )}
    </div>
  );
}

export interface Wyjatek {
  jest: boolean;
  zmien: (jest: boolean) => void;
}

export function PoleWyjatku({ nazwa, wyjatek }: { nazwa: string; wyjatek: Wyjatek }) {
  return (
    <label className="flex w-fit cursor-pointer items-center gap-2">
      <Checkbox aria-label={`Potwierdzenie nie dotyczy faktury ${nazwa}`} checked={wyjatek.jest} onCheckedChange={(v) => wyjatek.zmien(v === true)} />
      Potwierdzenie nie dotyczy tej faktury
    </label>
  );
}

/** Jedna faktura albo jeden wiersz pliku: wynik, powód i obie kwoty. */
export function PozycjaJpk({ pozycja: p, wyjatek }: { pozycja: PozycjaOceny; wyjatek: Wyjatek | null }) {
  const nazwa = p.numerDokumentu ?? p.numerKsef ?? 'bez numeru';
  return (
    <li data-faktura={p.numerKsef ?? ''} className="grid gap-x-6 gap-y-2 px-4 py-3 text-sm lg:grid-cols-[1fr_1fr_1fr]">
      <div className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
        <span className="font-medium">{nazwa}</span>
        <span>{[p.kontrahent, p.nipKontrahenta && `NIP ${p.nipKontrahenta}`].filter(Boolean).join(', ') || 'kontrahent nieznany'}</span>
        <span className="text-muted-foreground">
          {REJESTR[p.rejestr]}, wystawiona {formatIsoDatePl(p.dataWystawienia)}
          {p.wiersze.length > 0 ? `, w pliku ${p.wiersze.map((w) => `${REJESTR[w.rejestr]} Lp ${w.lp}`).join(', ')}` : ''}
        </span>
        {p.numerKsef ? <span className="text-muted-foreground">Numer KSeF {p.numerKsef}</span> : null}
      </div>
      <div className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
        <span className="font-medium">{p.tytul}</span>
        {p.powody.map((powod) => <span key={powod}>{powod}</span>)}
      </div>
      <div className="flex flex-col gap-2">
        <dl className="flex flex-col gap-1">
          <Kwoty skad="KSeF" kwoty={p.ksef} brak="nie ma faktury" inne={p.plik} />
          <Kwoty skad="Plik" kwoty={p.plik} brak={p.wiersze.length > 0 ? 'jest w drugim rejestrze' : 'nie ma w pliku'} inne={p.ksef} />
        </dl>
        {wyjatek ? <PoleWyjatku nazwa={nazwa} wyjatek={wyjatek} /> : null}
      </div>
    </li>
  );
}
