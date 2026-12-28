'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { RODZAJE, STANY, adresKlienta, filtrZAdresu, filtryDoAdresu, type Widok } from '@/lib/biuro/adresy';
import { opisyOsob, type OsobyBiura } from '@/lib/biuro/osoby';
import { NIEZNANY, type Etap, type EtapyFirmy, type StanFirmy, type StanyKlientow } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { szukajFirm } from '@/lib/dashboard/szukaj-firm';
import { countLabel } from '@/lib/i18n/plural';

import { LinkKontroliJpk } from '../../_components/link-kontroli-jpk';
import { PrzypiszOsobe } from '../../_components/przypisz-osobe';
import { czegoBrakuje, etapyWiersza } from './braki';
import { Filtry } from './filtry';
import { ETAPY, EtapNieDotyczy, EtapNieznany, KropkaEtapu } from './kropka-etapu';
import { usePaczkaMiesiaca } from './paczka-miesiaca';
import { PasekZaznaczonych } from './pasek-zaznaczonych';
import { PrzyciskDokumenty } from './przycisk-dokumenty';
import { WyslijKlientom } from './wyslij-klientom';

const NAZWY_RODZAJU: Readonly<Record<BiuroStanMiesiacaRow['rodzaj'], string>> = {
  dzialalnosc: 'Działalność',
  spolka: 'Spółka',
};

type Wiersze = readonly BiuroStanMiesiacaRow[];

/** Co wiadomo o stanach miesiąca: policzone przez serwer i zapisane w tej karcie, zanim serwer policzył je od nowa. */
interface Stany {
  miesiac: string;
  /** `dla` to obietnica, z której przyszły. */
  policzone: { dla: Promise<StanyKlientow>; stany: StanyKlientow } | null;
  komplet: Readonly<Record<string, boolean>>;
  /** Firmy, którym właśnie wysłano kwoty. */
  wyslane: readonly string[];
}
const bezStanow = (miesiac: string): Stany => ({ miesiac, policzone: null, komplet: {}, wyslane: [] });

/**
 * Tablica miesiąca (Z-028). Wszyscy klienci są już na stronie, więc filtry
 * działają w przeglądarce, a adres tylko je pamięta: `replaceState` nie woła
 * serwera, a powrót z klienta oddaje ten sam widok. `trwa` rozstrzyga serwer.
 *
 * Stany (Z-117) dochodzą po chwili. Czekamy na nie w efekcie, a nie przez `use`: strona wstrzymana
 * na kilka sekund wstrzymałaby też filtry, bo Next zmienia adres w tym samym przejściu.
 */
