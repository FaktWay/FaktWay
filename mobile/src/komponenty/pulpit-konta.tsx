/**
 * Pulpit prawdziwego konta (Z-045): wynik miesiąca z `GET /pulpit`, „Do
 * przejrzenia” z listy wydatków, „Nadchodzące” z `GET /ksiegowosc`. Czego nie
 * ma, tego ekran nie zastępuje przykładem (pilnuje `tests/unit/mobile-pulpit.test.ts`).
 */
import { useIsFocused, useRouter } from 'expo-router';
import { useEffect, useEffectEvent, useRef } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { KartaWyniku } from '@/komponenty/karta-wyniku';
import { KartyTerminow } from '@/komponenty/karty-terminow';
import { EkranListy, Sekcja, Wiersz } from '@/komponenty/lista';
import { PasekMarki } from '@/komponenty/pasek-marki';
import { PrzyciskGlowny } from '@/komponenty/przycisk-glowny';
import { NotaDanych, StanBledu } from '@/komponenty/stan-danych';
import { StanPusty } from '@/komponenty/stan-pusty';
import { SzkieletKwoty, SzkieletListy } from '@/komponenty/szkielet';
import type { BiuroOdpowiedz } from '@/lib/api/kontrakt-biuro';
import type { PulpitOdpowiedz } from '@/lib/api/kontrakt-pulpit';
import { dataKrotka, kwota } from '@/lib/format';
import { brakTerminow, inicjalyFirmy, kartaPulpitu, stanDoPrzejrzenia, stanTerminow, stopkaTerminow } from '@/lib/pulpit';
import type { KontoFirmy } from '@/stan/dane';
import { useStanFaktur, type Stan } from '@/stan/faktury';
import { useTenMiesiac } from '@/stan/ksiegowosc';
import { useOdczyt, type StanOdczytu } from '@/stan/odczyt';
import { useKolory } from '@/wyglad/kolory';
import { MARGINES, ODSTEP } from '@/wyglad/odstepy';

type Koszt = Stan['koszty'][number];

/** Skąd jest koszt, te same słowa co na liście Kosztów. */
const ZRODLO: Record<Koszt['zrodlo'], string> = { ksef: 'KSeF', zdjecie: 'Zdjęcie', reczny: 'Ręcznie', import: 'Import' };

/** Prawdziwe konto może mieć setki nieopisanych kosztów: Pulpit pokazuje najnowsze, reszta jest w Kosztach. */
const NAJWYZEJ_KOSZTOW = 5;

/** Po powrocie do aplikacji pytamy, gdy ostatnie pytanie jest starsze (jak `SWIEZE_MS` w `stan/dane.tsx`). */
const SWIEZE_MS = 2 * 60 * 1000;

const nieOdswiezono = (blad: string | undefined) => (blad ? `Nie udało się odświeżyć: ${blad}` : undefined);

/**
 * Pulpit jest pierwszą zakładką i nie zamyka się, więc sam odczyt przy
 * otwarciu nie wystarcza: po wystawieniu faktury, zapłacie albo nocy w tle
 * pokazywałby stare liczby. Pytamy od nowa po powrocie na zakładkę, do
 * aplikacji i do sieci.
 */
function useSwiezyPoPowrocie(odswiez: () => void, bezSieci: boolean) {
  const naWierzchu = useIsFocused();
  const pierwszyRaz = useRef(true);
  const ostatnio = useRef(0);
  const odswiezTeraz = useEffectEvent(() => {
    ostatnio.current = Date.now();
    odswiez();
  });
  useEffect(() => {
    // Pierwsze pytanie wysyłają same odczyty.
    const poPowrocie = !pierwszyRaz.current;
    pierwszyRaz.current = false;
    if (!naWierzchu || bezSieci) return;
    if (poPowrocie) odswiezTeraz();
    else ostatnio.current = Date.now();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active' && Date.now() - ostatnio.current > SWIEZE_MS) odswiezTeraz();
    });
    return () => sub.remove();
  }, [naWierzchu, bezSieci]);
}

