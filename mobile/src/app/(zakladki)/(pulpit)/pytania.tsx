import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { AccessibilityInfo, Platform, StyleSheet, View } from 'react-native';

import { Dotyk } from '@/komponenty/dotyk';
import { EkranOdczytu } from '@/komponenty/ekran-odczytu';
import { EkranListy, Sekcja, Wiersz } from '@/komponenty/lista';
import { KwotaZGroszami } from '@/komponenty/naglowek';
import { PrzyciskGlowny } from '@/komponenty/przycisk-glowny';
import { StanBledu } from '@/komponenty/stan-danych';
import { StanPusty } from '@/komponenty/stan-pusty';
import { SzkieletKwoty } from '@/komponenty/szkielet';
import { Tekst } from '@/komponenty/tekst';
import { ZnakBiura } from '@/komponenty/znak-biura';
import type { PytanieOdBiura } from '@/lib/api/kontrakt-pytania';
import { dataPelna, kwota } from '@/lib/format';
import {
  ileBezOdpowiedzi,
  koniecPytan,
  krokPoPrzelewie,
  licznik,
  nastepne,
  poOdpowiedzi,
  poPrzelewie,
  ponowienie,
  przyciskiPytania,
  pytaniaDoPokazania,
  utworzDotykanie,
  utworzWysylanie,
  wierszeSprzedawcow,
  zdanieKlopotu,
  type Klopot,
  type PoPrzelewie,
  type PrzyciskPytania,
  type SkutekOdpowiedzi,
} from '@/lib/pytania';
import { trasaKosztu, trasaZdjecia } from '@/lib/wydatek/skad';
import { useBiuro } from '@/stan/biuro';
import { useStanFaktur } from '@/stan/faktury';
import { usePrzebieg } from '@/stan/przebieg-pytan';
import { usePytania, type Pytania } from '@/stan/pytania';
import { useSwiezyPoPowrocie } from '@/stan/swiezy';
import { CEL_DOTYKU, MARGINES, ODSTEP } from '@/wyglad/odstepy';

/**
 * Pytania od biura (Z-030): jedno naraz, odpowiedź jednym dotknięciem, potem następne.
 * Klucz firmy: po zmianie firmy w Więcej ekran zaczyna od nowa z pytaniami tamtej firmy.
 */
export default function EkranPytan() {
  const pytania = usePytania();
  return <PytaniaFirmy key={pytania.firma ?? ''} pytania={pytania} />;
}