export function TablicaKlientow({ wiersze, stany, uKlientow, osoby, widok: czyi, widokWysylki = czyi, miesiac, trwa }: {
  wiersze: Wiersze;
  stany: Promise<StanyKlientow>;
  /** Zdanie o kwotach, które ma klient, według firmy; `null`: nie udało się ich odczytać. */
  uKlientow: Readonly<Record<string, string>> | null;
  osoby: OsobyBiura;
  /** „Moi” albo „Wszyscy” (Z-180); wiersze są już z tego widoku. */
  widok: Widok | null;
  widokWysylki?: Widok | null;
  miesiac: string;
  trwa: boolean;
}) {
  const pathname = usePathname();
  const parametry = useSearchParams();
  const pole = useRef<HTMLInputElement>(null);
  const [wpis, setWpis] = useState(parametry.get('szukaj') ?? '');
  const [zapamietane, setZapamietane] = useState<Stany>(() => bezStanow(miesiac));
  // Tego wiersze z serwera nie niosą, więc zostaje do następnego wysłania albo zmiany miesiąca.
  const [bezPowiadomienia, setBezPowiadomienia] = useState<{ miesiac: string; firmy: readonly string[] }>({ miesiac, firmy: [] });

  useEffect(() => {
    let aktualne = true;
    const ustaw = (wynik: StanyKlientow) => {
      // Policzone na nowo zawsze wygrywają z tym, co zapisano w karcie.
      if (aktualne) setZapamietane({ ...bezStanow(miesiac), policzone: { dla: stany, stany: wynik } });
    };
    // Zerwane połączenie: firma bez wpisu ma stan „nieznany”.
    stany.then(ustaw, () => ustaw({}));
    return () => {
      aktualne = false;
    };
  }, [stany, miesiac]);

  // Nowy adres (zakładka, miesiąc, wstecz) ustawia pole. `parametry` potrafią być
  // o literę za polem, dlatego czytamy pasek adresu.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- adres jest źródłem spoza Reacta
    setWpis(new URLSearchParams(window.location.search).get('szukaj') ?? '');
  }, [parametry]);

  const zmienAdres = (zmiany: Readonly<Record<string, string>>) => {
    const nowe = new URLSearchParams(window.location.search);
    for (const [nazwa, wartosc] of Object.entries(zmiany)) {
      if (wartosc === '') nowe.delete(nazwa);
      else nowe.set(nazwa, wartosc);
    }
    const zapytanie = nowe.toString();
    window.history.replaceState(null, '', zapytanie ? `${pathname}?${zapytanie}` : pathname);
  };
  const szukaj = (tekst: string) => {
    setWpis(tekst);
    zmienAdres({ szukaj: tekst });
  };
  const wyczysc = () => {
    setWpis('');
    zmienAdres({ szukaj: '', rodzaj: '', stan: '' });
    pole.current?.focus();
  };

  // Inny miesiąc zaczyna od zera, także od tego, co przed chwilą zapisano w poprzednim.
  const { policzone, komplet, wyslane } = zapamietane.miesiac === miesiac ? zapamietane : bezStanow(miesiac);
  const zapamietaj = (zmien: (z: Stany) => Partial<Stany>) => setZapamietane((z) => (z.miesiac === miesiac ? { ...z, ...zmien(z) } : z));
  /** Komplet, który obowiązuje teraz, i stan, o ile policzono go z tym kompletem; `null`: jeszcze liczymy. */
  const zeStanem = (w: BiuroStanMiesiacaRow): { komplet: boolean; s: StanFirmy | null } => {
    // Firmy, której nie było w poprzednim widoku, stary wynik nie zna: jej stan dopiero się liczy.
    const s = policzone ? (policzone.stany[w.tenant_id] ?? (policzone.dla === stany ? NIEZNANY : null)) : null;
    // Wiersz bywa nowszy od stanów (właśnie przyszedł), a stany policzone z tego odczytu są nowsze od wiersza.
    const zSerwera = (policzone?.dla === stany ? s?.komplet : null) ?? w.dokumenty_komplet_o !== null;
    const teraz = komplet[w.tenant_id] ?? zSerwera;
    if (s === null || (s.komplet !== null && s.komplet !== teraz)) return { komplet: teraz, s: null };
    if (!wyslane.includes(w.tenant_id) || s.etapy === null) return { komplet: teraz, s };
    return { komplet: teraz, s: { ...s, stan: s.stan === 'do_wyslania' ? 'zatwierdzony' : s.stan, etapy: { ...s.etapy, kwoty: 'zrobione' } } };
  };
  const aktualne = wiersze.map((w) => ({ ...w, ...zeStanem(w) }));
  const liczymy = aktualne.some((w) => w.s === null);
  const oznaczZapisane = (tenantId: string, wartosc: boolean) =>
    zapamietaj((z) => ({ komplet: { ...z.komplet, [tenantId]: wartosc } }));

  const rodzaj = filtrZAdresu(RODZAJE, parametry.get('rodzaj'));
  const stan = filtrZAdresu(STANY, parametry.get('stan'));
  // Oznaczona firma zostaje na liście, choć nie pasuje już do filtra stanu. Bez tego
  // pod kursor wskoczyłby następny wiersz. Każda zmiana widoku zwalnia przypięte.
  const widok = JSON.stringify([miesiac, rodzaj, stan, wpis]);
  const [przypiete, setPrzypiete] = useState<{ widok: string; firmy: readonly string[] }>({ widok, firmy: [] });
  if (przypiete.widok !== widok) setPrzypiete({ widok, firmy: [] });
  const przypnij = (tenantId: string) => setPrzypiete((p) => ({ ...p, firmy: [...p.firmy, tenantId] }));

  const widoczne = szukajFirm(aktualne, wpis).filter(
    (w) =>
      (rodzaj === null || w.rodzaj === rodzaj) &&
      // Firma bez policzonego stanu zostaje na liście: nie wiadomo jeszcze, czy pasuje.
      (stan === null || w.s === null || w.s.stan === stan || przypiete.firmy.includes(w.tenant_id)),
  );
  const zawezone = rodzaj !== null || stan !== null || wpis.trim() !== '';

  // Z-180: w biurze jednoosobowym nie ma nazwisk ani zaznaczania. Zaznaczenie zostaje przy zmianie filtrów, a firma, która zniknęła z listy, wypada z niego.
  const kilkaOsob = (osoby?.length ?? 0) > 0;
  const opisy = opisyOsob(wiersze, osoby, czyi);
  const [zaznaczone, setZaznaczone] = useState<ReadonlySet<string>>(new Set());
  const zaznaczeni = kilkaOsob ? wiersze.filter((w) => zaznaczone.has(w.tenant_id)) : [];
  const zaznaczeniWidoczni = widoczne.filter((w) => zaznaczone.has(w.tenant_id)).length;
  const zaznacz = (firmy: readonly string[], tak: boolean) =>
    setZaznaczone((z) => {
      const nowe = new Set(z);
      for (const f of firmy) if (tak) nowe.add(f); else nowe.delete(f);
      return nowe;
    });

  // Osobnej flagi nie ma: bez `biuroEnabled` strona „Klienci” nie powstaje (`wymagajDostepuDoBiura`), a akcje odmawiają.
  const paczka = usePaczkaMiesiaca({
    miesiac,
    firmy: (zaznaczeni.length > 0 ? zaznaczeni : widoczne).map((w) => w.tenant_id),
    zaznaczone: zaznaczeni.length > 0,
    // Dopóki stany się liczą, filtr stanu pokazuje też klientów, którzy do niego nie pasują.
    wstrzymane: zaznaczeni.length === 0 && stan !== null && liczymy,
  });

  // Strona klienta oddaje je w „Wszyscy klienci” (Z-173).
  const filtry = filtryDoAdresu({ stan, rodzaj, szukaj: wpis, widok: czyi });
  const pozycje = widoczne.map((w) => ({
    w,
    href: adresKlienta(w.tenant_id, miesiac, filtry),
    prowadzi: opisy?.[w.tenant_id] ?? null,
    zaznaczenie: kilkaOsob ? (
      <Checkbox
        aria-label={`Zaznacz: ${w.nazwa}`}
        checked={zaznaczone.has(w.tenant_id)}
        onCheckedChange={(v) => zaznacz([w.tenant_id], v)}
      />
    ) : null,
    etapy: etapyWiersza(w, w.s, w.komplet),
    braki: czegoBrakuje(w, w.s),
    kontrolaJpk: w.s?.doKontroliJpk ? <LinkKontroliJpk tenantId={w.tenant_id} nazwa={w.nazwa} miesiac={miesiac} filtry={filtry} /> : null,
    // Po wysłaniu w tej karcie zdanie z serwera mówi jeszcze o poprzednich kwotach.
    uKlienta: wyslane.includes(w.tenant_id) ? undefined : uKlientow?.[w.tenant_id],
    bezPowiadomienia: bezPowiadomienia.miesiac === miesiac && bezPowiadomienia.firmy.includes(w.tenant_id),
    przycisk:
      // Działalność bez KSeF też: papierowe dokumenty to jedyna droga, żeby była gotowa.
      w.rodzaj === 'spolka' || !w.ksef_podlaczony || w.komplet ? (
        <PrzyciskDokumenty
          tenantId={w.tenant_id}
          nazwa={w.nazwa}
          miesiac={miesiac}
          komplet={w.komplet}
          onStart={() => przypnij(w.tenant_id)}
          onZapisane={(wartosc) => oznaczZapisane(w.tenant_id, wartosc)}
        />
      ) : null,
  }));

  return (
    <div className="flex flex-col gap-4">
      <Filtry
        pole={pole}
        wpis={wpis}
        rodzaj={rodzaj}
        stan={stan}
        onWpis={szukaj}
        onRodzaj={(v) => zmienAdres({ rodzaj: v })}
        onStan={(v) => zmienAdres({ stan: v })}
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-muted-foreground text-sm">
          {zawezone
            ? `Pokazano ${widoczne.length} z ${countLabel(wiersze.length, ['klienta', 'klientów', 'klientów'])}`
            : `Liczba klientów: ${wiersze.length}`}
          {liczymy ? '. Liczymy stan…' : ''}
        </p>
        {/* Kwoty zatwierdza się po końcu miesiąca, a spółkom ich się nie wysyła. */}
        {trwa ? null : (
          <div className="flex flex-wrap gap-3">
            {paczka.przycisk}
            {wiersze.some((w) => w.rodzaj === 'dzialalnosc') ? (
              <WyslijKlientom
                miesiac={miesiac}
                widok={widokWysylki}
                onWyslane={(wynik) => {
                  zapamietaj((z) => ({ wyslane: [...z.wyslane, ...wynik.wyslane.map((f) => f.tenantId)] }));
                  setBezPowiadomienia({ miesiac, firmy: wynik.bezPowiadomienia.map((f) => f.tenantId) });
                }}
              />
            ) : null}
          </div>
        )}
      </div>
      {paczka.postep}

      {uKlientow === null && wiersze.some((w) => w.rodzaj === 'dzialalnosc') ? (
        <p className="text-sm">Nie udało się sprawdzić, jakie kwoty mają klienci i czy je zapłacili. Odśwież stronę za chwilę.</p>
      ) : null}

      {kilkaOsob && osoby ? (
        <PasekZaznaczonych
          widoczni={widoczne.length}
          zaznaczeni={zaznaczeniWidoczni}
          ukryci={zaznaczeni.length - zaznaczeniWidoczni}
          wstrzymane={stan !== null && liczymy}
          onWszyscy={(tak) => zaznacz(widoczne.map((w) => w.tenant_id), tak)}
        >
          <PrzypiszOsobe
            firmy={zaznaczeni.map((w) => ({ tenantId: w.tenant_id, nazwa: w.nazwa }))}
            osoby={osoby}
            onZapisane={() => setZaznaczone(new Set())}
          />
        </PasekZaznaczonych>
      ) : null}

      {pozycje.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>Żaden klient nie pasuje</EmptyTitle>
            <EmptyDescription>Zmień filtry albo wpisz inną nazwę lub NIP, z kreskami lub bez.{czyi === 'moi' ? ' W widoku „Moi” nie ma klientów innych osób.' : ''}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button type="button" variant="outline" className="max-lg:min-h-[44px] [@media(pointer:coarse)]:min-h-[44px]" onClick={wyczysc}>
              Pokaż wszystkich
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          <Tabela pozycje={pozycje} />
          <Karty pozycje={pozycje} />
        </>
      )}
    </div>
  );
}

