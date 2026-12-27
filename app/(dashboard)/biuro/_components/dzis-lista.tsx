import type { ReactNode } from 'react';
import Link from 'next/link';

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { PARAMETR_MIESIACA, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { monthLabel } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { countLabel, plural } from '@/lib/i18n/plural';

import { czegoBrakuje, iJeszcze, LICZYMY } from '../klienci/_components/braki';
import { DzisGrupa } from './dzis-grupa';
import type { FirmaZeStanem } from './dzis-podsumowanie';
import { LinkKontroliJpk } from './link-kontroli-jpk';

/** Grupa to stan firmy, więc firma jest na liście najwyżej raz. Kolejność grup to kolejność pracy. */
const GRUPY: readonly { id: StanKlienta; nazwa: string }[] = [
  { id: 'do_decyzji', nazwa: 'Do decyzji' },
  { id: 'do_ponownego', nazwa: 'Do ponownego zatwierdzenia' },
  { id: 'czeka', nazwa: 'Czeka na klienta' },
  { id: 'brak_dokumentow', nazwa: 'Brak dokumentów' },
  { id: 'do_wyslania', nazwa: 'Do wysłania' },
  { id: 'nieznany', nazwa: 'Nie udało się sprawdzić' },
];

/** Chwila najstarszego pytania; brak albo zła data to `null`. */
function czasPytania({ s }: FirmaZeStanem): number | null {
  const czas = s.najstarszePytanie === null ? Number.NaN : Date.parse(s.najstarszePytanie);
  return Number.isNaN(czas) ? null : czas;
}

/** Najstarsze pytanie pierwsze; bez daty na końcu, a równe zostają w kolejności z bazy (po nazwie). */
function odNajstarszego(a: FirmaZeStanem, b: FirmaZeStanem): number {
  return (czasPytania(a) ?? Number.MAX_SAFE_INTEGER) - (czasPytania(b) ?? Number.MAX_SAFE_INTEGER);
}

/** Dni kalendarzowe w Warszawie, nie pełne doby. */
function dniOd(chwila: number, dzis: string): number {
  return Math.max(0, Math.round((Date.parse(dzis) - Date.parse(todayInWarsaw(new Date(chwila)))) / 86_400_000));
}

/** Jedyna różnica wobec tablicy: przy pytaniach „Dziś” mówi, od ilu dni czekają. */
function zdaniePytan(w: FirmaZeStanem, dzis: string): string {
  const { pytania, pozostale, zatwierdzony } = w.s;
  const ile = `${countLabel(pytania, ['pytanie', 'pytania', 'pytań'])} do klienta`;
  const reszta = `${zatwierdzony ? '; miesiąc jest już zatwierdzony' : ''}.${iJeszcze(pozostale)}`;
  const od = czasPytania(w);
  if (od === null) return `${ile}, ${plural(pytania, ['czeka', 'czekają', 'czeka'])} na odpowiedź${reszta}`;
  const dni = dniOd(od, dzis);
  const czeka = `${pytania > 1 ? 'najstarsze ' : ''}czeka ${countLabel(dni, ['dzień', 'dni', 'dni'])}`;
  return `${ile}, ${dni === 0 ? 'zadane dzisiaj' : czeka}${reszta}`;
}

/** „5 klientów z miesiącem gotowym…”; miesiąc, który trwa, nie jest gotowy, więc zostaje sam brak spraw. */
function opisPozaLista(firmy: readonly FirmaZeStanem[], trwa: boolean): string {
  const ile = countLabel(firmy.length, ['klient', 'klienci', 'klientów']);
  if (!trwa) return `${ile} z miesiącem gotowym albo zatwierdzonym`;
  return `${ile} bez otwartych spraw${firmy.some((w) => w.s.zatwierdzony) ? ' albo z miesiącem zatwierdzonym' : ''}`;
}

/** Lista pracy bez wierszy: miesiąc trwa, działalności czekają na zatwierdzenie albo naprawdę nie ma nic. */
function PustaLista({ firmy, miesiac, trwa, inneSprawy, filtry }: Omit<DzisListaProps, 'dzis' | 'osoby'>) {
  // Spółek się nie zatwierdza (Z-035), więc na nic nie czekają.
  const dzialalnosci = firmy.filter((w) => w.rodzaj === 'dzialalnosc');
  const doZatwierdzenia = dzialalnosci.filter((w) => w.s.stan === 'gotowy').length;
  // Ukrywa się tylko „Nie ma nic do zrobienia”: trwający miesiąc i czekające działalności to dalej prawda.
  if (inneSprawy && !trwa && doZatwierdzenia === 0) return null;
  // Nad listą stoi wtedy wiersz „Starsze miesiące” (`DzisStarszePytania`), więc „nic” dotyczy tylko wybranego miesiąca.
  let tytul = firmy.some(({ s }) => s.starsze.najstarszyMiesiac !== null || s.starsze.niepelne) ? `Za ${monthLabel(miesiac)} nie ma nic do zrobienia` : 'Nie ma nic do zrobienia';
  // Poza listą są tylko „gotowy”, „trwa” i „zatwierdzony”, więc tutaj każda działalność ma aktualne i wysłane kwoty.
  let opis: ReactNode = dzialalnosci.length > 0 ? 'Każda działalność ma aktualne i wysłane kwoty.' : 'Każda spółka ma komplet dokumentów.';
  if (trwa) {
    tytul = inneSprawy ? 'Poza tym na razie niczego nie brakuje' : 'Na razie niczego nie brakuje';
    opis = 'Miesiąc jeszcze trwa, więc mogą dojść nowe dokumenty.';
  } else if (doZatwierdzenia > 0) {
    const czeka = plural(doZatwierdzenia, ['czeka', 'czekają', 'czeka']);
    tytul = `${countLabel(doZatwierdzenia, ['działalność', 'działalności', 'działalności'])} ${czeka} na zatwierdzenie`;
    opis = (
      <Link href={`/biuro/klienci?${PARAMETR_MIESIACA}=${miesiac}&stan=gotowy&rodzaj=dzialalnosc${filtry}`} prefetch={false}>
        Pokaż na liście klientów
      </Link>
    );
  }
  return (
    <Empty className="border">
      <EmptyHeader>
        <EmptyTitle>{tytul}</EmptyTitle>
        <EmptyDescription>{opis}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

interface WspolneWiersza {
  miesiac: string;
  /** Wybrany widok jako koniec adresu (Z-180). */
  filtry: string;
  /** Zdanie o osobie prowadzącej według firmy (`opisyOsob`). */
  osoby: Readonly<Record<string, string>> | null;
}

/** Firma z linkiem do jej miesiąca i jednym zdaniem. */
function Wiersz({ w, miesiac, filtry, osoby, zdanie, doKontroliJpk = false }: WspolneWiersza & { w: BiuroStanMiesiacaRow; zdanie: string; doKontroliJpk?: boolean }) {
  return (
    <li className="hover:bg-muted/50 relative flex flex-col gap-0.5 px-4 py-3">
      <Link
        href={`/biuro/klient/${w.tenant_id}?${PARAMETR_MIESIACA}=${miesiac}${filtry}`}
        prefetch={false}
        className="text-sm font-medium break-words outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring"
      >
        {w.nazwa}
      </Link>
      <p className="text-muted-foreground text-sm">{zdanie}</p>
      {osoby?.[w.tenant_id] ? <p data-prowadzi className="text-muted-foreground text-sm [overflow-wrap:anywhere]">{osoby[w.tenant_id]}</p> : null}
      {doKontroliJpk ? <p className="text-sm"><LinkKontroliJpk tenantId={w.tenant_id} nazwa={w.nazwa} miesiac={miesiac} filtry={filtry} /></p> : null}
    </li>
  );
}

const LINK = 'text-muted-foreground hover:text-foreground w-fit py-1 text-sm underline underline-offset-4';
const KOLUMNA = 'flex min-w-0 flex-col gap-6 xl:flex-1';

/** Zanim stany się policzą: same firmy, bez żadnego stanu. */
export function DzisLiczymy({ wiersze, ...wspolne }: WspolneWiersza & { wiersze: readonly BiuroStanMiesiacaRow[] }) {
  return (
    <div className={KOLUMNA}>
      <section aria-labelledby="dzis-liczymy" className="flex flex-col gap-2">
        <h2 id="dzis-liczymy" className="text-sm font-medium">
          Klienci <span className="text-muted-foreground font-normal">({wiersze.length})</span>
        </h2>
        <DzisGrupa id="liczymy" nazwa="Klienci" pozycje={wiersze.map((w) => <Wiersz key={w.tenant_id} w={w} {...wspolne} zdanie={LICZYMY} />)} />
      </section>
    </div>
  );
}

interface DzisListaProps extends WspolneWiersza {
  firmy: readonly FirmaZeStanem[];
  /** Z serwera (`miesiacTrwa`). */
  trwa: boolean;
  /** RRRR-MM-DD w Warszawie. */
  dzis: string;
  /** Nad listą stoją sprawy spoza miesiąca (samochód z innego kraju UE), więc „Nie ma nic do zrobienia” byłoby nieprawdą. */
  inneSprawy: boolean;
}

/**
 * Lista pracy biura. Firma bez otwartych spraw nie zajmuje wiersza, jest tylko
 * w liczbie pod listą. Zatwierdzona z nową sprawą wraca na listę.
 */
export function DzisLista({ firmy: wszystkie, miesiac, trwa, dzis, inneSprawy, filtry, osoby }: DzisListaProps) {
  const grupy = GRUPY.map((g) => {
    const firmy = wszystkie.filter((w) => w.s.stan === g.id);
    return { ...g, firmy: g.id === 'czeka' ? firmy.sort(odNajstarszego) : firmy };
  }).filter((g) => g.firmy.length > 0);
  const naLiscie = new Set(grupy.flatMap((g) => g.firmy));
  const pozaLista = wszystkie.filter((w) => !naLiscie.has(w));

  return (
    <div className={KOLUMNA}>
      {grupy.length === 0 ? <PustaLista firmy={wszystkie} miesiac={miesiac} trwa={trwa} inneSprawy={inneSprawy} filtry={filtry} /> : null}
      {grupy.map((g) => (
        <section key={`${miesiac}${filtry}-${g.id}`} aria-labelledby={`dzis-${g.id}`} className="flex flex-col gap-2">
          <h2 id={`dzis-${g.id}`} className="text-sm font-medium">
            {g.nazwa} <span className="text-muted-foreground font-normal">({g.firmy.length})</span>
          </h2>
          <DzisGrupa
            id={g.id}
            nazwa={g.nazwa}
            pozycje={g.firmy.map((w) => (
              <Wiersz key={w.tenant_id} w={w} miesiac={miesiac} filtry={filtry} osoby={osoby} zdanie={g.id === 'czeka' ? zdaniePytan(w, dzis) : czegoBrakuje(w, w.s)} doKontroliJpk={w.s.doKontroliJpk} />
            ))}
          />
          {/* Kwoty wysyła się wszystkim naraz, a przycisk jest tylko na liście klientów. */}
          {g.id === 'do_wyslania' ? (
            <Link href={`/biuro/klienci?${PARAMETR_MIESIACA}=${miesiac}&stan=do_wyslania${filtry}`} prefetch={false} className={LINK}>
              Wyślij z listy klientów
            </Link>
          ) : null}
        </section>
      ))}
      {pozaLista.length > 0 ? (
        <Link href={`/biuro/klienci?${PARAMETR_MIESIACA}=${miesiac}${filtry}`} prefetch={false} className={LINK}>
          {opisPozaLista(pozaLista, trwa)}
        </Link>
      ) : null}
    </div>
  );
}
