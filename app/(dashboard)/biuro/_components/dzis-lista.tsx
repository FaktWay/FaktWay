import Link from 'next/link';

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { PARAMETR_MIESIACA, stanKlienta, type StanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { countLabel, plural } from '@/lib/i18n/plural';

type Grupa = 'do_decyzji' | 'czeka' | 'brak_dokumentow' | 'bez_ksef';

/** Kolejność grup to kolejność pracy. */
const GRUPY: readonly { id: Grupa; nazwa: string }[] = [
  { id: 'do_decyzji', nazwa: 'Do decyzji' },
  { id: 'czeka', nazwa: 'Czeka na odpowiedź' },
  { id: 'brak_dokumentow', nazwa: 'Brak dokumentów' },
  { id: 'bez_ksef', nazwa: 'Bez podłączonego KSeF' },
];

function maNoweSprawy(w: BiuroStanMiesiacaRow): boolean {
  return w.zatwierdzono_o !== null && (w.pytania_otwarte > 0 || w.koszty_do_opisania > 0);
}

/**
 * Stan na ekranie „Dziś”: reguła `stanKlienta`, tylko że zatwierdzony miesiąc
 * z nowym pytaniem albo kosztem znów wymaga pracy, więc nie może zniknąć.
 */
export function stanNaDzis(w: BiuroStanMiesiacaRow): StanKlienta {
  return stanKlienta(maNoweSprawy(w) ? { ...w, zatwierdzono_o: null } : w);
}

/** Jedna grupa na firmę, więc firma jest na liście najwyżej raz. `null`: nie ma nic do zrobienia. */
function grupaFirmy(w: BiuroStanMiesiacaRow): Grupa | null {
  const stan = stanNaDzis(w);
  if (stan === 'zatwierdzony') return null;
  if (stan === 'gotowy') return w.ksef_podlaczony ? null : 'bez_ksef';
  return stan;
}

/** Chwila najstarszego pytania; brak albo zła data to `null`. */
function czasPytania(w: BiuroStanMiesiacaRow): number | null {
  const czas = w.najstarsze_pytanie_o === null ? Number.NaN : Date.parse(w.najstarsze_pytanie_o);
  return Number.isNaN(czas) ? null : czas;
}

/** Najstarsze pytanie pierwsze; bez daty na końcu, a równe zostają w kolejności z bazy (po nazwie). */
function odNajstarszego(a: BiuroStanMiesiacaRow, b: BiuroStanMiesiacaRow): number {
  return (czasPytania(a) ?? Number.MAX_SAFE_INTEGER) - (czasPytania(b) ?? Number.MAX_SAFE_INTEGER);
}

/** Dni kalendarzowe w Warszawie, nie pełne doby. */
function dniOd(chwila: number, dzis: string): number {
  return Math.max(0, Math.round((Date.parse(dzis) - Date.parse(todayInWarsaw(new Date(chwila)))) / 86_400_000));
}

function doOpisania(w: BiuroStanMiesiacaRow): string {
  return `opisania ${countLabel(w.koszty_do_opisania, ['koszt', 'koszty', 'kosztów'])}`;
}

function zdaniePytan(w: BiuroStanMiesiacaRow, dzis: string): string {
  const pytania = `${countLabel(w.pytania_otwarte, ['pytanie', 'pytania', 'pytań'])} do klienta`;
  const koszty = w.koszty_do_opisania > 0 ? `; do ${doOpisania(w)}` : '';
  const od = czasPytania(w);
  if (od === null) return `${pytania}, ${plural(w.pytania_otwarte, ['czeka', 'czekają', 'czeka'])} na odpowiedź${koszty}`;
  const dni = dniOd(od, dzis);
  return `${pytania}, ${dni === 0 ? 'zadane dzisiaj' : `najstarsze czeka ${countLabel(dni, ['dzień', 'dni', 'dni'])}`}${koszty}`;
}

function coDoZrobienia(grupa: Grupa, w: BiuroStanMiesiacaRow, dzis: string): string {
  switch (grupa) {
    case 'do_decyzji':
      return `Do ${doOpisania(w)}`;
    case 'czeka':
      return zdaniePytan(w, dzis);
    case 'brak_dokumentow':
      return 'Dokumenty nie są oznaczone jako kompletne';
    case 'bez_ksef':
      return 'Klient nie ma podłączonego KSeF';
  }
}

/**
 * Lista pracy biura. Firma gotowa albo zatwierdzona nie zajmuje wiersza, jest
 * tylko w liczbie pod listą. Zatwierdzona z nową sprawą wraca na listę. `dzis` to RRRR-MM-DD w Warszawie.
 */
export function DzisLista({ wiersze, miesiac, dzis }: { wiersze: readonly BiuroStanMiesiacaRow[]; miesiac: string; dzis: string }) {
  const grupy = GRUPY.map((g) => {
    const firmy = wiersze.filter((w) => grupaFirmy(w) === g.id);
    return { ...g, firmy: g.id === 'czeka' ? firmy.sort(odNajstarszego) : firmy };
  }).filter((g) => g.firmy.length > 0);
  const pozaLista = wiersze.length - grupy.reduce((suma, g) => suma + g.firmy.length, 0);

  return (
    <div className="flex flex-col gap-6">
      {grupy.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>Nie ma nic do zrobienia</EmptyTitle>
            <EmptyDescription>Każdy klient ma ten miesiąc gotowy albo zatwierdzony.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {grupy.map((g) => (
        <section key={g.id} aria-labelledby={`dzis-${g.id}`} className="flex flex-col gap-2">
          <h2 id={`dzis-${g.id}`} className="text-sm font-medium">
            {g.nazwa} <span className="text-muted-foreground font-normal">({g.firmy.length})</span>
          </h2>
          <ul className="bg-card divide-y border">
            {g.firmy.map((w) => (
              <li key={w.tenant_id} className="hover:bg-muted/50 relative flex flex-col gap-0.5 px-4 py-3">
                <Link
                  href={`/biuro/klient/${w.tenant_id}?${PARAMETR_MIESIACA}=${miesiac}`}
                  prefetch={false}
                  className="text-sm font-medium break-words outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring"
                >
                  {w.nazwa}
                </Link>
                <p className="text-muted-foreground text-sm">
                  {coDoZrobienia(g.id, w, dzis)}
                  {maNoweSprawy(w) ? '; miesiąc jest już zatwierdzony' : null}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {pozaLista > 0 ? (
        <Link
          href={`/biuro/klienci?${PARAMETR_MIESIACA}=${miesiac}`}
          prefetch={false}
          className="text-muted-foreground hover:text-foreground w-fit py-1 text-sm underline underline-offset-4"
        >
          {countLabel(pozaLista, ['klient', 'klienci', 'klientów'])} z miesiącem gotowym albo zatwierdzonym
        </Link>
      ) : null}
    </div>
  );
}