interface Pozycja {
  w: BiuroStanMiesiacaRow;
  href: string;
  /** Kto prowadzi klienta i pole do zaznaczenia; `null` w biurze jednoosobowym. */
  prowadzi: string | null;
  zaznaczenie: ReactNode;
  /** Bez policzonego stanu tylko dokumenty. */
  etapy: Pick<EtapyFirmy, 'dokumenty'> & Partial<EtapyFirmy>;
  braki: string;
  /** Link przy powodzie z kontroli JPK. */
  kontrolaJpk: ReactNode;
  uKlienta: string | undefined;
  /** Kwoty poszły, ale zapis powiadomienia się nie udał. */
  bezPowiadomienia: boolean;
  przycisk: ReactNode;
}

/** Miesiąca spółki nikt nie zatwierdza i nie wysyła jej kwot. */
const nieDotyczy = (w: BiuroStanMiesiacaRow, etap: Etap) => w.rodzaj === 'spolka' && (etap === 'zatwierdzenie' || etap === 'kwoty');

/** NIP nigdy nie łamie się w środku; na wąskiej tabeli rodzaj schodzi pod niego. */
function OpisFirmy({ w, prowadzi }: { w: BiuroStanMiesiacaRow; prowadzi: string | null }) {
  return (
    <>
      <p className="text-muted-foreground tabular-nums">
        <span className="whitespace-nowrap">NIP {w.nip}</span> · {NAZWY_RODZAJU[w.rodzaj]}
      </p>
      {prowadzi === null ? null : <p data-prowadzi className="text-muted-foreground [overflow-wrap:anywhere]">{prowadzi}</p>}
    </>
  );
}

