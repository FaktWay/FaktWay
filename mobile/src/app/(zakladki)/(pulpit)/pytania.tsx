import { useNavigation, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useState } from 'react';
import { AccessibilityInfo, StyleSheet, View } from 'react-native';

import { Dotyk } from '@/komponenty/dotyk';
import { EkranOdczytu } from '@/komponenty/ekran-odczytu';
import { EkranListy, Sekcja, Wiersz } from '@/komponenty/lista';
import { KwotaZGroszami } from '@/komponenty/naglowek';
import { PrzyciskGlowny } from '@/komponenty/przycisk-glowny';
import { StanBledu } from '@/komponenty/stan-danych';
import { StanPusty } from '@/komponenty/stan-pusty';
import { Tekst } from '@/komponenty/tekst';
import type { PytanieOdBiura } from '@/lib/api/kontrakt-pytania';
import { dataPelna, kwota } from '@/lib/format';
import {
  ileBezOdpowiedzi,
  licznik,
  nastepne,
  poOdpowiedzi,
  POCZATEK,
  przyciskiPytania,
  pytaniaDoPokazania,
  utworzWysylanie,
  zgraj,
  type PrzyciskPytania,
} from '@/lib/pytania';
import { useStanFaktur } from '@/stan/faktury';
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

/** Zdanie pod pytaniem, którego dotyczy. `odpowiedz`: ta sama odpowiedź do ponowienia. */
type Klopot = { pytanieId: string; zdanie: string; odpowiedz?: string };

/** Pytania, którego dotyczyła nieudana wysyłka, nie ma już na ekranie, a odpowiedź mogła mimo błędu dojść. */
const BEZ_POTWIERDZENIA = 'Nie mamy potwierdzenia, że poprzednia odpowiedź się zapisała. Jeśli nie, pytanie wróci na listę.';