export function PulpitKonta({ konto }: { konto: KontoFirmy }) {
  const router = useRouter();
  const { koszty, dane, dzis } = useStanFaktur();
  // Magazyny odczytów mają w kluczu konto i firmę (`kluczOdczytu`), więc po zmianie firmy nie widać kwot poprzedniej.
  const pulpit = useOdczyt<PulpitOdpowiedz>('pulpit');
  const ten = useTenMiesiac();
  // Czy firmę prowadzi biuro, ma znaczenie tylko, gdy nie ma żadnej kwoty do zapłaty.
  const biuro = useOdczyt<BiuroOdpowiedz>(brakTerminow(ten?.dane) === null ? null : 'biuro');
  const firma = konto.firma;

  // Listę wydatków odświeża samo `stan/dane.tsx`: po każdym zapisie kosztu i po powrocie do aplikacji.
  useSwiezyPoPowrocie(() => {
    void pulpit?.odswiez();
    void ten?.odswiez();
    void biuro?.odswiez();
  }, dane.bezSieci);

  const odswiez = async () => {
    await Promise.all([pulpit?.odswiez(), ten?.odswiez(), biuro?.odswiez(), dane.odswiez()]);
  };

  const pasek = (
    <PasekMarki inicjaly={inicjalyFirmy(firma?.nazwa)} etykietaAwatara={firma ? `${firma.nazwa}: firma i ustawienia` : 'Firma i ustawienia'} onAwatar={() => router.push('/wiecej')} />
  );

  // Bez firmy nie ma o co pytać: konto jeszcze się wczytuje, nie wczytało się albo nie ma żadnej firmy.
  if (!firma) {
    const bezFirmy = konto.konto?.firmy.length === 0 && dane.stan === 'gotowe';
    return (
      <Ekran pasek={pasek}>
        {/* Gradient tylko pod kartami szkieletu: zdania pustego stanu i błędu traciłyby na nim kontrast. */}
        <EkranListy gradient={dane.stan === 'blad' || bezFirmy ? undefined : 'pod-paskiem'} onOdswiez={dane.odswiez}>
          {dane.stan === 'blad' ? (
            <StanBledu dane={dane} tytul="Nie udało się wczytać Pulpitu" />
          ) : bezFirmy ? (
            <StanPusty ikona="building2-line" tytul="Konto bez firmy" opis="Pulpit pokaże wynik, gdy dodasz firmę albo dołączysz do firmy na faktway.pl." akcja={{ tytul: 'Sprawdź ponownie', onPress: () => void dane.odswiez() }} />
          ) : (
            <Szkielet />
          )}
        </EkranListy>
      </Ekran>
    );
  }

  const { terminy, blad: bladTerminow, brak, odBiura, reszta } = stanTerminow(ten, biuro);
  return (
    <Ekran pasek={pasek}>
      <EkranListy gradient="pod-paskiem" onOdswiez={odswiez}>
        {/* `null` tylko na danych przykładowych, których ten ekran nie rysuje; ładowanie i błąd są w `Wynik`. */}
        {pulpit ? <Wynik pulpit={pulpit} /> : null}

        <View style={styles.akcja}>
          <PrzyciskGlowny tytul="Nowa faktura" ikona="add-line" onPress={() => router.push('/faktury/nowa')} />
        </View>
        <NotaDanych dane={dane} />

        <DoPrzejrzenia koszty={koszty} dane={dane} />

        {terminy.length > 0 ? (
          <Sekcja naglowek="Nadchodzące" naglowekAkcja={{ tytul: 'Ten miesiąc', onPress: () => router.push('/ksiegowosc') }} stopka={stopkaTerminow(reszta, nieOdswiezono(bladTerminow))} bezKarty>
            <KartyTerminow
              dzis={dzis}
              terminy={terminy.map((t) => ({ termin: t.termin, pozycje: t.pozycje.map((p, i) => ({ klucz: `${p.rodzaj}-${i}`, nazwa: p.nazwa, kwotaGr: p.kwotaGr })) }))}
              onPress={() => router.push('/ksiegowosc')}
            />
          </Sekcja>
        ) : brak ? (
          <Sekcja naglowek="Nadchodzące" stopka={nieOdswiezono(bladTerminow)}>
            <Wiersz tytul="Terminów jeszcze nie liczymy" podtytul={brak} strzalka onPress={() => router.push('/ksiegowosc')} />
          </Sekcja>
        ) : odBiura ? (
          // Bez przejścia do Księgowości: tam firma dostałaby prośbę o ustawienia, które prowadzi biuro.
          <Sekcja naglowek="Nadchodzące" stopka={nieOdswiezono(bladTerminow)}>
            <Wiersz tytul="Kwoty i terminy podaje Twoje biuro" podtytul={odBiura} />
          </Sekcja>
        ) : bladTerminow ? (
          // Bez tego wiersza brak sekcji znaczyłby „nic do zapłaty”.
          <Sekcja naglowek="Nadchodzące">
            <Wiersz tytul="Nie udało się wczytać terminów" podtytul={bladTerminow} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
            <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void Promise.all([ten?.odswiez(), biuro?.odswiez()])} />
          </Sekcja>
        ) : null}

        <Sekcja naglowek="Finanse">
          <Wiersz tytul="Przepływy pieniężne" podtytul="Wpływy, koszty i saldo" strzalka onPress={() => router.push('/przeplywy')} />
          <Wiersz tytul="Analizy" podtytul="Sprzedaż, koszty i należności" strzalka onPress={() => router.push('/analizy')} />
        </Sekcja>
      </EkranListy>
    </Ekran>
  );
}