function UKlienta({ zdanie }: { zdanie: string | undefined }) {
  return zdanie ? <span data-u-klienta className="text-muted-foreground block">{zdanie}</span> : null;
}

function BezPowiadomienia() {
  return (
    <span data-bez-powiadomienia className="block font-medium">
      Kwoty wysłane, ale klient nie dostał powiadomienia.
    </span>
  );
}

function Tabela({ pozycje }: { pozycje: readonly Pozycja[] }) {
  const router = useRouter();
  /** Cały wiersz prowadzi do klienta; klawiatura i czytnik mają link w nazwie. */
  const otworz = (e: MouseEvent<HTMLElement>, href: string) => {
    if ((e.target as Element).closest('a, button, [data-zaznaczenie]')) return;
    if (window.getSelection()?.toString()) return;
    router.push(href);
  };

  const zZaznaczaniem = pozycje.some((p) => p.zaznaczenie !== null);

  return (
    <div className="hidden lg:block">
      <Table>
        <TableHeader>
          <TableRow>
            {zZaznaczaniem ? <TableHead className="w-10"><span className="sr-only">Zaznaczenie</span></TableHead> : null}
            <TableHead>Klient</TableHead>
            {ETAPY.map(({ etap, nazwa }) => (
              <TableHead key={etap}>{nazwa}</TableHead>
            ))}
            <TableHead>Czego brakuje</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pozycje.map(({ w, href, prowadzi, zaznaczenie, etapy: stany, braki, kontrolaJpk, uKlienta, bezPowiadomienia, przycisk }) => (
            <TableRow key={w.tenant_id} className="h-14 cursor-pointer" onClick={(e) => otworz(e, href)}>
              {/* Chybione kliknięcie obok pola nie otwiera klienta. */}
              {zaznaczenie ? <TableCell data-zaznaczenie className="cursor-default">{zaznaczenie}</TableCell> : null}
              <TableCell className="min-w-52 whitespace-normal">
                <Link href={href} prefetch={false} className="font-medium [overflow-wrap:anywhere] hover:underline">
                  {w.nazwa}
                </Link>
                <OpisFirmy w={w} prowadzi={prowadzi} />
              </TableCell>
              {ETAPY.map(({ etap, nazwa }) => {
                const stan = stany[etap];
                return <TableCell key={etap}>{stan ? <KropkaEtapu etap={etap} nazwa={nazwa} stan={stan} /> : nieDotyczy(w, etap) ? <EtapNieDotyczy /> : <EtapNieznany />}</TableCell>;
              })}
              <TableCell className="whitespace-normal">
                {/* Przycisk stoi obok zdania, a w wąskiej tabeli przechodzi pod nie. */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-40 flex-1">
                    <span data-braki>
                      {braki}
                      {bezPowiadomienia ? <BezPowiadomienia /> : null}
                    </span>
                    {kontrolaJpk}
                    <UKlienta zdanie={uKlienta} />
                  </div>
                  {przycisk}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function Karty({ pozycje }: { pozycje: readonly Pozycja[] }) {
  return (
    <ul aria-label="Klienci" className="flex flex-col gap-3 lg:hidden">
      {pozycje.map(({ w, href, prowadzi, zaznaczenie, etapy: stany, braki, kontrolaJpk, uKlienta, bezPowiadomienia, przycisk }) => (
        <li key={w.tenant_id} className="bg-card relative flex flex-col gap-3 border p-4 text-sm">
          <div className="min-w-0">
            <Link href={href} prefetch={false} className="font-medium break-words after:absolute after:inset-0">
              {w.nazwa}
            </Link>
            <OpisFirmy w={w} prowadzi={prowadzi} />
          </div>
          {zaznaczenie ? <label className="relative z-10 flex min-h-[44px] w-fit items-center gap-2">{zaznaczenie} Zaznacz</label> : null}
          <p data-braki>{braki}</p>
          {kontrolaJpk}
          <UKlienta zdanie={uKlienta} />
          {bezPowiadomienia ? <BezPowiadomienia /> : null}
          <ul aria-label="Etapy" className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
            {ETAPY.map(({ etap, nazwa }) => {
              const stan = stany[etap];
              return stan ? (
                <li key={etap}>
                  <KropkaEtapu etap={etap} nazwa={nazwa} stan={stan} podpis />
                </li>
              ) : null;
            })}
          </ul>
          {przycisk ? <div className="relative z-10 w-fit">{przycisk}</div> : null}
        </li>
      ))}
    </ul>
  );
}