function PytaniaFirmy({ pytania }: { pytania: Pytania }) {
  const router = useRouter();
  const nawigacja = useNavigation();
  const { dane: konto, koszty, odswiezWydatki } = useStanFaktur();
  const [wyslij] = useState(utworzWysylanie);
  const [zapamietany, setPrzebieg] = useState(POCZATEK);
  const [wysylana, setWysylana] = useState<{ p: PytanieOdBiura; odpowiedz: string }>();
  const [otwierany, setOtwierany] = useState(false);
  const [klopot, setKlopot] = useState<Klopot>();
  const [nieaktualne, setNieaktualne] = useState<string>();

  // Powrót z formularza kosztu albo z aparatu: pytanie mogło się w tym czasie zamknąć.
  useSwiezyPoPowrocie(() => void pytania.odswiez(), konto.bezSieci, 0);

  const lista = pytaniaDoPokazania(pytania.dane);
  // Bez odpowiedzi serwera nie ma czego zgrywać. W trakcie wysyłania też nie: serwer zdejmuje wtedy pytanie z
  // listy, a po nieudanym zapisie oddaje je z powrotem, więc ekran czeka z nim na wynik. Zmiana stanu przy rysowaniu jak w `koszty/[id].tsx`.
  const przebieg = pytania.dane && !wysylana ? zgraj(zapamietany, lista) : zapamietany;
  if (przebieg !== zapamietany) setPrzebieg(przebieg);

  if (!pytania.dane && konto.zrodlo === 'baza' && !pytania.firma && konto.stan === 'blad') {
    return (
      <EkranListy onOdswiez={konto.odswiez}>
        <StanBledu dane={konto} tytul="Nie udało się wczytać pytań" />
      </EkranListy>
    );
  }

  const odpowiedz = async (p: PytanieOdBiura, id: string) => {
    setWysylana({ p, odpowiedz: id });
    setKlopot(undefined);
    setNieaktualne(undefined);
    const usun = (pytanieId: string) => {
      setPrzebieg((s) => poOdpowiedzi(s, pytanieId));
      pytania.usun(pytanieId);
      // Serwer oznaczył koszt jako opisany: bez tego Pulpit dalej prosiłby o jego opis.
      if (p.rodzaj === 'expense.review') void odswiezWydatki();
    };
    const skutek = await wyslij({ ...pytania, usun }, p, id, pytania.firma);
    // `null`: drugie dotknięcie, wynik pokaże pierwsze.
    if (!skutek) return;
    setWysylana(undefined);
    if (skutek.rodzaj === 'zapisana') {
      AccessibilityInfo.announceForAccessibility('Odpowiedź zapisana');
      return void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    if (skutek.rodzaj === 'nieaktualne') setNieaktualne(skutek.zdanie);
    else setKlopot({ pytanieId: p.id, zdanie: skutek.zdanie, odpowiedz: skutek.ponow ? id : undefined });
  };

  const otworzKoszt = async (akcja: { id: string }) => {
    // Formularz czyta koszt z listy w pamięci, a ten mógł dojść po jej wczytaniu (np. zdjęcie od wspólnika).
    if (!koszty.some((k) => k.id === akcja.id)) {
      setOtwierany(true);
      await odswiezWydatki();
      setOtwierany(false);
      if (!nawigacja.isFocused()) return;
    }
    router.push({ pathname: '/koszty/[id]', params: { id: akcja.id } });
  };

  const dotkniecie = (p: PytanieOdBiura, { akcja }: PrzyciskPytania) => {
    if (akcja.rodzaj === 'odpowiedz') void odpowiedz(p, akcja.id);
    else if (akcja.rodzaj === 'koszt') void otworzKoszt(akcja);
    else router.push('/koszty/dodaj');
  };

  const p = wysylana?.p.id === przebieg.biezace ? wysylana?.p : lista.find((x) => x.id === przebieg.biezace);
  return (
    // Klucz pytania: następne zaczyna się od góry, także po przewinięciu długiej listy sprzedawców.
    <EkranOdczytu key={przebieg.biezace ?? ''} odczyt={pytania} tytulBledu="Nie udało się wczytać pytań" szkielet="Wczytujemy pytania od biura">
      {({ mozeOdpowiadac }) => {
        const bezPotwierdzenia = klopot && klopot.pytanieId !== p?.id;
        const nota = nieaktualne || (bezPotwierdzenia && p) ? <Sekcja stopka={nieaktualne ?? BEZ_POTWIERDZENIA} /> : null;
        if (!p && bezPotwierdzenia) {
          return (
            <StanPusty
              ikona="error-warning-line"
              tytul="Sprawdź, czy odpowiedź dotarła"
              opis={BEZ_POTWIERDZENIA}
              akcja={{ tytul: 'Sprawdź', onPress: () => void pytania.odswiez().then(() => setKlopot(undefined)) }}
            />
          );
        }
        if (!p) {
          const koniec = przebieg.odpowiedziane.length > 0;
          return (
            <>
              {nota}
              <StanPusty
                ikona={koniec ? 'checkbox-circle-line' : 'question-line'}
                tytul={koniec ? 'Dziękujemy, to wszystko' : 'Nie ma pytań od biura'}
                opis={koniec ? 'Twoje odpowiedzi są zapisane.' : 'Gdy biuro o coś zapyta, zobaczysz to tutaj i na Pulpicie.'}
                akcja={{ tytul: 'Wróć na Pulpit', onPress: () => router.back() }}
              />
            </>
          );
        }
        const trwa = wysylana !== undefined || otwierany;
        const blad = klopot?.pytanieId === p.id ? klopot : undefined;
        const ponow = blad?.odpowiedz;
        return (
          <>
            {nota}
            <Sekcja
              naglowek={licznik(przebieg)}
              naglowekAkcja={ileBezOdpowiedzi(przebieg) > 1 && !trwa ? { tytul: 'Następne', onPress: () => setPrzebieg(nastepne) } : undefined}
              swobodna>
              <Tresc p={p} />
            </Sekcja>
            {p.sprzedawcy.length > 0 ? (
              <Sekcja naglowek={p.sprzedawcy.length === 1 ? 'Brakuje dokumentu' : 'Brakuje dokumentów'}>
                {p.sprzedawcy.map((s, i) => (
                  <Wiersz key={`${i}-${s.nazwa}`} tytul={s.nazwa} podtytul={s.zwykle ? `Zwykle ${kwota(s.zwykle.kwotaGr, s.zwykle.waluta)}` : undefined} />
                ))}
              </Sekcja>
            ) : null}
            {blad ? (
              <View accessibilityLiveRegion="polite">
                <Sekcja>
                  <Wiersz tytul="Nie udało się wysłać odpowiedzi" podtytul={blad.zdanie} ikona="error-warning-line" ikonaKolor="blad" />
                  {ponow ? <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void odpowiedz(p, ponow)} /> : null}
                </Sekcja>
              </View>
            ) : null}
            {mozeOdpowiadac ? (
              <View style={styles.przyciski}>
                {przyciskiPytania(p, mozeOdpowiadac).map((x) => (
                  <Przycisk
                    key={x.tytul}
                    p={x}
                    trwa={x.akcja.rodzaj === 'odpowiedz' ? wysylana?.p.id === p.id && wysylana.odpowiedz === x.akcja.id : x.akcja.rodzaj === 'koszt' && otwierany}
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
function Tresc({ p }: { p: PytanieOdBiura }) {
  const suma = p.kwotaGr !== null && p.waluta !== null ? kwota(p.kwotaGr, p.waluta) : null;
  const kontrahent = p.sprzedawcy.length === 0 ? p.kontrahent : null;
  return (
    <View style={styles.tresc}>
      <Tekst styl="title3">{p.pytanie}</Tekst>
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
  tresc: { gap: ODSTEP.m },
  czego: { gap: ODSTEP.xxs },
  przyciski: { marginHorizontal: MARGINES, marginTop: ODSTEP.l, gap: ODSTEP.s },
  tekstowy: { minHeight: CEL_DOTYKU, justifyContent: 'center', paddingHorizontal: ODSTEP.m },
  srodek: { textAlign: 'center' },
});