function PytaniaFirmy({ pytania }: { pytania: Pytania }) {
  const router = useRouter();
  const { dane: konto, odswiezWydatki } = useStanFaktur();
  const biuro = useBiuro();
  const [wyslij] = useState(() => utworzWysylanie());
  const [dotykanie] = useState(() => utworzDotykanie());
  const [wysylana, setWysylana] = useState<{ p: PytanieOdBiura; odpowiedz: string }>();
  const [klopot, setKlopot] = useState<Klopot>();
  /** Odpowiedź o przelewie jest zapisana, a biuro potrzebuje jeszcze dokumentu: stoi w miejscu następnego pytania. */
  const [krok, setKrok] = useState<PoPrzelewie | null>(null);
  /** Pytania o przelew z odpowiedzią „mam rachunek”, po której klient nie dodał jeszcze kosztu. */
  const [bezRachunku, setBezRachunku] = useState<string[]>([]);

  // Powrót z formularza kosztu albo z aparatu: pytanie mogło się w tym czasie zamknąć.
  useSwiezyPoPowrocie(() => void pytania.odswiez(), konto.bezSieci, 0);
  useSwiezyPoPowrocie(() => void biuro.odswiez(), konto.bezSieci);

  const lista = pytaniaDoPokazania(pytania.dane);
  const { przebieg, setPrzebieg, sprawdzane } = usePrzebieg(pytania, {
    wstrzymaj: wysylana !== undefined,
    // Dodany rachunek kończy prośbę o niego; „Wstecz” i anulowanie ją zostawiają.
    poZapisie: (id) => {
      setKrok((k) => (k?.p.id === id ? null : k));
      setBezRachunku((x) => x.filter((y) => y !== id));
    },
    poSprawdzeniu: dotykanie.nowaTresc,
  });

  const odpowiedz = async (p: PytanieOdBiura, id: string) => {
    const start = () => {
      setWysylana({ p, odpowiedz: id });
      setKlopot(undefined);
    };
    const usun = (pytanieId: string) => {
      setPrzebieg((s) => poOdpowiedzi(s, pytanieId));
      const nowyKrok = poPrzelewie(p, id);
      setKrok(nowyKrok);
      if (nowyKrok?.maRachunek) setBezRachunku((x) => [...x, pytanieId]);
      dotykanie.nowaTresc();
      pytania.usun(pytanieId);
      // Serwer oznaczył koszt jako opisany: bez tego Pulpit dalej prosiłby o jego opis.
      if (p.rodzaj === 'expense.review') void odswiezWydatki();
    };
    const skutek = await wyslij({ ...pytania, usun, start }, p, id, pytania.firma).catch(
      (): SkutekOdpowiedzi => ({ rodzaj: 'nieudana', zdanie: 'Spróbuj ponownie za chwilę.', ponow: true }),
    );
    // `null`: drugie dotknięcie, wynik pokaże pierwsze.
    if (!skutek) return;
    setWysylana(undefined);
    if (skutek.rodzaj === 'zapisana') {
      AccessibilityInfo.announceForAccessibility('Odpowiedź zapisana');
      return void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    const nowy: Klopot =
      skutek.rodzaj === 'nieaktualne' ? { p, rodzaj: 'nieaktualne' } : { p, rodzaj: 'nieudana', zdanie: skutek.zdanie, odpowiedz: skutek.ponow ? id : undefined };
    setKlopot(nowy);
    // `accessibilityLiveRegion` działa tylko na Androidzie, VoiceOver potrzebuje ogłoszenia.
    if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(zdanieKlopotu(nowy, p).tytul);
  };

  const dotkniecie = (p: PytanieOdBiura, { akcja }: PrzyciskPytania) =>
    dotykanie.dotknij(akcja, {
      odpowiedz: (id) => void odpowiedz(p, id),
      koszt: (id) => router.push(trasaKosztu({ ekran: 'pytania', pytanie: p.id }, id)),
      zdjecie: () => router.push(trasaZdjecia({ ekran: 'pytania', pytanie: p.id })),
      dalej: () => setKrok(null),
    });

  if (!pytania.dane && konto.zrodlo === 'baza' && !pytania.firma && konto.stan !== 'ladowanie') {
    return (
      <EkranListy onOdswiez={konto.odswiez}>
        {konto.stan === 'blad' ? (
          <StanBledu dane={konto} tytul="Nie udało się wczytać pytań" />
        ) : (
          <StanPusty ikona="building2-line" tytul="Nie ma wybranej firmy" opis="Pytania od biura dotyczą firmy. Wybierz ją w zakładce Więcej." />
        )}
      </EkranListy>
    );
  }

  if (!pytania.dane && pytania.stan === 'ladowanie') {
    // Szkielet w kształcie jednej karty pytania, nie listy.
    return (
      <EkranListy>
        <View accessible accessibilityRole="progressbar" accessibilityLabel="Wczytujemy pytania od biura…">
          <SzkieletKwoty />
        </View>
      </EkranListy>
    );
  }

  const p = wysylana?.p.id === przebieg.biezace ? wysylana?.p : lista.find((x) => x.id === przebieg.biezace);
  return (
    // Klucz pytania: następne zaczyna się od góry, także po przewinięciu długiej listy sprzedawców.
    <EkranOdczytu
      key={krok ? `po-${krok.p.id}` : (przebieg.biezace ?? '')}
      odczyt={{ ...pytania, odswiez: async () => void (await Promise.all([pytania.odswiez(), biuro.odswiez()])) }}
      tytulBledu="Nie udało się wczytać pytań"
      szkielet="Wczytujemy pytania od biura"
      nadTrescia={
        biuro.znak ? (
          <View style={styles.biuro}>
            <ZnakBiura znak={biuro.znak} />
          </View>
        ) : null
      }>
      {({ mozeOdpowiadac }) => {
        if (krok) {
          const { tytul, opis, przyciski } = krokPoPrzelewie(krok, przebieg);
          return (
            <>
              <Sekcja swobodna>
                <Tresc p={krok.p} tytul={tytul} opis={opis} />
              </Sekcja>
              <View style={styles.przyciski}>
                {przyciski.map((x) => (
                  <Przycisk key={x.tytul} p={x} trwa={false} onPress={() => dotkniecie(krok.p, x)} />
                ))}
              </View>
            </>
          );
        }
        const zdanie = klopot ? zdanieKlopotu(klopot, p ?? null) : undefined;
        if (!p && zdanie && klopot?.rodzaj === 'nieudana') {
          return (
            <StanPusty
              ikona="error-warning-line"
              tytul={zdanie.tytul}
              opis={zdanie.opis}
              akcja={{ tytul: 'Sprawdź listę pytań', onPress: () => void pytania.odswiez().then(() => setKlopot(undefined)) }}
            />
          );
        }
        if (!p) {
          const koniec = przebieg.odpowiedziane.length > 0 ? koniecPytan(bezRachunku.length > 0) : null;
          return (
            <>
              {zdanie ? <Sekcja stopka={`${zdanie.tytul}. ${zdanie.opis}`} /> : null}
              <StanPusty
                ikona={koniec ? 'checkbox-circle-line' : 'question-line'}
                tytul={koniec?.tytul ?? 'Nie ma pytań od biura'}
                opis={koniec?.opis ?? 'Gdy biuro o coś zapyta, zobaczysz to tutaj i na Pulpicie.'}
                akcja={{ tytul: 'Wróć na Pulpit', onPress: () => router.back() }}
              />
            </>
          );
        }
        const trwa = wysylana !== undefined;
        const ponow = ponowienie(klopot, p);
        const oPoprzednim = klopot !== undefined && klopot.p.id !== p.id;
        const sprzedawcy = wierszeSprzedawcow(p);
        const dalej = () => {
          setKlopot(undefined);
          setPrzebieg(nastepne);
        };
        return (
          <>
            {zdanie && oPoprzednim ? <Sekcja stopka={`${zdanie.tytul}. ${zdanie.opis}`} /> : null}
            <Sekcja
              naglowek={licznik(przebieg)}
              naglowekAkcja={ileBezOdpowiedzi(przebieg) > 1 && !trwa ? { tytul: 'Następne', onPress: dalej } : undefined}
              swobodna>
              <Tresc p={p} />
            </Sekcja>
            {sprzedawcy ? (
              <Sekcja naglowek={sprzedawcy.naglowek}>
                {sprzedawcy.wiersze.map((w, i) => (
                  <Wiersz key={`${i}-${w.tytul}`} {...w} />
                ))}
              </Sekcja>
            ) : null}
            {zdanie && !oPoprzednim ? (
              <View accessibilityLiveRegion="polite">
                <Sekcja>
                  <Wiersz tytul={zdanie.tytul} podtytul={zdanie.opis} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
                  {ponow ? <Wiersz tytul="Wyślij jeszcze raz" akcja onPress={() => void odpowiedz(p, ponow)} /> : null}
                </Sekcja>
              </View>
            ) : null}
            {pytania.blad && sprawdzane !== p.id && przebieg.zKosztem.includes(p.id) ? (
              <Sekcja stopka="Wydatek z tego pytania jest już dodany, nie dodawaj go drugi raz. Pytanie może zniknąć, gdy lista się odświeży." />
            ) : null}
            {sprawdzane === p.id ? (
              // Koszt jest na serwerze, a pytanie może za chwilę zniknąć: bez przycisków klient nie odpowie na następne.
              <View accessibilityLiveRegion="polite">
                <Sekcja stopka="Wydatek jest dodany. Sprawdzamy, czy biuro pyta o coś jeszcze…" />
              </View>
            ) : mozeOdpowiadac ? (
              <View style={styles.przyciski}>
                {przyciskiPytania(p, mozeOdpowiadac).map((x) => (
                  <Przycisk
                    key={x.tytul}
                    p={x}
                    trwa={x.akcja.rodzaj === 'odpowiedz' && wysylana?.p.id === p.id && wysylana.odpowiedz === x.akcja.id}
                    onPress={() => (trwa ? undefined : dotkniecie(p, x))}
                  />
                ))}
              </View>
            ) : (
              <Sekcja stopka="Na pytania biura odpowiada właściciel albo administrator firmy." />
            )}
          </>
        );
      }}
    </EkranOdczytu>
  );
}

/** Pytanie i to, czego dotyczy: kwota, sprzedawca albo odbiorca, dzień. Sprzedawcy bez dokumentu mają osobną kartę. */
function Tresc({ p, tytul = p.pytanie, opis }: { p: PytanieOdBiura; tytul?: string; opis?: string }) {
  const suma = p.kwotaGr !== null && p.waluta !== null ? kwota(p.kwotaGr, p.waluta) : null;
  const kontrahent = p.sprzedawcy.length === 0 ? p.kontrahent : null;
  return (
    <View style={styles.tresc}>
      <Tekst styl="title3">{tytul}</Tekst>
      {opis ? (
        <Tekst styl="subheadline" kolor="etykietaDrugorzedna">
          {opis}
        </Tekst>
      ) : null}
      {suma || kontrahent || p.data ? (
        <View style={styles.czego} accessible accessibilityLabel={[kontrahent, suma, p.data ? dataPelna(p.data) : null].filter(Boolean).join(', ')}>
          {kontrahent ? <Tekst styl="headline">{kontrahent}</Tekst> : null}
          {suma ? <KwotaZGroszami wartosc={suma} styl="title1" /> : null}
          {p.data ? (
            <Tekst styl="subheadline" kolor="etykietaDrugorzedna">
              {dataPelna(p.data)}
            </Tekst>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function Przycisk({ p, trwa, onPress }: { p: PrzyciskPytania; trwa: boolean; onPress: () => void }) {
  if (p.wyglad !== 'tekst') return <PrzyciskGlowny tytul={p.tytul} wariant={p.wyglad} trwa={trwa} onPress={onPress} />;
  return (
    <Dotyk onPress={onPress} accessibilityRole="button" accessibilityState={{ busy: trwa }} style={styles.tekstowy}>
      <Tekst styl="callout" kolor="akcent" waga="medium" style={styles.srodek}>
        {trwa ? 'Wysyłamy…' : p.tytul}
      </Tekst>
    </Dotyk>
  );
}

const styles = StyleSheet.create({
  biuro: { marginHorizontal: MARGINES, marginTop: ODSTEP.s },
  tresc: { gap: ODSTEP.m },
  czego: { gap: ODSTEP.xxs },
  przyciski: { marginHorizontal: MARGINES, marginTop: ODSTEP.l, gap: ODSTEP.s },
  tekstowy: { minHeight: CEL_DOTYKU, justifyContent: 'center', paddingHorizontal: ODSTEP.m },
  srodek: { textAlign: 'center' },
});
