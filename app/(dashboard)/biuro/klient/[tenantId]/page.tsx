import Link from 'next/link';
import { notFound } from 'next/navigation';

import { OtworzFirme } from '@/app/(dashboard)/moi-klienci/_components/otworz-firme';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { adresKontroliJpk, adresListy, adresNastepnego, filtryZAdresu, PARAMETR_WIDOKU, type ParametryAdresu } from '@/lib/biuro/adresy';
import { czytajAutaKlienta } from '@/lib/biuro/auta-dane';
import { granicaPorownania } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { listaKontrolna } from '@/lib/biuro/lista-kontrolna';
import { kluczKwot } from '@/lib/biuro/kwoty-zapis';
import { czytajMiesiacKlienta, type DaneKlienta, type ZatwierdzoneKwoty } from '@/lib/biuro/miesiac-klienta-dane';
import { czytajOdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';
import { czytajSprawyPojazdow } from '@/lib/biuro/pojazdy-z-ue-fakty';
import { czytajOsobyBiura, ktoProwadzi, NIEZNANE_OSOBY, prowadzacy } from '@/lib/biuro/osoby';
import { adresWydatkow } from '@/lib/biuro/powrot';
import { miesiacBiura, miesiacTrwa } from '@/lib/biuro/stan-miesiaca';
import { sprawdzoneWyjatki, wyjatki } from '@/lib/biuro/wyjatki';
import { BEZ_ODPOWIEDZI, kompletBezKsef, ponowienie, przeszkody, pytaniaDoBiura, skrotMiesiaca, zdrowotnaZBiura } from '@/lib/biuro/zatwierdzenie';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { monthLabel } from '@/lib/expenses/month';
import { NAZWY_FORM } from '@/lib/ksiegowosc/profil';
import { createClient } from '@/lib/supabase/server';

import { dzienSlownie } from '../../_components/dzien-slownie';
import { PrzyciskPonow } from '../../_components/dzis-odswiezanie';
import { PrzypiszOsobe } from '../../_components/przypisz-osobe';
import { AutaForm } from './_components/auta';
import { Certyfikat } from './_components/certyfikat';
import { Kwoty } from './_components/kwoty';
import { ListaKontrolna } from './_components/lista-kontrolna';
import { LinkNastepnego } from './_components/link-nastepnego';
import { NiezapisaneKwoty } from './_components/niezapisane-kwoty';
import { Odpowiedzi } from './_components/odpowiedzi';
import { PojazdyZUe } from './_components/pojazdy-z-ue';
import { Wyjatki } from './_components/wyjatki';
import { Zatwierdzenie } from './_components/zatwierdzenie';
import { ZostawPrzyBledzie } from './_components/zostaw-przy-bledzie';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Miesiąc klienta' };

/** Miesiąca spółki program nie rozlicza: z listy kontrolnej zostają wiersze bez kwot. */
const WIERSZE_SPOLKI: readonly string[] = ['dokumenty', 'pytania', 'kontrola_jpk'];

function rodzajFirmy({ rodzaj, forma }: DaneKlienta): string {
  if (rodzaj === 'spolka') return 'Spółka';
  if (!forma.ok) return forma.komunikat;
  // Bez modułu jest większość klientów, więc zdanie o module stałoby pod prawie każdą nazwą (Z-144).
  if (forma.dane === 'bez_modulu') return 'Działalność';
  return forma.dane === null ? 'Forma opodatkowania nieustawiona' : NAZWY_FORM[forma.dane];
}

/** Zdanie przy „Wyślij klientowi” (Z-144): zatwierdzone kwoty jeszcze nie wyszły. */
function coMaPrzedWyslaniem({ kwoty }: ZatwierdzoneKwoty, wyslane: DaneKlienta['wyslane']): string {
  if (!wyslane.ok) return 'Te kwoty nie są jeszcze wysłane.';
  const poprzednio = wyslane.dane[0]?.wyslano_o;
  if (!poprzednio) return 'Klient nie ma jeszcze tych kwot.';
  // Nowe biuro zatwierdza czasem te same kwoty, które wysłało poprzednie.
  return kluczKwot(wyslane.dane) === kluczKwot(kwoty)
    ? `Klient ma już takie same kwoty, wysłane ${dzienSlownie(poprzednio)}.`
    : `Klient nie ma jeszcze tych kwot. Ma te, które wysłano ${dzienSlownie(poprzednio)}.`;
}

/**
 * „Miesiąc klienta” (Z-031): jedna firma i jeden miesiąc na jednej stronie.
 * Wejście czyta firmę z adresu i nie zmienia aktywnej firmy w ciasteczku. Do
 * komponentów przeglądarki idą tylko wyjątki, odpowiedzi klienta i powody przy zatwierdzeniu, nigdy całe `DaneKlienta`: wynik
 * modułu ma też kwoty podatku dochodowego i VAT, których strona nie pokazuje.
 */
export default async function MiesiacKlientaPage({ params, searchParams }: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<ParametryAdresu>;
}) {
  await wymagajDostepuDoBiura();
  const [{ tenantId }, parametry] = await Promise.all([params, searchParams]);
  const miesiac = miesiacBiura(parametry.miesiac);
  const filtry = filtryZAdresu(parametry);
  const [wynik, odpowiedzi, pojazdy, auta, osoby] = await Promise.all([
    czytajMiesiacKlienta(tenantId, miesiac),
    czytajOdpowiedziKlienta(tenantId, miesiac),
    czytajSprawyPojazdow(tenantId, miesiac),
    czytajAutaKlienta(tenantId),
    createClient().then((supabase) => czytajOsobyBiura(supabase as unknown as KlientRpc)),
  ]);
  if (!wynik.ok && wynik.powod === 'brak_dostepu') notFound();

  const powrot = (
    <Link
      href={adresListy(miesiac, filtry)}
      prefetch={false}
      className="text-muted-foreground hover:text-foreground w-fit text-sm underline underline-offset-4"
    >
      {parametry[PARAMETR_WIDOKU] === 'moi' ? 'Moi klienci' : 'Wszyscy klienci'}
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

  const linki = {
    kontrola_jpk: { href: adresKontroliJpk(tenantId, miesiac, filtry), tekst: 'Porównaj plik JPK_V7M z fakturami z KSeF' },
  };

  const doObejrzenia = wyjatki(dane);
  const sprawdzone = sprawdzoneWyjatki(dane);
  const wyslano = zatwierdzone?.kwoty.find((k) => k.wyslano_o !== null)?.wyslano_o ?? null;
  const doPonowienia = spolka ? null : ponowienie(dane);
  // Sam adres: gotowego klienta szuka dopiero strona po kliknięciu (Z-173). W miesiącu, który trwa, nikt nie jest gotowy.
  const nastepny = spolka || miesiacTrwa(miesiac) ? null : adresNastepnego(tenantId, miesiac, filtry);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {powrot}
        {nastepny ? <LinkNastepnego href={nastepny} /> : null}
      </div>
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
          cel={adresWydatkow(miesiac, filtry)}
          tekst="Otwórz dokumenty klienta"
          etykieta={`Otwórz dokumenty klienta: ${nazwa}`}
        />
      </div>
      {osoby === null ? <p className="text-sm">{NIEZNANE_OSOBY}</p> : null}
      {osoby && osoby.length > 0 ? (
        <section aria-label="Kto prowadzi klienta" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <p data-prowadzi>{ktoProwadzi(prowadzacy(osoby).get(tenantId))}</p>
          <PrzypiszOsobe key={`osoba-${tenantId}`} firmy={[{ tenantId, nazwa }]} osoby={osoby} jeden />
        </section>
      ) : null}
      <Certyfikat firma={dane.firma} />
      <PojazdyZUe key={`pojazdy-${tenantId}-${miesiac}`} tenantId={tenantId} miesiac={miesiac} filtry={filtry} nazwa={nazwa} sprawy={pojazdy} />
      {/* Spółka z wyjątkiem ma na listach „Do decyzji” (Z-117), więc tu musi być co obejrzeć i jak to zamknąć. */}
      {!spolka || doObejrzenia.otwarte.length > 0 || doObejrzenia.bledy.length > 0 || sprawdzone.length > 0 ? (
        <Wyjatki
          key={`${tenantId}-${miesiac}`}
          tenantId={tenantId}
          miesiac={miesiac}
          filtry={filtry}
          nazwa={nazwa}
          {...doObejrzenia}
          sprawdzone={sprawdzone}
          zatwierdzony={dane.zapis.ok && Boolean(dane.zapis.dane?.zatwierdzono_o)}
          zmienionePoZatwierdzeniu={(doPonowienia?.zmiany.length ?? 0) > 0}
        />
      ) : null}
      <Odpowiedzi key={`odpowiedzi-${tenantId}-${miesiac}`} tenantId={tenantId} miesiac={miesiac} poczatkowe={odpowiedzi.ok ? odpowiedzi.dane : null} />
      <section aria-labelledby="auta-klienta" className="flex flex-col gap-2">
        <h2 id="auta-klienta" className="text-sm font-medium">Auta klienta</h2>
        <ZostawPrzyBledzie
          key={`auta-${tenantId}`}
          blad={auta === null && (
            <Alert>
              <AlertDescription className="text-foreground flex flex-col gap-3 text-sm">
                Nie udało się odczytać aut klienta, więc nie wiadomo, czy są wpisane.
                <PrzyciskPonow />
              </AlertDescription>
            </Alert>
          )}
        >
          {auta === null ? null : <AutaForm tenantId={tenantId} auta={auta} spolka={spolka} />}
        </ZostawPrzyBledzie>
      </section>
      <ListaKontrolna tytul="Lista kontrolna" wiersze={lista} linki={linki} />
      {spolka ? null : (
        <NiezapisaneKwoty>
          <Kwoty tenantId={tenantId} nazwa={nazwa} filtry={filtry} dane={dane} />
          <Zatwierdzenie
            key={`zatwierdzenie-${tenantId}-${miesiac}`}
            tenantId={tenantId}
            miesiac={miesiac}
            filtry={filtry}
            nazwa={nazwa}
            skrot={skrot}
            przeszkody={przeszkody(dane)}
            dokumentyKompletne={kompletBezKsef(dane)}
            pytania={pytaniaDoBiura(dane)}
            bezOdpowiedzi={BEZ_ODPOWIEDZI}
            nastepny={nastepny}
            zatwierdzony={zatwierdzone && {
              kto: zatwierdzone.kto,
              kiedy: dzienSlownie(zatwierdzone.kiedy),
              ponowienie: doPonowienia,
              granica: zdrowotnaZBiura(dane) ? granicaPorownania(miesiac) : null,
              wyslano: wyslano && dzienSlownie(wyslano),
              uKlienta: coMaPrzedWyslaniem(zatwierdzone, dane.wyslane),
            }}
          />
        </NiezapisaneKwoty>
      )}
    </div>
  );
}
