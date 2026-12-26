'use client';

import { useMemo, useState, type ReactNode } from 'react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { klucz, type DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import { BRAK_POTWIERDZEN, ocenJpk, POTWIERDZENIA, type GrupaPotwierdzen, type OcenaJpk, type PozycjaOceny, type Potwierdzenia } from '@/lib/biuro/ocena-jpk';
import { plural } from '@/lib/i18n/plural';
import { cn } from '@/lib/utils';

import { PoleWyjatku, PozycjaJpk, type Wyjatek } from './pozycja-jpk';

const GRUPY = Object.keys(POTWIERDZENIA) as GrupaPotwierdzen[];

type Miejsce = 'bledy' | 'doSprawdzenia' | 'czekaja' | 'zgodne' | 'informacje';

/** Każda faktura ma dokładnie jedno miejsce na ekranie; czego nie da się przypisać, to „do sprawdzenia”. */
function miejsce(p: PozycjaOceny): Miejsce {
  const taSamaKwota = p.plik !== null && !p.inneKwoty;
  if (p.wynik === 'blad' || p.wynik === 'niezgodne_kwoty') return 'bledy';
  if (p.wynik === 'informacja') return 'informacje';
  if (p.wynik === 'zgodne') return 'zgodne';
  // Bez oceny (działalność) o miejscu mówi samo dopasowanie: faktura jest w pliku z tą samą kwotą albo nie.
  if (p.wynik === null) return taSamaKwota ? 'zgodne' : 'doSprawdzenia';
  // Brakuje jej tylko potwierdzenia biura.
  return p.czekaNa.length > 0 && taSamaKwota && !p.innyNumer ? 'czekaja' : 'doSprawdzenia';
}

/** Każda porównana faktura jest zgodna i plik nie ma wierszy, do których brakuje faktury. */
const bezRoznic = ({ liczby: l, brakujePotwierdzen }: OcenaJpk) =>
  l.razem > 0 && brakujePotwierdzen.length === 0 && l.wierszeDoSprawdzenia === 0 && (l.tejSamejKwoty ?? l.zgodne) === l.razem;

/** Ocena według reguły R-0092-v8, liczona w przeglądarce od nowa po każdej odpowiedzi biura. */
export function WynikJpk({ dopasowanie, zapisz }: {
  dopasowanie: DopasowanieJpk;
  /** Oddaje komunikat błędu albo `null`, gdy wynik jest zapisany. */
  zapisz: (potwierdzenia: Potwierdzenia) => Promise<string | null>;
}) {
  const [potwierdzenia, setPotwierdzenia] = useState<Potwierdzenia>(BRAK_POTWIERDZEN);
  const ocena = useMemo(() => ocenJpk(dopasowanie, potwierdzenia), [dopasowanie, potwierdzenia]);
  const spolka = ocena.tryb === 'ocena';

  // O korekty pytamy tylko wtedy, gdy jakaś jest.
  const grupy = GRUPY.filter((g) => g !== 'korekty' || dopasowanie.faktury.some((p) => p.faktura.korekta));

  const wyjatki = new Set(potwierdzenia.wyjatki.map(klucz));
  const wyjatekDla = (numer: string): Wyjatek => ({
    jest: wyjatki.has(klucz(numer)),
    zmien: (jest) => setPotwierdzenia((p) => ({ ...p, wyjatki: jest ? [...p.wyjatki, numer] : p.wyjatki.filter((n) => klucz(n) !== klucz(numer)) })),
  });

  const lista = (pozycje: readonly PozycjaOceny[], zWyjatkiem = spolka) => (
    <ul className="divide-y">
      {pozycje.map((p, i) => (
        <PozycjaJpk
          key={`${p.rejestr}-${p.numerKsef ?? `wiersz-${i}`}`}
          pozycja={p}
          wyjatek={zWyjatkiem && p.numerKsef !== null ? wyjatekDla(p.numerKsef) : null}
        />
      ))}
    </ul>
  );

  const miejsca: Record<Miejsce, PozycjaOceny[]> = { bledy: [], doSprawdzenia: [], czekaja: [], zgodne: [], informacje: [] };
  for (const p of ocena.faktury) miejsca[miejsce(p)].push(p);
  const { bledy, doSprawdzenia, czekaja, zgodne, informacje } = miejsca;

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
            Bez różnic: każda porównana faktura z KSeF jest w pliku {spolka ? 'za właściwy miesiąc i ' : ''}z tą samą kwotą i tym samym numerem, o ile program go zna.
          </p>
        ) : null}
        {spolka ? null : <p className="text-muted-foreground text-sm">Dla tej firmy program porównuje tylko numery KSeF, numery faktur i kwoty. Miesiąca faktury nie ocenia.</p>}
      </div>

      {spolka ? (
        <section data-sekcja="potwierdzenia" aria-labelledby="potwierdzenia-jpk" className="flex flex-col gap-2">
          <h3 id="potwierdzenia-jpk" className="text-sm font-medium">Potwierdzenia biura</h3>
          <p className="text-muted-foreground text-sm">
            Tego program nie widzi na fakturach. Zaznacz, gdy wszystkie punkty są prawdziwe. Fakturę, której coś z tego nie dotyczy, zaznacz osobno na liście.
          </p>
          <div className={cn('grid gap-3', grupy.length > 3 ? 'lg:grid-cols-2' : 'lg:grid-cols-3')}>
            {grupy.map((g) => (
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

      <ZapisWyniku potwierdzenia={potwierdzenia} czekaNaPotwierdzenie={ocena.brakujePotwierdzen.length > 0} zapisz={zapisz} />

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

/** Zapis dotyczy odpowiedzi z chwili kliknięcia: po ich zmianie ekran prosi o nowy zapis. */
function ZapisWyniku({ potwierdzenia, czekaNaPotwierdzenie, zapisz }: {
  potwierdzenia: Potwierdzenia;
  czekaNaPotwierdzenie: boolean;
  zapisz: (potwierdzenia: Potwierdzenia) => Promise<string | null>;
}) {
  const [trwa, setTrwa] = useState(false);
  const [zapisane, setZapisane] = useState<Potwierdzenia | null>(null);
  const [blad, setBlad] = useState<string | null>(null);

  const kliknij = async () => {
    setTrwa(true);
    setBlad(null);
    const komunikat = await zapisz(potwierdzenia);
    if (komunikat === null) setZapisane(potwierdzenia);
    setBlad(komunikat);
    setTrwa(false);
  };

  return (
    <section data-zapis className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        Na listę kontrolną klienta trafią same liczby, bez pliku i numerów faktur. Klient ich nie widzi.
        {czekaNaPotwierdzenie ? ' Faktury, które czekają na potwierdzenie, zapiszą się jako „do sprawdzenia”.' : ''}
      </p>
      <Button type="button" className="w-fit" disabled={trwa || zapisane === potwierdzenia} onClick={() => void kliknij()}>
        {trwa ? 'Zapisuję…' : 'Zapisz wynik'}
      </Button>
      <p role="status" className="empty:hidden">
        {zapisane === null || trwa ? null : zapisane === potwierdzenia ? 'Wynik jest zapisany na liście kontrolnej klienta.' : 'Odpowiedzi zmieniły się po zapisie. Zapisz wynik jeszcze raz.'}
      </p>
      {blad ? (
        <Alert variant="destructive">
          <AlertDescription>{blad}</AlertDescription>
        </Alert>
      ) : null}
    </section>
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
