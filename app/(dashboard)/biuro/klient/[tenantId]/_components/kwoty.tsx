import { BEZ_KONTA, zdanieOKwocieKlienta, zdanieOWczesniejszejZaplacie } from '@/app/(dashboard)/biuro/_components/co-ma-klient';
import { dzienSlownie } from '@/app/(dashboard)/biuro/_components/dzien-slownie';
import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import type { SkladkaMiesiaca } from '@/lib/biuro/kwota-biura';
import { BEZ_WYLICZENIA, LICZY_PROGRAM, type PozycjaSkladki } from '@/lib/biuro/kwoty-miesiaca';
import type { BiuroKwotaRow } from '@/lib/biuro/kwoty-zapis';
import type { DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { adresEwidencji } from '@/lib/biuro/powrot';
import { BRAK_PO_ZASILKU, NAZWY_SKLADEK, skladkiZBiurem } from '@/lib/biuro/zatwierdzenie';
import { monthLabel } from '@/lib/expenses/month';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { todayInWarsaw } from '@/lib/format/warsaw-date';

import { KwotaAlboBrak } from './niezapisane-kwoty';
import { PoleKwotyBiura } from './pole-kwoty-biura';

const zl = (gr: number) => formatPlnPlain(gr / 100);
/** Wartość pola: „830,58”, bez odstępów i waluty. */
const doPola = (gr: number) => `${Math.floor(gr / 100)},${String(gr % 100).padStart(2, '0')}`;

/**
 * Kwoty działalności. Składki układa `skladkiZBiurem`, a kwoty podatku dochodowego i VAT
 * tu nie dochodzą. Błąd odczytu to powód przy obu składkach, nie pusta sekcja.
 */
export function Kwoty({ tenantId, nazwa, filtry, dane }: { tenantId: string; nazwa: string; filtry: string; dane: Pick<DaneKlienta, 'miesiac' | 'biuroId' | 'wyliczenie' | 'kwotyBiura' | 'zatwierdzone' | 'wyslane' | 'wczesniejZaplacone' | 'klientMaKonto'> }) {
  const skladki = skladkiZBiurem(dane);
  // Pusto jest tylko u spółki, a jej strona tej sekcji nie ma.
  if (skladki.length === 0) return null;
  const { wyslane, wczesniejZaplacone, klientMaKonto } = dane;
  const oKoncie = !klientMaKonto.ok ? klientMaKonto.komunikat : klientMaKonto.dane ? null : BEZ_KONTA;
  const dzis = todayInWarsaw();
  const tresc = (s: SkladkaMiesiaca) => (samoPole(s, wyslane) ? null : (
    <div className="flex flex-col gap-1">
      <Skladka skladka={s} stan={stanKwotyBiura(s.doZatwierdzenia, dane)} />
      {s.doZatwierdzenia.stan === 'brak' && s.doZatwierdzenia.miesiacBraku ? (
        <OtworzFirme
          organizationId={tenantId}
          nazwa={nazwa}
          cel={adresEwidencji(s.doZatwierdzenia.miesiacBraku, dane.miesiac, filtry)}
          tekst="Otwórz Ewidencję"
          etykieta={`Otwórz Ewidencję: ${nazwa}, ${monthLabel(s.doZatwierdzenia.miesiacBraku)}`}
        />
      ) : null}
      <p data-u-klienta>
        {wyslane.ok
          ? [
              zdanieOKwocieKlienta(wyslane.dane.find((k) => k.rodzaj === s.rodzaj), s.doZatwierdzenia, dane.biuroId, dzis),
              wczesniejZaplacone.ok ? zdanieOWczesniejszejZaplacie(wczesniejZaplacone.dane.find((z) => z.rodzaj === s.rodzaj)) : wczesniejZaplacone.komunikat,
            ].filter((zdanie) => zdanie !== null).join(' ')
          : wyslane.komunikat}
      </p>
    </div>
  ));
  return (
    <section aria-labelledby="kwoty" className="flex flex-col gap-2">
      <h2 id="kwoty" className="text-sm font-medium">Kwoty</h2>
      {oKoncie ? <p data-konto-klienta className="text-sm">{oKoncie}</p> : null}
      <ul aria-labelledby="kwoty" className="bg-card divide-y border text-sm">
        {skladki.map((s) => (
          <li key={s.rodzaj} className="grid gap-x-4 gap-y-1 px-4 py-3 md:grid-cols-[11rem_1fr]">
            <span className="font-medium">{NAZWY_SKLADEK[s.rodzaj]}</span>
            <div className="flex flex-col gap-3">
              <KwotaAlboBrak kwota={tresc(s)} brak={tresc(poZasilku(s))} />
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

const nieLiczymy = (p: PozycjaSkladki) => p.stan === 'brak' && p.powod === BEZ_WYLICZENIA;

/** Przy wyłączonym module kwotę zawsze wpisuje biuro, więc wystarczy puste pole (Z-169). Zdanie o tym, co klient już ma, zostaje. */
const samoPole = (s: SkladkaMiesiaca, wyslane: DaneKlienta['wyslane']) =>
  nieLiczymy(s.doZatwierdzenia) && wyslane.ok && !wyslane.dane.some((k) => k.rodzaj === s.rodzaj);

/** Składka po „tak” na pytanie o wakacje składkowe albo zasiłek (Z-150): zmienia się tylko kwota programu, wpisana przez biuro zostaje. */
function poZasilku(s: SkladkaMiesiaca): SkladkaMiesiaca {
  if (s.rodzaj !== 'zus_spoleczne' || s.biuro !== null || s.doZatwierdzenia.stan !== 'kwota') return s;
  return { ...s, doZatwierdzenia: { rodzaj: s.rodzaj, stan: 'brak', powod: BRAK_PO_ZASILKU } };
}

/**
 * Co się dzieje z kwotą wpisaną przez biuro (Z-144). `null`: zatwierdzonych kwot nie odczytano, więc nie wiadomo.
 * Kwotę zatwierdzoną przez poprzednie biuro obecne zatwierdza od nowa (`ponowienie`), więc ona czeka.
 */
function stanKwotyBiura(p: PozycjaSkladki, { biuroId, zatwierdzone, wyslane }: Pick<DaneKlienta, 'biuroId' | 'zatwierdzone' | 'wyslane'>): string | null {
  if (!zatwierdzone.ok || p.stan !== 'kwota') return null;
  const taSama = (k: BiuroKwotaRow) => k.rodzaj === p.rodzaj && k.kwota_gr === p.kwotaGr && k.termin === p.termin && k.biuro_id === biuroId;
  if (!zatwierdzone.dane?.kwoty.some(taSama)) return 'ta kwota idzie do zatwierdzenia';
  return wyslane.ok && wyslane.dane.some(taSama) ? 'ta kwota jest zatwierdzona i wysłana' : 'ta kwota jest zatwierdzona';
}

function Skladka({ skladka: { program, biuro, doZatwierdzenia: p }, stan }: { skladka: SkladkaMiesiaca; stan: string | null }) {
  if (nieLiczymy(p)) return null;
  if (p.stan === 'brak') return <p>Brak kwoty. {p.powod}{biuro ? ` Z programu biura wpisano ${zl(biuro.kwotaGr)}.` : null}</p>;
  const inna = program.stan === 'kwota' && program.kwotaGr !== p.kwotaGr;
  return (
    <div className="flex flex-col gap-1">
      <p>
        <span className="font-medium tabular-nums">{zl(p.kwotaGr)}</span>, termin {formatIsoDatePl(p.termin)}
        {biuro ? `. Z programu biura${stan ? `, ${stan}` : ''}.${program.stan === 'kwota' && !inna ? ' FaktWay liczy tyle samo.' : ''}` : null}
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
