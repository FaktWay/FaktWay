/**
 * Pulpit prawdziwego konta (Z-045): układ jak na danych przykładowych, ale
 * każda liczba przychodzi z serwera albo z bazy. Wynik miesiąca z
 * `GET /pulpit`, „Do przejrzenia” z listy wydatków, „Nadchodzące” z
 * „Ten miesiąc” (`GET /ksiegowosc`). Czego nie ma, tego ekran nie zastępuje
 * przykładem: ten plik nie importuje danych przykładowych (pilnuje
 * `tests/unit/mobile-pulpit.test.ts`).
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
import type { PulpitOdpowiedz } from '@/lib/api/kontrakt-pulpit';
import { dataKrotka, kwota } from '@/lib/format';
import { inicjalyFirmy, kartaPulpitu, terminyPulpitu } from '@/lib/pulpit';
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

/**
 * Pulpit jest pierwszą zakładką i nie zamyka się, więc sam odczyt przy
 * otwarciu nie wystarcza: po wystawieniu faktury, zapłacie albo nocy w tle
 * pokazywałby stare liczby. Pytamy od nowa po powrocie na zakładkę, do
 * aplikacji i do sieci.
 */
function useSwiezyPoPowrocie(odswiez: () => void, bezSieci: boolean) {
  const naWierzchu = useIsFocused();
  const pierwszyRaz = useRef(true);
  const odswiezTeraz = useEffectEvent(odswiez);
  useEffect(() => {
    // Pierwsze pytanie wysyłają same odczyty.
    const poPowrocie = !pierwszyRaz.current;
    pierwszyRaz.current = false;
    if (!naWierzchu || bezSieci) return;
    if (poPowrocie) odswiezTeraz();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') odswiezTeraz();
    });
    return () => sub.remove();
  }, [naWierzchu, bezSieci]);
}

