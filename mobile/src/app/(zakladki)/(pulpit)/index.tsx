import { useRouter } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { DZIS, MIESIAC, NAZWA_ZRODLA } from '@/dane-przykladowe';
import { RAPORT_MIESIACA, ZYSK_NARASTAJACO } from '@/dane-przykladowe/pulpit';
import { CZLONKOWIE } from '@/dane-przykladowe/ustawienia';
import { KartaWyniku } from '@/komponenty/karta-wyniku';
import { KartyTerminow } from '@/komponenty/karty-terminow';
import { EkranListy, Sekcja, Wiersz } from '@/komponenty/lista';
import { PasekMarki } from '@/komponenty/pasek-marki';
import { PrzyciskGlowny } from '@/komponenty/przycisk-glowny';
import { PulpitKonta } from '@/komponenty/pulpit-konta';
import { WierszPytan } from '@/komponenty/wiersz-pytan';
import { dataKrotka, kwota } from '@/lib/format';
import { useKontoFirmy } from '@/stan/dane';
import { useStanFaktur } from '@/stan/faktury';
import { usePytania } from '@/stan/pytania';
import { useKolory } from '@/wyglad/kolory';
import { MARGINES, ODSTEP } from '@/wyglad/odstepy';

export default function EkranPulpitu() {
  const konto = useKontoFirmy();
  // Klucz firmy: po zmianie firmy w Więcej ekran zaczyna od nowa (zakładka zostaje otwarta).
  if (konto) return <PulpitKonta key={konto.firma?.id ?? ''} konto={konto} />;
  return <PulpitPrzyklad />;
}

/**
 * Pulpit na danych przykładowych (prawdziwe konto: `komponenty/pulpit-konta`) w układzie Copilota (plan aplikacji, D14; makieta z 12.11.2026):
 * karta wyniku miesiąca z wykresem, „Nowa faktura” (D7), koszty z KSeF do
 * przejrzenia i nadchodzące płatności. Wykresy, raport, VAT, należności i
 * klienci są na ekranie Finanse, żeby Pulpit mieścił się na ekranie.
 */
function PulpitPrzyklad() {
  const router = useRouter();
  const kolory = useKolory();
  const { koszty } = useStanFaktur();
  const pytania = usePytania();
  const r = RAPORT_MIESIACA;
  const zysk = r.przychodNetto - r.koszty;
  const doPrzejrzenia = koszty.filter((k) => k.doOpisania);
  const wlasciciel = CZLONKOWIE.find((c) => c.ty)?.imie ?? '';
  const inicjaly = wlasciciel
    .split(' ')
    .map((czlon) => czlon[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();

  // Nadchodzące płatności (ZUS, PIT, VAT) pogrupowane po terminie.
  const terminy = new Map<string, typeof MIESIAC.platnosci>();
  for (const p of MIESIAC.platnosci.filter((x) => !x.zaplacona)) {
    terminy.set(p.termin, [...(terminy.get(p.termin) ?? []), p]);
  }

  return (
    <View style={[styles.ekran, { backgroundColor: kolory.tloGrupowane }]}>
      <PasekMarki inicjaly={inicjaly} etykietaAwatara={`${wlasciciel}: firma i ustawienia`} onAwatar={() => router.push('/wiecej')} />
      <EkranListy gradient="pod-paskiem">
        <KartaWyniku
          podpis={zysk >= 0 ? 'Zysk w listopadzie' : 'Strata w listopadzie'}
          wynik={zysk}
          opis={`średnio ${kwota(r.srednioZysk)} miesięcznie`}
          narastajaco={ZYSK_NARASTAJACO}
          dniWMiesiacu={30}
          sredniMiesiac={r.srednioZysk}
          od="1 lis"
          do="30 lis"
          liczby={[
            { wartosc: kwota(r.przychodNetto), podpis: 'przychód netto' },
            { wartosc: kwota(r.koszty), podpis: 'koszty', onPress: () => router.push('/koszty') },
            { wartosc: String(r.fakturyWKsef), podpis: 'faktur w KSeF', onPress: () => router.push('/faktury') },
          ]}
        />

        <View style={styles.akcja}>
          <PrzyciskGlowny tytul="Nowa faktura" ikona="add-line" onPress={() => router.push('/faktury/nowa')} />
        </View>

        <Sekcja
          naglowek="Do przejrzenia"
          naglowekAkcja={{ tytul: 'Koszty', onPress: () => router.push('/koszty') }}
          stopka={doPrzejrzenia.length > 0 ? 'Dotknij, żeby przypisać kategorię i kolumnę KPiR.' : undefined}>
          <WierszPytan pytania={pytania} />
          {doPrzejrzenia.length > 0 ? (
            doPrzejrzenia.map((k) => (
              <Wiersz
                key={k.id}
                tytul={k.dostawca}
                kategoria={k.kategoria}
                podtytul={`${NAZWA_ZRODLA[k.zrodlo]} · ${dataKrotka(k.data)}`}
                wartosc={kwota(k.brutto)}
                wartoscKolor="etykieta"
                prawaStrona={<View style={[styles.kropka, { backgroundColor: kolory.akcent }]} />}
                onPress={() => router.push({ pathname: '/koszty/[id]', params: { id: k.id } })}
                etykietaDostepnosci={`${k.dostawca}, ${k.kategoria}, ${kwota(k.brutto)}, do opisania`}
              />
            ))
          ) : (
            <Wiersz tytul="Wszystko opisane" podtytul="Nowe faktury kosztowe z KSeF pojawią się tutaj." ikona="checkbox-circle-line" ikonaKolor="sukces" />
          )}
        </Sekcja>

        {terminy.size > 0 ? (
          <Sekcja naglowek="Nadchodzące" naglowekAkcja={{ tytul: 'Ten miesiąc', onPress: () => router.push('/ksiegowosc') }} bezKarty>
            <KartyTerminow
              dzis={DZIS}
              terminy={[...terminy].map(([termin, lista]) => ({ termin, pozycje: lista.map((p) => ({ klucz: p.id, nazwa: p.nazwa, kwotaGr: p.kwota })) }))}
              onPress={() => router.push('/ksiegowosc')}
            />
          </Sekcja>
        ) : null}

        <Sekcja naglowek="Finanse" stopka="Dane przykładowe. Twoje dane pojawią się tu po podłączeniu KSeF w ustawieniach.">
          <Wiersz tytul="Wykresy i raport miesiąca" podtytul="Finanse, VAT należny, należności, klienci" strzalka onPress={() => router.push('/finanse')} />
          <Wiersz tytul="Przepływy pieniężne" strzalka onPress={() => router.push('/przeplywy')} />
          <Wiersz tytul="Podłącz KSeF" akcja strzalka onPress={() => router.push('/wiecej/ustawienia/ksef')} />
        </Sekcja>
      </EkranListy>
    </View>
  );
}

const styles = StyleSheet.create({
  ekran: { flex: 1 },
  akcja: { marginHorizontal: MARGINES, marginTop: ODSTEP.m },
  kropka: { width: 8, height: 8, borderRadius: 4 },
});
