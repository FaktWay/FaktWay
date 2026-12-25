import Link from 'next/link';
import { notFound } from 'next/navigation';

import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { listaKontrolna } from '@/lib/biuro/lista-kontrolna';
import { czytajMiesiacKlienta, type DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { czytajOdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { czytajSprawyPojazdow } from '@/lib/biuro/pojazdy-z-ue-fakty';
import { PARAMETR_MIESIACA, miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { ponowienie, przeszkody, pytaniaDoBiura, skrotMiesiaca } from '@/lib/biuro/zatwierdzenie';
import { monthLabel } from '@/lib/expenses/month';
import { NAZWY_FORM } from '@/lib/ksiegowosc/profil';

import { dzienSlownie } from '../../_components/dzien-slownie';
import { PrzyciskPonow } from '../../_components/dzis-odswiezanie';
import { Certyfikat } from './_components/certyfikat';
import { Kwoty } from './_components/kwoty';
import { ListaKontrolna } from './_components/lista-kontrolna';
import { Odpowiedzi } from './_components/odpowiedzi';
import { PojazdyZUe } from './_components/pojazdy-z-ue';
import { Wyjatki } from './_components/wyjatki';
import { Zatwierdzenie } from './_components/zatwierdzenie';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Miesiąc klienta' };

/** Miesiąca spółki program nie rozlicza: z listy kontrolnej zostają wiersze bez kwot. */
const WIERSZE_SPOLKI: readonly string[] = ['dokumenty', 'pytania'];

function rodzajFirmy({ rodzaj, forma }: DaneKlienta): string {
  if (rodzaj === 'spolka') return 'Spółka';
  if (!forma.ok) return forma.komunikat;
  return forma.dane === null ? 'Forma opodatkowania nieustawiona' : NAZWY_FORM[forma.dane];
}

/**
 * „Miesiąc klienta” (Z-031): jedna firma i jeden miesiąc na jednej stronie.
 * Wejście czyta firmę z adresu i nie zmienia aktywnej firmy w ciasteczku. Do
 * komponentów przeglądarki idą tylko wyjątki, odpowiedzi klienta i powody przy zatwierdzeniu, nigdy całe `DaneKlienta`: wynik
 * modułu ma też kwoty podatku dochodowego i VAT, których strona nie pokazuje.
 */
export default async function MiesiacKlientaPage({ params, searchParams }: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ miesiac?: string | string[] }>;
}) {
  await wymagajDostepuDoBiura();
  const [{ tenantId }, { miesiac: zAdresu }] = await Promise.all([params, searchParams]);
  const miesiac = miesiacBiura(zAdresu);
  const [wynik, odpowiedzi, pojazdy] = await Promise.all([
    czytajMiesiacKlienta(tenantId, miesiac),
    czytajOdpowiedziKlienta(tenantId, miesiac),
    czytajSprawyPojazdow(tenantId, miesiac),
  ]);
  if (!wynik.ok && wynik.powod === 'brak_dostepu') notFound();

  const powrot = (
    <Link
      href={`/biuro/klienci?${PARAMETR_MIESIACA}=${miesiac}`}
      prefetch={false}
      className="text-muted-foreground hover:text-foreground w-fit text-sm underline underline-offset-4"
    >
      Wszyscy klienci
    </Link>
  );
  if (!wynik.ok) {
    return (
      <div className="flex flex-col gap-6">
        {powrot}
        <Alert>
          <AlertDescription className="flex flex-col gap-3">
            Nie udało się wczytać miesiąca klienta. Spróbuj ponownie za chwilę.
            <PrzyciskPonow />
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const { dane } = wynik;
  const nazwa = dane.firma.ok ? dane.firma.dane.nazwa : 'Klient';
  const spolka = dane.rodzaj === 'spolka';
  const lista = listaKontrolna(dane).filter((w) => !spolka || WIERSZE_SPOLKI.includes(w.id));

  const skrot = skrotMiesiaca(dane);
  const zatwierdzone = dane.zatwierdzone.ok ? dane.zatwierdzone.dane : null;

  const pytaniaKlienta = (
    <Odpowiedzi key={`odpowiedzi-${tenantId}-${miesiac}`} tenantId={tenantId} miesiac={miesiac} poczatkowe={odpowiedzi.ok ? odpowiedzi.dane : null} />
  );

  const kontrolaJpk = (
    <section aria-labelledby="kontrola-jpk" className="flex flex-col gap-2">
      <h2 id="kontrola-jpk" className="text-sm font-medium">Kontrola JPK</h2>
      <p className="bg-card border px-4 py-3 text-sm">
        <Link href={`/biuro/klient/${tenantId}/kontrola-jpk?${PARAMETR_MIESIACA}=${miesiac}`} prefetch={false} className="underline underline-offset-4">
          Porównaj plik JPK_V7M z fakturami z KSeF
        </Link>
      </p>
    </section>
  );

  const doObejrzenia = wyjatki(dane);
  const sekcjaWyjatkow = <Wyjatki key={`${tenantId}-${miesiac}`} tenantId={tenantId} miesiac={miesiac} nazwa={nazwa} {...doObejrzenia} />;

  return (
    <div className="flex flex-col gap-6">
      {powrot}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold [overflow-wrap:anywhere]">{nazwa}</h1>
          <p className="text-muted-foreground text-sm">
            {rodzajFirmy(dane)}, {monthLabel(miesiac)}
          </p>
        </div>
        <OtworzFirme
          organizationId={tenantId}
          nazwa={nazwa}
          tekst="Otwórz dokumenty klienta"
          etykieta={`Otwórz dokumenty klienta: ${nazwa}`}
        />
      </div>
      <Certyfikat firma={dane.firma} />
      <PojazdyZUe key={`pojazdy-${tenantId}-${miesiac}`} tenantId={tenantId} miesiac={miesiac} nazwa={nazwa} sprawy={pojazdy} />
      {spolka ? (
        <>
          {/* Listy mają wtedy przy spółce „Do decyzji” (Z-117), więc tu musi być co obejrzeć i jak to zamknąć. */}
          {doObejrzenia.otwarte.length > 0 || doObejrzenia.bledy.length > 0 ? sekcjaWyjatkow : null}
          <ListaKontrolna tytul="Dokumenty i pytania" wiersze={lista} />
          {pytaniaKlienta}
          {kontrolaJpk}
        </>
      ) : (
        <>
          {sekcjaWyjatkow}
          {pytaniaKlienta}
          <ListaKontrolna tytul="Lista kontrolna" wiersze={lista} />
          {kontrolaJpk}
          <Kwoty tenantId={tenantId} dane={dane} />
          {/* Klucz ze skrótem: po zmianie danych biuro odpowiada na pytania od nowa. */}
          <Zatwierdzenie
            key={`zatwierdzenie-${tenantId}-${miesiac}-${skrot}`}
            tenantId={tenantId}
            miesiac={miesiac}
            nazwa={nazwa}
            skrot={skrot}
            przeszkody={przeszkody(dane)}
            pytania={pytaniaDoBiura(dane)}
            zatwierdzony={zatwierdzone && {
              kto: zatwierdzone.kto,
              kiedy: dzienSlownie(zatwierdzone.kiedy),
              ponowienie: ponowienie(dane),
              wyslany: zatwierdzone.kwoty.some((k) => k.wyslano_o !== null),
            }}
          />
        </>
      )}
    </div>
  );
}
