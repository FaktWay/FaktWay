import { notFound } from 'next/navigation';
import { RiCalculatorLine, RiFileList3Line, RiHeartPulseLine, RiPercentLine, RiScales3Line, RiShieldUserLine, RiShoppingBag3Line } from '@remixicon/react';
import type { ComponentType } from 'react';

import { FirmaKarty } from '@/components/dashboard/firma-karty';
import MonthSelector from '@/components/expenses/finora/month-selector';
import { StatCell, StatCellError, StatsCardsFrame } from '@/components/expenses/finora/stats-cards';
import { SkladkaOdBiura } from '@/components/ksiegowosc/skladka-od-biura';
import { ZaplaconeRozliczenie, ZaplataReczna, ZatwierdzMiesiac } from '@/components/ksiegowosc/ten-miesiac-akcje';
import { NadwyzkaPoprzednia } from '@/components/ksiegowosc/vat-akcje';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { kwotyOdBiura, pozycjeZBiurem, prowadziBiuro, type KwotyOdBiura, type PozycjaStrony } from '@/lib/biuro/kwoty-klienta';
import { brakZasadyBiura, rozliczeniaDlaKlienta } from '@/lib/biuro/widok-kwot';
import { monthLabel, monthRange, shiftMonth } from '@/lib/expenses/month';
import { formatIsoDatePl, formatTimestampDatePl } from '@/lib/format/iso-date';
import { formatPlMoney } from '@/lib/format/pl';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { miesiacZParametrow } from '@/lib/ksiegowosc/miesiac-strony';
import { mikrorachunekZNip } from '@/lib/ksiegowosc/mikrorachunek';
import { daneDoPrzelewu, podpisKwotMiesiaca } from '@/lib/ksiegowosc/przelew';
import { NAZWY_ROZLICZEN, type RodzajRozliczenia, type VatWyniku } from '@/lib/ksiegowosc/ten-miesiac';
import {
  aktualne,
  czytajTenMiesiac,
  doZatwierdzenia,
  miesiacZakonczony,
  PO_KONCU_MIESIACA,
  zaplacono,
  type DaneMiesiaca,
  type PozycjaZeSkrotem,
  type Rozliczenie,
} from '@/lib/ksiegowosc/ten-miesiac-dane';
import { nadwyzkaZAdresu } from '@/lib/ksiegowosc/vat-dane';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { getPageContext } from '@/lib/supabase/page-context';

export const dynamic = 'force-dynamic';

/**
 * „Ten miesiąc” w Księgowości (plan księgowości JDG, K4, sekcja 8): ryczałt,
 * składki społeczne i zdrowotna za miesiąc z terminami i danymi do przelewu,
 * „Zatwierdź miesiąc” (D6), „Zapłacone” i historia wersji. Przy czynnym VAT
 * także VAT z terminem 25. (K7.1); nieznaną nadwyżkę z poprzedniej deklaracji
 * klient wpisuje przy pozycji (adres `?nadwyzka=`, jak na ekranie VAT).
 *
 * Za wyłącznikiem (obszar `ten_miesiac`): firma poza pilotażem dostaje 404.
 * Bez parametrów potwierdzonych przez księgową, profilu albo z brakami
 * ewidencji strona pokazuje braki zamiast kwot (sekcja 4, pkt 8); brak jednej
 * pozycji nie zabiera kwot pozostałych.
 *
 * Z-166: gdy o miesiącu mówi biuro, przy składkach stoją kwoty, które ono wysłało
 * (`kwotyOdBiura`), tylko do odczytu, także gdy moduł miesiąca nie liczy.
 */

type DaneOk = Extract<DaneMiesiaca, { ok: true }>;

const zl = (gr: number) => `${formatPlMoney(gr / 100)} zł`;

