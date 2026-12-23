'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PARAMETR_MIESIACA, etapy, stanKlienta } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { szukajFirm } from '@/lib/dashboard/szukaj-firm';
import { countLabel } from '@/lib/i18n/plural';

import { czegoBrakuje } from './braki';
import { Filtry, RODZAJE, STANY, filtrZAdresu } from './filtry';
import { ETAPY, KropkaEtapu } from './kropka-etapu';
import { PrzyciskDokumenty } from './przycisk-dokumenty';

const NAZWY_RODZAJU: Readonly<Record<BiuroStanMiesiacaRow['rodzaj'], string>> = {
  dzialalnosc: 'Działalność',
  spolka: 'Spółka',
};

type Wiersze = readonly BiuroStanMiesiacaRow[];

/**
 * Tablica miesiąca (Z-028). Wszyscy klienci są już na stronie, więc filtry
 * działają w przeglądarce, a adres tylko je pamięta: `replaceState` nie woła
 * serwera, a powrót z klienta oddaje ten sam widok.
 */
export function TablicaKlientow({ wiersze, miesiac }: { wiersze: Wiersze; miesiac: string }) {
  const pathname = usePathname();
  const parametry = useSearchParams();
  const pole = useRef<HTMLInputElement>(null);
  const [wpis, setWpis] = useState(parametry.get('szukaj') ?? '');
  // Zapisane przed nowym odczytem; nowe wiersze z serwera zawsze wygrywają.
  const [zapisane, setZapisane] = useState<{ dla: Wiersze; komplet: Readonly<Record<string, boolean>> }>({ dla: wiersze, komplet: {} });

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

  const komplet = zapisane.dla === wiersze ? zapisane.komplet : {};
  const aktualne = wiersze.map((w) =>
    w.tenant_id in komplet ? { ...w, dokumenty_komplet_o: komplet[w.tenant_id] ? 'zapisane' : null } : w,
  );
  const oznaczZapisane = (tenantId: string, wartosc: boolean) =>
    setZapisane((s) => ({ dla: wiersze, komplet: { ...(s.dla === wiersze ? s.komplet : {}), [tenantId]: wartosc } }));

  const rodzaj = filtrZAdresu(RODZAJE, parametry.get('rodzaj'));
  const stan = filtrZAdresu(STANY, parametry.get('stan'));
  const widoczne = szukajFirm(aktualne, wpis).filter(
    (w) => (rodzaj === null || w.rodzaj === rodzaj) && (stan === null || stanKlienta(w) === stan),
  );
  const zawezone = rodzaj !== null || stan !== null || wpis.trim() !== '';

  const pozycje = widoczne.map((w) => ({
    w,
    href: `/biuro/klient/${w.tenant_id}?${PARAMETR_MIESIACA}=${miesiac}`,
    etapy: etapy(w),
    braki: czegoBrakuje(w),
    przycisk:
      w.rodzaj === 'spolka' ? (
        <PrzyciskDokumenty
          tenantId={w.tenant_id}
          nazwa={w.nazwa}
          miesiac={miesiac}
          komplet={w.dokumenty_komplet_o !== null}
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
      <p role="status" className="text-muted-foreground text-sm">
        {zawezone
          ? `Pokazano ${widoczne.length} z ${countLabel(wiersze.length, ['klienta', 'klientów', 'klientów'])}`
          : `Liczba klientów: ${wiersze.length}`}
      </p>

      {pozycje.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>Żaden klient nie pasuje</EmptyTitle>
            <EmptyDescription>Zmień filtry albo wpisz inną nazwę lub NIP, z kreskami lub bez.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button type="button" variant="outline" className="[@media(pointer:coarse)]:h-11" onClick={wyczysc}>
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
  etapy: ReturnType<typeof etapy>;
  braki: string;
  przycisk: ReactNode;
}

function Tabela({ pozycje }: { pozycje: readonly Pozycja[] }) {
  const router = useRouter();
  /** Cały wiersz prowadzi do klienta; klawiatura i czytnik mają link w nazwie. */
  const otworz = (e: MouseEvent<HTMLElement>, href: string) => {
    if ((e.target as Element).closest('a, button')) return;
    if (window.getSelection()?.toString()) return;
    router.push(href);
  };

  return (
    <div className="hidden lg:block">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Klient</TableHead>
            <TableHead>Rodzaj</TableHead>
            {ETAPY.map(({ etap, nazwa }) => (
              <TableHead key={etap}>{nazwa}</TableHead>
            ))}
            <TableHead>Czego brakuje</TableHead>
            <TableHead>
              <span className="sr-only">Działanie</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pozycje.map(({ w, href, etapy: stany, braki, przycisk }) => (
            <TableRow key={w.tenant_id} className="h-14 cursor-pointer" onClick={(e) => otworz(e, href)}>
              <TableCell className="max-w-56 whitespace-normal">
                <Link href={href} prefetch={false} className="font-medium break-words hover:underline">
                  {w.nazwa}
                </Link>
                <span className="text-muted-foreground block tabular-nums">NIP {w.nip}</span>
              </TableCell>
              <TableCell>{NAZWY_RODZAJU[w.rodzaj]}</TableCell>
              {ETAPY.map(({ etap, nazwa }) => (
                <TableCell key={etap}>
                  <KropkaEtapu etap={etap} nazwa={nazwa} stan={stany[etap]} />
                </TableCell>
              ))}
              <TableCell data-braki className="min-w-48 whitespace-normal">
                {braki}
              </TableCell>
              <TableCell className="text-right">{przycisk}</TableCell>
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
      {pozycje.map(({ w, href, etapy: stany, braki, przycisk }) => (
        <li key={w.tenant_id} className="bg-card relative flex flex-col gap-3 border p-4 text-sm">
          <div className="min-w-0">
            <Link href={href} prefetch={false} className="font-medium break-words after:absolute after:inset-0">
              {w.nazwa}
            </Link>
            <p className="text-muted-foreground tabular-nums">
              NIP {w.nip} · {NAZWY_RODZAJU[w.rodzaj]}
            </p>
          </div>
          <p data-braki>{braki}</p>
          <ul aria-label="Etapy" className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
            {ETAPY.map(({ etap, nazwa }) => (
              <li key={etap}>
                <KropkaEtapu etap={etap} nazwa={nazwa} stan={stany[etap]} podpis />
              </li>
            ))}
          </ul>
          {przycisk ? <div className="relative z-10 w-fit">{przycisk}</div> : null}
        </li>
      ))}
    </ul>
  );
}