export function PulpitKonta({ konto }: { konto: KontoFirmy }) {
  const router = useRouter();
  const { koszty, dane } = useStanFaktur();
  const pulpit = useOdczyt<PulpitOdpowiedz>('pulpit');
  const ten = useTenMiesiac();
  const firma = konto.firma;

  useSwiezyPoPowrocie(() => {
    void pulpit?.odswiez();
    void ten?.odswiez();
  }, dane.bezSieci);

  const odswiez = async () => {
    await Promise.all([pulpit?.odswiez(), ten?.odswiez(), dane.odswiez()]);
  };

  const pasek = (
    <PasekMarki inicjaly={inicjalyFirmy(firma?.nazwa)} etykietaAwatara={firma ? `${firma.nazwa}: firma i ustawienia` : 'Firma i ustawienia'} onAwatar={() => router.push('/wiecej')} />
  );

  // Bez firmy nie ma o co pytać: konto jeszcze się wczytuje, nie wczytało się albo nie ma żadnej firmy.
  if (!firma) {
    return (
      <Ekran pasek={pasek}>
        <EkranListy onOdswiez={dane.odswiez}>
          {dane.stan === 'blad' ? (
            <StanBledu dane={dane} tytul="Nie udało się wczytać Pulpitu" />
          ) : konto.konto && dane.stan === 'gotowe' ? (
            <StanPusty ikona="building2-line" tytul="Konto bez firmy" opis="Pulpit pokaże wynik, gdy dodasz firmę albo dołączysz do firmy na faktway.pl." akcja={{ tytul: 'Sprawdź ponownie', onPress: () => void dane.odswiez() }} />
          ) : (
            <Szkielet />
          )}
        </EkranListy>
      </Ekran>
    );
  }

  const terminy = terminyPulpitu(ten?.dane);
  return (
    <Ekran pasek={pasek}>
      <EkranListy gradient="pod-paskiem" onOdswiez={odswiez}>
        {pulpit ? <Wynik pulpit={pulpit} /> : null}

        <View style={styles.akcja}>
          <PrzyciskGlowny tytul="Nowa faktura" ikona="add-line" onPress={() => router.push('/faktury/nowa')} />
        </View>
        <NotaDanych dane={dane} />

        <DoPrzejrzenia koszty={koszty} dane={dane} />

        {ten?.dane && terminy.length > 0 ? (
          <Sekcja naglowek="Nadchodzące" naglowekAkcja={{ tytul: 'Ten miesiąc', onPress: () => router.push('/ksiegowosc') }} bezKarty>
            <KartyTerminow
              dzis={ten.dane.dzis}
              terminy={terminy.map((t) => ({ termin: t.termin, pozycje: t.pozycje.map((p) => ({ klucz: p.rodzaj, nazwa: p.nazwa, kwotaGr: p.kwotaGr })) }))}
              onPress={() => router.push('/ksiegowosc')}
            />
          </Sekcja>
        ) : ten?.stan === 'blad' ? (
          // Bez tego wiersza brak sekcji znaczyłby „nic do zapłaty”.
          <Sekcja naglowek="Nadchodzące">
            <Wiersz tytul="Nie udało się wczytać terminów" podtytul={ten.blad} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
            <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void ten.odswiez()} />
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
      <Sekcja>
        <Wiersz tytul={karta.tytul} podtytul={karta.zdanie} akcja strzalka onPress={() => router.push('/wiecej/ustawienia/ksef')} />
      </Sekcja>
    );
  }
  if (karta.rodzaj === 'blad') {
    return (
      <Sekcja>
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
      narastajaco={karta.narastajacoGr}
      dniWMiesiacu={karta.dniWMiesiacu}
      sredniMiesiac={karta.sredniGr}
      od={dataKrotka(karta.pierwszyDzien)}
      do={dataKrotka(karta.ostatniDzien)}
      liczby={[
        { wartosc: kwota(karta.przychodGr), podpis: 'przychód netto' },
        { wartosc: kwota(karta.kosztyGr), podpis: 'koszty', onPress: () => router.push('/koszty') },
        { wartosc: karta.faktury, podpis: 'faktur w KSeF', onPress: () => router.push('/faktury') },
      ]}
      uwagi={pulpit.blad ? [...karta.uwagi, `Nie udało się odświeżyć: ${pulpit.blad}`] : karta.uwagi}
    />
  );
}

/** Koszty bez kategorii i kolumny KPiR z listy wydatków (200 najnowszych, jak w Kosztach). */
function DoPrzejrzenia({ koszty, dane }: Pick<Stan, 'koszty' | 'dane'>) {
  const kolory = useKolory();
  const router = useRouter();
  const nieopisane = koszty.filter((k) => k.doOpisania);
  const blad = dane.wydatkiBlad ?? (dane.stan === 'blad' ? dane.blad : undefined);
  const naglowekAkcja = { tytul: 'Koszty', onPress: () => router.push('/koszty') };

  if (koszty.length === 0 && dane.stan === 'ladowanie') return <SzkieletListy wiersze={2} etykieta="Wczytujemy koszty" />;
  if (koszty.length === 0 && blad) {
    return (
      <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja}>
        <Wiersz tytul="Nie udało się wczytać kosztów" podtytul={blad} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
        <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void dane.odswiez()} />
      </Sekcja>
    );
  }
  if (nieopisane.length === 0) {
    return (
      <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja}>
        <Wiersz
          tytul={dane.wydatkiPelne ? 'Wszystko opisane' : 'Najnowsze koszty są opisane'}
          podtytul="Nowe faktury kosztowe z KSeF pojawią się tutaj."
          ikona="checkbox-circle-line"
          ikonaKolor="sukces"
        />
      </Sekcja>
    );
  }
  return (
    <Sekcja naglowek="Do przejrzenia" naglowekAkcja={naglowekAkcja} stopka="Dotknij, żeby przypisać kategorię i kolumnę KPiR.">
      {nieopisane.slice(0, NAJWYZEJ_KOSZTOW).map((k) => {
        const brutto = kwota(k.brutto, k.walutaKwot ?? 'PLN');
        return (
          <Wiersz
            key={k.id}
            tytul={k.dostawca}
            kategoria={k.kategoria}
            podtytul={`${ZRODLO[k.zrodlo]} · ${dataKrotka(k.data)}`}
            wartosc={brutto}
            wartoscKolor="etykieta"
            prawaStrona={<View style={[styles.kropka, { backgroundColor: kolory.akcent }]} />}
            onPress={() => router.push({ pathname: '/koszty/[id]', params: { id: k.id } })}
            etykietaDostepnosci={`${k.dostawca}, ${k.kategoria}, ${brutto}, do opisania`}
          />
        );
      })}
      {nieopisane.length > NAJWYZEJ_KOSZTOW ? <Wiersz tytul={`Zobacz wszystkie (${nieopisane.length})`} akcja strzalka onPress={() => router.push('/koszty')} /> : null}
    </Sekcja>
  );
}

const styles = StyleSheet.create({
  ekran: { flex: 1 },
  akcja: { marginHorizontal: MARGINES, marginTop: ODSTEP.m },
  kropka: { width: 8, height: 8, borderRadius: 4 },
});
