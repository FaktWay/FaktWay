'use client';

import { useMemo, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { klucz, type DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import { BRAK_POTWIERDZEN, ocenJpk, POTWIERDZENIA, type GrupaPotwierdzen, type OcenaJpk, type PozycjaOceny, type Potwierdzenia } from '@/lib/biuro/ocena-jpk';
import { plural } from '@/lib/i18n/plural';

import { PoleWyjatku, PozycjaJpk, type Wyjatek } from './pozycja-jpk';

const GRUPY = Object.keys(POTWIERDZENIA) as GrupaPotwierdzen[];

/** Faktura jest w pliku z tą samą kwotą i brakuje jej tylko potwierdzenia biura. */
const samaCzeka = (p: PozycjaOceny) => p.czekaNa.length > 0 && p.plik !== null && !p.inneKwoty;

/** Każda porównana faktura jest zgodna i plik nie ma wierszy, do których brakuje faktury. */
const bezRoznic = ({ liczby: l, brakujePotwierdzen }: OcenaJpk) =>
  l.razem > 0 && brakujePotwierdzen.length === 0 && l.wierszeDoSprawdzenia === 0 && (l.tejSamejKwoty ?? l.zgodne) === l.razem;

/** Ocena według reguły R-0092-v8, liczona w przeglądarce od nowa po każdej odpowiedzi biura. */
export function WynikJpk({ dopasowanie }: { dopasowanie: DopasowanieJpk }) {
  const [potwierdzenia, setPotwierdzenia] = useState<Potwierdzenia>(BRAK_POTWIERDZEN);
  const ocena = useMemo(() => ocenJpk(dopasowanie, potwierdzenia), [dopasowanie, potwierdzenia]);
  const spolka = ocena.tryb === 'ocena';

  const wyjatki = new Set(potwierdzenia.wyjatki.map(klucz));
  const wyjatekDla = (numer: string): Wyjatek => ({
    jest: wyjatki.has(klucz(numer)),
    zmien: (jest) => setPotwierdzenia((p) => ({ ...p, wyjatki: jest ? [...p.wyjatki, numer] : p.wyjatki.filter((n) => klucz(n) !== klucz(numer)) })),
  });

  const lista = (pozycje: readonly PozycjaOceny[], zWyjatkiem = spolka) => (
    <ul className="divide-y">
      {pozycje.map((p) => (
        <PozycjaJpk
          key={`${p.rejestr}-${p.numerKsef ?? `lp-${p.wiersze[0]?.lp}`}`}
          pozycja={p}
          wyjatek={zWyjatkiem && p.numerKsef !== null ? wyjatekDla(p.numerKsef) : null}
        />
      ))}
    </ul>
  );

  const z = (warunek: (p: PozycjaOceny) => boolean) => ocena.faktury.filter(warunek);
  const bledy = z((p) => p.wynik === 'blad' || p.wynik === 'niezgodne_kwoty');
  const doSprawdzenia = z((p) => p.wynik === 'do_sprawdzenia' && !samaCzeka(p));
  const czekaja = z(samaCzeka);
  const zgodne = z((p) => p.wynik === 'zgodne' || p.wynik === null);
  const informacje = z((p) => p.wynik === 'informacja');

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2" aria-live="polite">
        <h2 data-podsumowanie className="text-2xl font-semibold">{ocena.podsumowanie}</h2>
        {ocena.brakujePotwierdzen.length > 0 ? (
          <p className="text-sm">
            Żeby ocenić wszystkie faktury, potwierdź jeszcze: {ocena.brakujePotwierdzen.map((g) => POTWIERDZENIA[g].tytul).join(', ')}.
          </p>
        ) : null}
        {bezRoznic(ocena) ? (
          <p data-bez-roznic className="text-sm">
            Bez różnic: każda porównana faktura z KSeF jest w pliku {spolka ? 'za właściwy miesiąc i ' : ''}z tą samą kwotą.
          </p>
        ) : null}
        {spolka ? null : <p className="text-muted-foreground text-sm">Dla tej firmy program porównuje tylko numery KSeF i kwoty. Miesiąca faktury nie ocenia.</p>}
      </div>

      {spolka ? (
        <section data-sekcja="potwierdzenia" aria-labelledby="potwierdzenia-jpk" className="flex flex-col gap-2">
          <h3 id="potwierdzenia-jpk" className="text-sm font-medium">Potwierdzenia biura</h3>
          <p className="text-muted-foreground text-sm">
            Tego program nie widzi na fakturach. Zaznacz, gdy wszystkie punkty są prawdziwe. Fakturę, której coś z tego nie dotyczy, zaznacz osobno na liście.
          </p>
          <div className="grid gap-3 lg:grid-cols-3">
            {GRUPY.map((g) => (
              <div key={g} className="bg-card flex flex-col gap-2 border p-4 text-sm">
                <label className="flex cursor-pointer items-center gap-2 font-medium">
                  <Checkbox
                    aria-label={`Potwierdzam: ${POTWIERDZENIA[g].tytul}`}
                    checked={potwierdzenia[g]}
                    onCheckedChange={(v) => setPotwierdzenia((p) => ({ ...p, [g]: v === true }))}
                  />
                  Potwierdzam: {POTWIERDZENIA[g].tytul}
                </label>
                <ul className="text-muted-foreground list-disc space-y-1 pl-5">
                  {POTWIERDZENIA[g].punkty.map((punkt) => <li key={punkt}>{punkt}</li>)}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {bledy.length > 0 ? <Sekcja id="bledy" tytul={`Błędy i niezgodne kwoty (${bledy.length})`}>{lista(bledy)}</Sekcja> : null}

      {doSprawdzenia.length + czekaja.length + ocena.wierszePliku.length > 0 ? (
        <Sekcja id="do-sprawdzenia" tytul={`Do sprawdzenia (${doSprawdzenia.length + czekaja.length + ocena.wierszePliku.length})`}>
          {lista(doSprawdzenia)}
          {lista(ocena.wierszePliku, false)}
          {czekaja.length > 0 ? (
            <Zwinieta tytul={`${czekaja.length} ${plural(czekaja.length, ['faktura jest w pliku z tą samą kwotą i czeka', 'faktury są w pliku z tą samą kwotą i czekają', 'faktur jest w pliku z tą samą kwotą i czeka'])} na potwierdzenie`}>
              {() => lista(czekaja)}
            </Zwinieta>
          ) : null}
        </Sekcja>
      ) : null}

      {zgodne.length > 0 ? (
        <Sekcja id="zgodne">
          <Zwinieta tytul={`${spolka ? 'Zgodne' : 'Ta sama kwota'} (${zgodne.length})`}>{() => lista(zgodne)}</Zwinieta>
        </Sekcja>
      ) : null}

      {ocena.pozaMiesiacem.length > 0 ? (
        <Sekcja id="poza-miesiacem">
          <Zwinieta tytul={`Faktury z innego miesiąca, których nie ma w tym pliku (${ocena.pozaMiesiacem.length})`}>
            {() => (
              <ul className="divide-y">
                {ocena.pozaMiesiacem.map((f) => (
                  <li key={`${f.rejestr}-${f.numerKsef}`} className="flex flex-col gap-1 px-4 py-3 text-sm [overflow-wrap:anywhere]">
                    <span className="font-medium">{f.numerDokumentu ?? f.numerKsef}{f.kontrahent ? `, ${f.kontrahent}` : ''}</span>
                    <span>{f.tekst}</span>
                    {f.numerDokumentu ? <span className="text-muted-foreground">Numer KSeF {f.numerKsef}</span> : null}
                    {spolka ? <PoleWyjatku nazwa={f.numerDokumentu ?? f.numerKsef} wyjatek={wyjatekDla(f.numerKsef)} /> : null}
                  </li>
                ))}
              </ul>
            )}
          </Zwinieta>
        </Sekcja>
      ) : null}

      {informacje.length > 0 ? (
        <Sekcja id="informacje">
          <Zwinieta tytul={`Informacje (${informacje.length})`}>{() => lista(informacje)}</Zwinieta>
        </Sekcja>
      ) : null}
    </div>
  );
}

function Sekcja({ id, tytul, children }: { id: string; tytul?: string; children: ReactNode }) {
  return (
    <section data-sekcja={id} className="flex flex-col gap-2">
      {tytul ? <h3 className="text-sm font-medium">{tytul}</h3> : null}
      <div className="bg-card divide-y border">{children}</div>
    </section>
  );
}

/** Zwinięta treść nie jest nawet rysowana: plik miewa tysiące faktur, a każda ma pole wyboru. */
function Zwinieta({ tytul, children }: { tytul: string; children: () => ReactNode }) {
  const [otwarta, setOtwarta] = useState(false);
  return (
    <div>
      <Button type="button" variant="ghost" className="h-auto w-full justify-between px-4 py-3 text-sm whitespace-normal" aria-expanded={otwarta} onClick={() => setOtwarta((o) => !o)}>
        <span className="text-left">{tytul}</span>
        <span aria-hidden>{otwarta ? 'Zwiń' : 'Pokaż'}</span>
      </Button>
      {otwarta ? children() : null}
    </div>
  );
}