/** Podpis każdej kwoty (plan, sekcja 8): rok stawek, a dla zdrowotnej przy skali i liniowym rok składkowy, gdy jest inny. Kończy się kropką. */
export default async function TenMiesiacPage({ searchParams }: { searchParams: Promise<{ month?: string; year?: string; nadwyzka?: string; firma?: string }> }) {
  const ctx = await getPageContext();
  const werdykt = await czyKsiegowoscWlaczona(ctx.supabase, ctx.tenantId, 'ten_miesiac');
  if (!werdykt.wlaczony) notFound();

  const dzis = todayInWarsaw();
  const sp = await searchParams;
  const miesiac = miesiacZParametrow(sp, dzis);
  // Adres przeżywa przełączenie firmy, więc kwota liczy się tylko w firmie, w której ją wpisano.
  // Dopisuje ją wyłącznie `NadwyzkaPoprzednia` (niżej, przy pozycji VAT), zawsze razem z firmą.
  const nadwyzkaVat = sp.firma === ctx.tenantId ? nadwyzkaZAdresu(sp.nadwyzka) : null;
  const tytul = monthLabel(miesiac);
  const canEdit = ctx.role === 'owner' || ctx.role === 'admin';

  const [odczyt, firma, kwoty] = await Promise.all([
    czytajTenMiesiac(ctx.supabase, ctx.tenantId, miesiac, { nadwyzkaVat }),
    ctx.supabase.from('tenants').select('nip').eq('id', ctx.tenantId).maybeSingle(),
    kwotyOdBiura(ctx.supabase, ctx.tenantId, miesiac),
  ]);
  // Z-018 i Z-065: bez zatwierdzonych wersji, których kwotę widzi tylko biuro, i bez dawnych kwot modułu w miesiącu biura.
  const dane = { ...odczyt, rozliczenia: await rozliczeniaDlaKlienta(ctx.tenantId, miesiac, odczyt) };
  const { pozycje, braki } = pozycjeZBiurem(miesiac, dzis, dane, kwoty);
  // Pozycje z modułu mają stan zatwierdzenia i zapłaty z modułu; składka z kwotą od biura ma własny.
  const zModulu = pozycje.filter((p) => !p.odBiura);
  // Najwyższa zapłata wpisana ręcznie, jak w `zaplacono`.
  const zapisana = (rodzaj: RodzajRozliczenia) =>
    dane.rozliczenia.filter((r) => r.reczna && r.rodzaj === rodzaj && r.status === 'zaplacone').sort((a, b) => b.kwotaGr - a.kwotaGr)[0];
  const podpis = podpisStrony(kwoty, dane, miesiac);
  // `null`: NIP-u nie udało się odczytać (inny komunikat niż „brak NIP w ustawieniach”).
  const nip = firma.error ? null : String(firma.data?.nip ?? '').replace(/\D/g, '');
  const mikro = nip ? mikrorachunekZNip(nip) : null;
  const podatek = dane.ok && dane.wynik.profil.forma !== 'ryczalt' ? 'Zaliczka na podatek dochodowy' : 'Ryczałt';

  return (
    <FirmaKarty id={ctx.tenantId}>
    <div className="ff-tab-panel flex flex-1 flex-col gap-6">
      <h1 className="sr-only">Rozliczenie miesiąca</h1>
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium">Rozliczenie za {tytul}</h2>
            <p className="text-muted-foreground text-xs">
              {podatek}, składki społeczne{dane.ok && dane.wynik.vat ? ', składka zdrowotna i VAT' : ' i składka zdrowotna'} z terminami i danymi do przelewu.
            </p>
          </div>
          <MonthSelector month={miesiac} currentMonth={dzis.slice(0, 7)} basePath="/reports/ten-miesiac" query="month-year" ariaLabel="Miesiąc rozliczenia" />
        </CardContent>
      </Card>

      {dane.ok ? <Kafle dane={dane} pozycje={pozycje} podpisKwot={podpis} /> : null}

      {pozycje.length > 0 ? (
        <Card>
          <CardContent className="flex flex-col gap-4">
            <div>
              <h2 className="text-sm font-medium">Do zapłaty</h2>
              {podpis ? <p className="text-muted-foreground text-xs">{podpis}</p> : null}
              {dane.ok && dane.wynik.czekajaceZaliczki ? <p className="text-sm">{dane.wynik.czekajaceZaliczki}</p> : null}
            </div>
            <ul className="flex flex-col gap-4" aria-label="Rozliczenia do zapłaty">
              {pozycje.map((p) => (
                <li key={p.rodzaj} className="flex flex-col gap-1 border-b pb-4 last:border-b-0 last:pb-0">
                  {p.odBiura ? (
                    kwoty?.stan === 'wyslane' ? <SkladkaOdBiura skladka={p.odBiura} kwoty={kwoty} dzis={dzis} zapisana={zapisana(p.rodzaj)} /> : null
                  ) : (
                    <>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-sm font-medium">{p.nazwa ?? NAZWY_ROZLICZEN[p.rodzaj]}</span>
                        {p.ok ? <span className="text-sm font-medium tabular-nums">{zl(p.kwotaGr)}</span> : null}
                      </div>
                      {p.ok ? null : <p className="text-xs">{p.brak}</p>}
                      {p.rodzaj === 'vat' && dane.ok && dane.wynik.vat ? <NadwyzkaVat vat={dane.wynik.vat} miesiac={miesiac} /> : null}
                      {p.termin ? (
                        <p className="text-muted-foreground text-xs">
                          Termin: {formatIsoDatePl(p.termin.faktyczny)}
                          {p.termin.przesuniety ? ` (ustawowo ${formatIsoDatePl(p.termin.nominalny)}, przesunięty na dzień roboczy)` : ''}.
                        </p>
                      ) : null}
                      {dane.ok ? <p className="text-muted-foreground text-xs">{daneDoPrzelewu(p.rodzaj, miesiac, nip, mikro, dane.wynik.profil.nrsZus, dane.wynik.profil.forma)}</p> : null}
                      {/* Bez pozycji z modułu kontrolka zostaje w historii, jak przed Z-166. */}
                      {dane.ok ? <StatusRozliczenia pozycja={p} rozliczenia={dane.rozliczenia} canEdit={canEdit} dzis={dzis} miesiac={miesiac} /> : null}
                    </>
                  )}
                </li>
              ))}
            </ul>
            {kwoty?.stan === 'wyslane' ? (
              <p className="text-muted-foreground text-xs">
                {kwoty.dawne
                  ? 'Zapłaty tych składek nie da się już oznaczyć, bo firma nie ma teraz tego biura.'
                  : 'Kwoty od biura są tu tylko do odczytu. Zapłatę oznacza się w aplikacji FaktWay na telefonie.'}
              </p>
            ) : null}
            {dane.ok && !prowadziBiuro(kwoty) ? <Zatwierdzanie dane={{ ...dane, pozycje: zModulu }} miesiac={miesiac} dzis={dzis} canEdit={canEdit} /> : null}
          </CardContent>
        </Card>
      ) : null}

      {braki.length > 0 ? (
        <Alert variant="destructive">
          <AlertTitle>
            {kwoty && kwoty.stan !== 'blad' ? 'Poza składkami kwot' : 'Kwot'} za {tytul} nie {braki.every(brakZasadyBiura) ? 'pokazujemy' : 'liczymy'}
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4">
              {braki.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {canEdit || dane.zaplatyReczne.length > 0 ? <ZaplatySpozaWyliczenia zaplaty={dane.zaplatyReczne} canEdit={canEdit} dzis={dzis} miesiac={miesiac} /> : null}

      {dane.rozliczenia.length > 0 ? (
        <Historia
          rozliczenia={dane.rozliczenia}
          canEdit={canEdit}
          dzis={dzis}
          // FZ-034: kontrolkę wyżej ma najnowsza wersja przy swojej pozycji w „Do zapłaty” i każda zapłata spoza wyliczenia z listy.
          zKontrolkaWyzej={
            new Set([
              ...(dane.ok ? zModulu : []).flatMap((p) => aktualne(dane.rozliczenia).get(p.rodzaj)?.id ?? []),
              ...dane.zaplatyReczne.map((r) => r.id),
            ])
          }
        />
      ) : null}
    </div>
    </FirmaKarty>
  );
}

const IKONY: Readonly<Record<RodzajRozliczenia, ComponentType<{ className?: string }>>> = {
  ryczalt: RiPercentLine,
  pit: RiCalculatorLine,
  zus_spoleczne: RiShieldUserLine,
  zdrowotna: RiHeartPulseLine,
  vat: RiScales3Line,
};

const ETYKIETY: Readonly<Record<RodzajRozliczenia, string>> = {
  ryczalt: 'Ryczałt',
  pit: 'Zaliczka PIT',
  zus_spoleczne: 'Składki społeczne',
  zdrowotna: 'Składka zdrowotna',
  vat: 'VAT do zapłaty',
};

/** Podpis kwot modułu mówi o stawkach roku; kwoty składek od biura z nich nie wynikają. */
function podpisStrony(kwoty: KwotyOdBiura | null, dane: DaneMiesiaca, miesiac: string): string {
  if (kwoty?.stan === 'wyslane' && kwoty.dawne) return 'Kwoty składek podało biuro, które prowadziło wtedy firmę.';
  if (kwoty?.stan === 'wyslane' && !kwoty.odObecnego) return 'Kwoty składek podało poprzednie biuro firmy.';
  if (prowadziBiuro(kwoty)) return 'Kwoty składek podaje biuro, które prowadzi firmę.';
  return dane.ok ? podpisKwotMiesiaca(miesiac, true, dane.wynik.profil.forma) : '';
}

function Kafle({ dane, pozycje, podpisKwot }: { dane: DaneOk; pozycje: readonly PozycjaStrony[]; podpisKwot: string }) {
  const { ryczalt, zdrowotna, przychodGr, kosztyGr, pit, zdrowotnaOdDochodu, vat } = dane.wynik;
  const kpir = dane.wynik.profil.forma !== 'ryczalt';
  const ujemne = ryczalt ? [...ryczalt.ujemneNaKolejneGr.values()].reduce((s, gr) => s - gr, 0) : 0;
  return (
    <StatsCardsFrame
      cells={[
        przychodGr !== null ? (
          <StatCell label="Przychód w miesiącu" value={zl(przychodGr)} icon={RiFileList3Line} />
        ) : (
          <StatCellError
            label="Przychód w miesiącu"
            message={
              // Z-018: po podpisie sekcji sumę zabiera zasłonięta stawka najmu albo brak w danych; „Ewidencja” mówi, które.
              dane.pozycje.some((p) => p.rodzaj === 'ryczalt' && !p.ok && brakZasadyBiura(p.brak))
                ? 'Przychodu tutaj nie podajemy; powód jest w zakładce „Ewidencja”.'
                : `${kpir ? 'KPiR' : 'Ewidencja'} ma w tym miesiącu braki; lista jest w zakładce „Ewidencja”.`
            }
          />
        ),
        ...(kpir && kosztyGr !== null ? [<StatCell key="koszty" label="Koszty w miesiącu" value={zl(kosztyGr)} icon={RiShoppingBag3Line} />] : []),
        ...pozycje.map((p) =>
          p.odBiura ? (
            <StatCell key={p.rodzaj} label={ETYKIETY[p.rodzaj]} value={zl(p.odBiura.kwotaGr)} icon={IKONY[p.rodzaj]} />
          ) : p.ok ? (
            <StatCell key={p.rodzaj} label={ETYKIETY[p.rodzaj]} value={zl(p.kwotaGr)} icon={IKONY[p.rodzaj]} />
          ) : (
            <StatCellError key={p.rodzaj} label={ETYKIETY[p.rodzaj]} message={`Kwoty nie ${p.czekaNaBiuro || brakZasadyBiura(p.brak) ? 'pokazujemy' : 'liczymy'}; powód jest niżej, w „Do zapłaty”.`} />
          ),
        ),
      ]}
      footer={
        <p className="text-muted-foreground text-xs">
          {podpisKwot}
          {ryczalt
            ? ` Od przychodu odliczono ${zl(ryczalt.odliczenia.odliczonoGr)}: składki społeczne zapłacone w tym miesiącu ` +
              `${zl(ryczalt.odliczenia.spoleczneZaplaconeGr)}, połowa zapłaconej składki zdrowotnej ${zl(ryczalt.odliczenia.zdrowotna50ProcGr)} ` +
              `i nadwyżka z poprzednich miesięcy ${zl(ryczalt.odliczenia.nadwyzkaZPoprzednichGr)}; na kolejne miesiące zostaje ` +
              `${zl(ryczalt.odliczenia.nadwyzkaNaKolejneGr)}. Odlicza się składki oznaczone jako zapłacone, z datą zapłaty.`
            : ''}
          {ujemne > 0 ? ` Korekty większe niż przychód zmniejszą przychód kolejnych miesięcy o ${zl(ujemne)}.` : ''}
          {pit
            ? ` Zaliczka PIT od dochodu od początku roku ${zl(pit.dochodNarastajacoGr)} po odliczeniu zapłaconych składek społecznych ` +
              `${zl(pit.spoleczneNarastajacoGr)}${pit.zdrowotnaNarastajacoGr > 0 ? ` i zapłaconej składki zdrowotnej ${zl(pit.zdrowotnaNarastajacoGr)}` : ''}: ` +
              `podstawa ${zl(pit.podstawaNarastajacoGr)}, podatek od początku roku ${zl(pit.podatekNarastajacoGr)}, minus zaliczki za wcześniejsze miesiące.`
            : ''}
          {zdrowotnaOdDochodu
            ? ` Składka zdrowotna od dochodu z poprzedniego miesiąca (${zl(zdrowotnaOdDochodu.dochodGr)} po odliczeniu zapłaconych składek społecznych)` +
              `${zdrowotnaOdDochodu.minimalna ? ', w kwocie minimalnej' : ''}.`
            : ''}
          {zdrowotna
            ? ` Składka zdrowotna: próg „${zdrowotna.prog}”, bo przychód od początku roku po odliczeniu zapłaconych składek ` +
              `społecznych to ${zl(zdrowotna.przychodNarastajacoGr)}.`
            : ''}
          {vat?.wynik
            ? ` VAT: należny ${zl(vat.wynik.naleznyGr)}, naliczony ${zl(vat.wynik.naliczonyGr)} (w tym nadwyżka ${zl(vat.wynik.nadwyzkaPoprzedniaGr)} ` +
              `z deklaracji za ${monthLabel(shiftMonth(dane.wynik.miesiac, -1))})` +
              `${vat.wynik.nadwyzkaNaNastepnyGr > 0 ? `, nadwyżka na następny miesiąc ${zl(vat.wynik.nadwyzkaNaNastepnyGr)}` : ''}.`
            : ''}
        </p>
      }
    />
  );
}

/** Symbol na przelewie na mikrorachunek według wykazu MF (Dz.U. 2025 poz. 1305, część II i III): PPE przy ryczałcie, PIT (zaliczka miesięczna) przy skali, PPL (stawka 19 %) przy liniowym, JPK-V7M przy VAT. PIT-36 i PIT-36L to zeznania roczne. */
/**
 * Stan ostatniej zatwierdzonej wersji z kontrolką zapłaty. Dopłata liczy się od
 * najwyższej zapłaconej wersji, tak jak odliczenia (`przyrostyZaplat`).
 */
function StatusRozliczenia({
  pozycja: p,
  rozliczenia,
  canEdit,
  dzis,
  miesiac,
}: {
  pozycja: PozycjaZeSkrotem;
  rozliczenia: Rozliczenie[];
  canEdit: boolean;
  dzis: string;
  miesiac: string;
}) {
  const ostatnia = aktualne(rozliczenia).get(p.rodzaj);
  if (!ostatnia) return p.ok ? <p className="text-xs">Niezatwierdzone.</p> : null;
  const zaplaconoGr = zaplacono(rozliczenia, p.rodzaj);
  const wersja = `wersja ${ostatnia.wersja}`;
  const stan =
    ostatnia.status === 'zaplacone' && ostatnia.zaplaconeO
      ? `Zapłacono ${formatIsoDatePl(ostatnia.zaplaconeO)} (${wersja}: ${zl(ostatnia.kwotaGr)}).`
      : zaplaconoGr > 0
        ? p.ok
          ? `Zatwierdzone (${wersja}: ${zl(ostatnia.kwotaGr)}); wcześniejsza wersja jest zapłacona (${zl(zaplaconoGr)}), ` +
            `więc do dopłaty zostaje ${zl(Math.max(0, ostatnia.kwotaGr - zaplaconoGr))}.`
          : // FZ-030: przy braku w bieżących danych dopłata z kwoty zatwierdzonej wersji byłaby nieaktualna.
            `Zatwierdzone (${wersja}: ${zl(ostatnia.kwotaGr)}); wcześniejsza wersja jest zapłacona (${zl(zaplaconoGr)}). ` +
            'Według bieżących danych tej pozycji nie liczymy (powód wyżej), więc dopłaty też nie.'
        : `Zatwierdzone (${wersja}).`;
  const zmiana =
    p.ok && ostatnia.wejsciaHash !== p.wejsciaHash
      ? `Dane zmieniły się po zatwierdzeniu: nowa kwota ${zl(p.kwotaGr)} czeka na zatwierdzenie` +
        (zaplaconoGr > 0 ? `; po zatwierdzeniu do dopłaty zostanie ${zl(Math.max(0, p.kwotaGr - zaplaconoGr))}` : '') +
        '.'
      : null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs">{stan}</p>
        {canEdit ? (
          <ZaplaconeRozliczenie
            id={ostatnia.id}
            nazwa={NAZWY_ROZLICZEN[p.rodzaj]}
            zaplacone={ostatnia.status === 'zaplacone'}
            dzis={dzis}
            najwczesniej={`${miesiac}-01`}
          />
        ) : null}
      </div>
      {zmiana ? <p className="text-xs">{zmiana}</p> : null}
    </div>
  );
}

function Zatwierdzanie({ dane, miesiac, dzis, canEdit }: { dane: DaneOk; miesiac: string; dzis: string; canEdit: boolean }) {
  if (!canEdit) return <p className="text-muted-foreground text-xs">Miesiąc zatwierdza i zapłaty oznacza właściciel albo administrator firmy.</p>;
  if (!miesiacZakonczony(miesiac, dzis)) return <p className="text-muted-foreground text-xs">{PO_KONCU_MIESIACA}</p>;
  if (doZatwierdzenia(dane).length === 0) {
    return dane.pozycje.some((p) => p.ok) ? (
      <p className="text-muted-foreground text-xs">Policzone kwoty są zatwierdzone i dane się od tego czasu nie zmieniły.</p>
    ) : null;
  }
  // Akcja zatwierdzi tylko to, co widać: skróty pozycji z tego widoku.
  const skroty = Object.fromEntries(dane.pozycje.flatMap((p) => (p.ok ? [[p.rodzaj, p.wejsciaHash]] : [])));
  return (
    <div className="flex justify-end">
      <ZatwierdzMiesiac
        miesiac={miesiac}
        skroty={skroty}
        etykieta={dane.rozliczenia.length > 0 ? 'Zatwierdź nową wersję' : 'Zatwierdź miesiąc'}
        // Wpisana na ekranie nadwyżka (K7.1): akcja liczy VAT z tą samą kwotą.
        nadwyzkaVat={dane.wynik.vat?.nadwyzka?.zrodlo === 'klient' ? dane.wynik.vat.nadwyzka.zl : null}
      />
    </div>
  );
}

/**
 * Nadwyżka z poprzedniej deklaracji przy pozycji VAT (K7.1): z MF tylko
 * informacja; w pozostałych przypadkach pole (nieznana nadwyżka albo kwota do
 * poprawienia, gdy deklaracja złożona poza FaktWay miała inną).
 */
function NadwyzkaVat({ vat, miesiac }: { vat: VatWyniku; miesiac: string }) {
  const poprzedni = monthLabel(shiftMonth(miesiac, -1));
  if (vat.nadwyzka?.zrodlo === 'mf') {
    return (
      <p className="text-muted-foreground text-xs">
        Nadwyżka z deklaracji za {poprzedni} (P_39): {zl(vat.nadwyzka.zl * 100)}, z deklaracji przyjętej przez MF.
      </p>
    );
  }
  // Brak z innego powodu niż nadwyżka (np. odczyt albo dokument, którego plik nie wykaże): pole nic tu nie zmieni.
  if (!vat.nadwyzka && !vat.nadwyzkaNieznana) return null;
  return (
    <div className="flex flex-col gap-2 pt-1">
      {vat.nadwyzka?.zrodlo === 'zatwierdzone' ? (
        <p className="text-muted-foreground text-xs">
          Nadwyżka z deklaracji za {poprzedni} (P_39): {zl(vat.nadwyzka.zl * 100)}, z rozliczenia VAT za {poprzedni} zatwierdzonego w „Ten miesiąc”.
        </p>
      ) : null}
      {vat.nadwyzka?.zrodlo === 'ten_miesiac' ? (
        <p className="text-muted-foreground text-xs">
          Nadwyżka z deklaracji za {poprzedni} (P_39): {zl(vat.nadwyzka.zl * 100)}, z zatwierdzonego rozliczenia VAT za {monthLabel(miesiac)}.
        </p>
      ) : null}
      <NadwyzkaPoprzednia
        adres={`/reports/ten-miesiac?month=${Number(miesiac.slice(5, 7))}&year=${miesiac.slice(0, 4)}`}
        poprzedni={poprzedni}
        wartosc={vat.nadwyzka?.zl ?? null}
      />
    </div>
  );
}

/**
 * Zapłaty spoza wyliczenia (K7.2, D15): składki za okres, którego moduł nie
 * liczy, z kwotą z PUE ZUS. Lista pokazuje zapłacone w tym miesiącu i te,
 * którym brakuje daty zapłaty (wtedy datę ustawia się tutaj); w pierwszym
 * miesiącu ekranu także zapłacone wcześniej, bo strony za 2025 r. nie ma (FZ-036).
 */
function ZaplatySpozaWyliczenia({ zaplaty, canEdit, dzis, miesiac }: { zaplaty: Rozliczenie[]; canEdit: boolean; dzis: string; miesiac: string }) {
  const koniec = monthRange(miesiac).to;
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <div>
          <h2 className="text-sm font-medium">Zapłaty spoza wyliczenia</h2>
          <p className="text-muted-foreground text-xs">
            Składki za okres, którego FaktWay nie liczy (np. za grudzień 2025 r. albo niepełny miesiąc), zapisuje się tutaj z kwotą z PUE ZUS.
            Zapisana zapłata pomniejsza podatek tak samo jak składki z wyliczenia oznaczone jako zapłacone.
          </p>
        </div>
        {zaplaty.length > 0 ? (
          <ul className="flex flex-col gap-3" aria-label="Zapłaty spoza wyliczenia">
            {zaplaty.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  {NAZWY_ROZLICZEN[r.rodzaj]} za {monthLabel(r.miesiac)}: {zl(r.kwotaGr)}
                  {r.rodzaj === 'zus_spoleczne' ? `, w tym bez Funduszu Pracy i FS ${zl(r.spoleczneBezFpGr)}` : ''}.{' '}
                  {r.zaplaconeO ? `Zapłacone ${formatIsoDatePl(r.zaplaconeO)}.` : 'Bez daty zapłaty.'}
                </span>
                {canEdit ? (
                  <ZaplaconeRozliczenie
                    id={r.id}
                    nazwa={`${NAZWY_ROZLICZEN[r.rodzaj]} za ${monthLabel(r.miesiac)}`}
                    zaplacone={r.status === 'zaplacone'}
                    dzis={dzis}
                    najwczesniej={`${r.miesiac}-01`}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {canEdit ? (
          <ZaplataReczna domyslnyMiesiac={shiftMonth(miesiac, -1)} domyslnaData={koniec < dzis ? koniec : dzis} dzis={dzis} />
        ) : (
          <p className="text-muted-foreground text-xs">Zapłaty zapisuje właściciel albo administrator firmy.</p>
        )}
      </CardContent>
    </Card>
  );
}

function Historia({
  rozliczenia,
  canEdit,
  dzis,
  zKontrolkaWyzej,
}: {
  rozliczenia: Rozliczenie[];
  canEdit: boolean;
  dzis: string;
  /** Id wersji, które mają kontrolkę wyżej: najnowsza przy swojej pozycji w „Do zapłaty” i zapłaty spoza wyliczenia z listy. */
  zKontrolkaWyzej: ReadonlySet<string>;
}) {
  // Każda wersja ma dokładnie jedną kontrolkę: tutaj, gdy nie ma jej wyżej. Najnowsza bez pozycji wyżej (miesiąc się nie
  // liczy, pozycji tego rozliczenia już nie ma) też tutaj, inaczej jej zapłaty nie da się cofnąć (FZ-034).
  const najnowsze = zKontrolkaWyzej;
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div>
          <h2 className="text-sm font-medium">Historia wersji</h2>
          <p className="text-muted-foreground text-xs">Kwoty zatwierdzonych wersji według danych z dnia zatwierdzenia.</p>
        </div>
        <Table aria-label="Wersje rozliczeń miesiąca">
          <TableHeader>
            <TableRow>
              <TableHead>Rozliczenie</TableHead>
              <TableHead>Wersja</TableHead>
              <TableHead className="text-right">Kwota</TableHead>
              <TableHead>Zatwierdzone</TableHead>
              <TableHead>Zapłata</TableHead>
              {canEdit ? (
                <TableHead>
                  <span className="sr-only">Zmiana zapłaty</span>
                </TableHead>
              ) : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {[...rozliczenia].reverse().map((r) => (
              <TableRow key={r.id}>
                <TableCell>{NAZWY_ROZLICZEN[r.rodzaj]}</TableCell>
                <TableCell className="tabular-nums">{r.wersja}</TableCell>
                <TableCell className="text-right tabular-nums">{zl(r.kwotaGr)}</TableCell>
                <TableCell>{formatTimestampDatePl(r.zatwierdzoneO)}</TableCell>
                <TableCell>{r.zaplaconeO ? formatIsoDatePl(r.zaplaconeO) : ''}</TableCell>
                {canEdit ? (
                  <TableCell>
                    {najnowsze.has(r.id) ? null : (
                      <ZaplaconeRozliczenie
                        id={r.id}
                        nazwa={`${NAZWY_ROZLICZEN[r.rodzaj]}, wersja ${r.wersja}`}
                        zaplacone={r.status === 'zaplacone'}
                        dzis={dzis}
                        najwczesniej={`${r.miesiac}-01`}
                      />
                    )}
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