function Ekran({ pasek, children }: { pasek: React.ReactNode; children: React.ReactNode }) {
  const kolory = useKolory();
  return (
    <View style={[styles.ekran, { backgroundColor: kolory.tloGrupowane }]}>
      {pasek}
      {children}
    </View>
  );
}

function Szkielet() {
  return (
    <>
      <SzkieletKwoty />
      <SzkieletListy wiersze={3} etykieta="Wczytujemy Pulpit" />
    </>
  );
}

/** Karta wyniku albo to, co stoi w jej miejscu: szkielet, błąd, „Podłącz KSeF”. */
function Wynik({ pulpit }: { pulpit: StanOdczytu<PulpitOdpowiedz> }) {
  const router = useRouter();
  if (!pulpit.dane) {
    if (pulpit.stan !== 'blad') return <SzkieletKwoty />;
    return (
      <Sekcja>
        <Wiersz tytul="Nie udało się wczytać wyniku" podtytul={pulpit.blad ?? 'Spróbuj ponownie za chwilę.'} ikona="error-warning-line" ikonaKolor="blad" />
        <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void pulpit.odswiez()} />
      </Sekcja>
    );
  }
  const karta = kartaPulpitu(pulpit.dane);
  if (karta.rodzaj === 'podlacz') {
    return (
      <Sekcja stopka={nieOdswiezono(pulpit.blad)}>
        <Wiersz tytul={karta.tytul} podtytul={karta.zdanie} akcja strzalka onPress={() => router.push('/wiecej/ustawienia/ksef')} />
      </Sekcja>
    );
  }
  if (karta.rodzaj === 'blad') {
    return (
      <Sekcja stopka={nieOdswiezono(pulpit.blad)}>
        <Wiersz tytul={karta.tytul} podtytul={karta.zdanie} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
        <Wiersz tytul="Faktury w KSeF" wartosc={karta.faktury} wartoscKolor="etykieta" strzalka onPress={() => router.push('/faktury')} />
        <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void pulpit.odswiez()} />
      </Sekcja>
    );
  }
  const opis = karta.pusty ? 'W tym miesiącu nie ma jeszcze faktur ani kosztów.' : karta.sredniGr === null ? undefined : `średnio ${kwota(karta.sredniGr)} miesięcznie`;
  return (
    <KartaWyniku
      podpis={karta.podpis}
      wynik={karta.wynikGr}
      opis={opis}
      // Bez dokumentów wykres byłby pustym polem z płaską linią.
      narastajaco={karta.pusty ? null : karta.narastajacoGr}
      dniWMiesiacu={karta.dniWMiesiacu}
      sredniMiesiac={karta.sredniGr}
      od={dataKrotka(karta.pierwszyDzien)}
      do={dataKrotka(karta.ostatniDzien)}
      liczby={[
        { wartosc: kwota(karta.przychodGr), podpis: 'przychód netto' },
        { wartosc: kwota(karta.kosztyGr), podpis: 'koszty', onPress: () => router.push('/koszty') },
        { wartosc: karta.faktury, podpis: 'faktur w KSeF', onPress: () => router.push('/faktury') },
      ]}
      uwagi={[...karta.uwagi, nieOdswiezono(pulpit.blad)].filter((u) => u !== undefined)}
    />
  );
}

