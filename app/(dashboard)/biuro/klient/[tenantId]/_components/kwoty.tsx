import { BEZ_KONTA, zdanieOKwocieKlienta } from '@/app/(dashboard)/biuro/_components/co-ma-klient';
import { dzienSlownie } from '@/app/(dashboard)/biuro/_components/dzien-slownie';
import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import type { SkladkaMiesiaca } from '@/lib/biuro/kwota-biura';
import { LICZY_PROGRAM } from '@/lib/biuro/kwoty-miesiaca';
import type { DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { adresEwidencji } from '@/lib/biuro/powrot';
import { NAZWY_SKLADEK, skladkiZBiurem } from '@/lib/biuro/zatwierdzenie';
import { monthLabel } from '@/lib/expenses/month';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

import { PoleKwotyBiura } from './pole-kwoty-biura';

const zl = (gr: number) => formatPlnPlain(gr / 100);
/** Wartość pola: „830,58”, bez odstępów i waluty. */
const doPola = (gr: number) => `${Math.floor(gr / 100)},${String(gr % 100).padStart(2, '0')}`;

/**
 * Kwoty działalności. Składki układa `skladkiZBiurem`, a kwoty podatku dochodowego i VAT
 * tu nie dochodzą. Błąd odczytu to powód przy obu składkach, nie pusta sekcja.
 */
export function Kwoty({ tenantId, nazwa, dane }: { tenantId: string; nazwa: string; dane: Pick<DaneKlienta, 'miesiac' | 'biuroId' | 'wyliczenie' | 'kwotyBiura' | 'wyslane' | 'klientMaKonto'> }) {
  const skladki = skladkiZBiurem(dane);
  // Pusto jest tylko u spółki, a jej strona tej sekcji nie ma.
  if (skladki.length === 0) return null;
  const { wyslane, klientMaKonto } = dane;
  const oKoncie = !klientMaKonto.ok ? klientMaKonto.komunikat : klientMaKonto.dane ? null : BEZ_KONTA;
  const dzis = todayInWarsaw();
  return (
    <section aria-labelledby="kwoty" className="flex flex-col gap-2">
      <h2 id="kwoty" className="text-sm font-medium">Kwoty</h2>
      {oKoncie ? <p data-konto-klienta className="text-sm">{oKoncie}</p> : null}
      <ul aria-labelledby="kwoty" className="bg-card divide-y border text-sm">
        {skladki.map((s) => (
          <li key={s.rodzaj} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[11rem_1fr]">
            <span className="font-medium">{NAZWY_SKLADEK[s.rodzaj]}</span>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Skladka skladka={s} />
                {s.doZatwierdzenia.stan === 'brak' && s.doZatwierdzenia.miesiacBraku ? (
                  <OtworzFirme
                    organizationId={tenantId}
                    nazwa={nazwa}
                    cel={adresEwidencji(s.doZatwierdzenia.miesiacBraku, dane.miesiac)}
                    tekst="Otwórz Ewidencję"
                    etykieta={`Otwórz Ewidencję: ${nazwa}, ${monthLabel(s.doZatwierdzenia.miesiacBraku)}`}
                  />
                ) : null}
                <p data-u-klienta>
                  {wyslane.ok
                    ? zdanieOKwocieKlienta(wyslane.dane.find((k) => k.rodzaj === s.rodzaj), s.doZatwierdzenia, dane.biuroId, dzis)
                    : wyslane.komunikat}
                </p>
              </div>
              {/* Klucz z kwotą: po zapisie albo wycofaniu pole pokazuje to, co jest w bazie. Bez odczytu pola nie ma: puste udawałoby, że nic nie wpisano. */}
              {dane.kwotyBiura.ok ? (
                <PoleKwotyBiura
                  key={`${tenantId}-${dane.miesiac}-${s.biuro?.kwotaGr ?? 'bez'}`}
                  tenantId={tenantId}
                  miesiac={dane.miesiac}
                  rodzaj={s.rodzaj}
                  wpisana={s.biuro && doPola(s.biuro.kwotaGr)}
                />
              ) : null}
            </div>
          </li>
        ))}
        {['Podatek dochodowy', 'VAT'].map((nazwa) => (
          <li key={nazwa} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[11rem_1fr]">
            <span className="font-medium">{nazwa}</span>
            <span className="text-muted-foreground">{LICZY_PROGRAM}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Skladka({ skladka: { program, biuro, doZatwierdzenia: p } }: { skladka: SkladkaMiesiaca }) {
  if (p.stan === 'brak') return <p>Brak kwoty. {p.powod}{biuro ? ` Z programu biura wpisano ${zl(biuro.kwotaGr)}.` : null}</p>;
  const inna = program.stan === 'kwota' && program.kwotaGr !== p.kwotaGr;
  return (
    <div className="flex flex-col gap-1">
      <p>
        <span className="font-medium tabular-nums">{zl(p.kwotaGr)}</span>, termin {formatIsoDatePl(p.termin)}
        {biuro ? `. Z programu biura, ${program.stan === 'kwota' && !inna ? 'FaktWay liczy tyle samo' : 'ta kwota idzie do zatwierdzenia'}.` : null}
      </p>
      {biuro && inna ? (
        <p><span className="tabular-nums">{zl(program.kwotaGr)}</span>, tyle liczy FaktWay.</p>
      ) : null}
      {biuro ? <p className="text-muted-foreground [overflow-wrap:anywhere]">Wpisuje: {biuro.kto}, {dzienSlownie(biuro.kiedy)}.</p> : null}
      {p.uwaga ? <Zastrzezenia nazwa={NAZWY_SKLADEK[p.rodzaj]} uwaga={p.uwaga} /> : null}
    </div>
  );
}

/** Pełna treść zastrzeżeń (`UWAGA_*` z kwoty-miesiaca.ts) bez skracania, zwinięta. `<summary>` działa z klawiatury bez JS. */
function Zastrzezenia({ nazwa, uwaga }: { nazwa: string; uwaga: string }) {
  return (
    <>
      <p className="text-muted-foreground">FaktWay nie zna wszystkiego, od czego zależy ta kwota.</p>
      <details className="text-muted-foreground">
        <summary className="hover:text-foreground w-fit cursor-pointer underline underline-offset-4">
          Czego nie wiemy<span className="sr-only">: {nazwa}</span>
        </summary>
        <p className="mt-1">{uwaga}</p>
      </details>
    </>
  );
}