/** Koszty bez kategorii i kolumny KPiR z listy wydatków (200 najnowszych, jak w Kosztach). */
function DoPrzejrzenia({ koszty, dane }: Pick<Stan, 'koszty' | 'dane'>) {
  const kolory = useKolory();
  const router = useRouter();
  const nieopisane = koszty.filter((k) => k.doOpisania);
  const stan = stanDoPrzejrzenia({ kosztow: koszty.length, nieopisanych: nieopisane.length, dane });
  const naglowekAkcja = { tytul: 'Koszty', onPress: () => router.push('/koszty') };

  if (stan.rodzaj === 'szkielet') return <SzkieletListy wiersze={2} etykieta="Wczytujemy koszty" />;
  if (stan.rodzaj === 'blad') {
    return (
      <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja}>
        <Wiersz tytul="Nie udało się wczytać kosztów" podtytul={stan.zdanie} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
        <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void dane.odswiez()} />
      </Sekcja>
    );
  }
  if (stan.rodzaj === 'pusto') {
    return (
      <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja}>
        <Wiersz tytul="Nie ma kosztów na liście" podtytul="Koszty, które trzeba opisać, pojawią się tutaj." />
      </Sekcja>
    );
  }
  if (stan.rodzaj === 'opisane') {
    return (
      <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja}>
        <Wiersz
          tytul={dane.wydatkiPelne ? 'Wszystko opisane' : 'Najnowsze koszty są opisane'}
          podtytul="Koszty, które trzeba opisać, pojawią się tutaj."
          ikona="checkbox-circle-line"
          ikonaKolor="sukces"
        />
      </Sekcja>
    );
  }
  return (
    <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja} stopka={nieOdswiezono(stan.blad) ?? 'Dotknij, żeby przypisać kategorię i kolumnę KPiR.'}>
      {nieopisane.slice(0, NAJWYZEJ_KOSZTOW).map((k) => {
        const brutto = kwota(k.brutto, k.walutaKwot ?? 'PLN');
        return (
          <Wiersz
            key={k.id}
            tytul={k.dostawca}
            kategoria={k.kategoria}
            // Twarda spacja w dacie: na małym telefonie wiersz łamał się na „15” i „gru”.
            podtytul={`${ZRODLO[k.zrodlo]} · ${dataKrotka(k.data).replace(' ', '\u00a0')}`}
            wartosc={brutto}
            wartoscKolor="etykieta"
            prawaStrona={<View style={[styles.kropka, { backgroundColor: kolory.akcent }]} />}
            onPress={() => router.push({ pathname: '/koszty/[id]', params: { id: k.id } })}
            // `kategoria` jest zawsze: koszt bez niej ma z bazy „Pozostałe wydatki”.
            etykietaDostepnosci={`${k.dostawca}, ${k.kategoria}, ${brutto}, do opisania`}
          />
        );
      })}
      {nieopisane.length > NAJWYZEJ_KOSZTOW ? <Wiersz tytul={dane.wydatkiPelne ? `Zobacz wszystkie (${nieopisane.length})` : 'Zobacz wszystkie'} akcja strzalka onPress={() => router.push('/koszty')} /> : null}
    </Sekcja>
  );
}

const styles = StyleSheet.create({
  ekran: { flex: 1 },
  akcja: { marginHorizontal: MARGINES, marginTop: ODSTEP.m },
  kropka: { width: 8, height: 8, borderRadius: 4 },
});
