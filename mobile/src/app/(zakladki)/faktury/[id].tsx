import * as Haptics from 'expo-haptics';
import { Stack, useIsPreview, useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Share, StyleSheet, View } from 'react-native';

import { bruttoPozycji, cenaPozycji, NAZWA_RODZAJU, nettoPozycji, SPRZEDAWCA, stawkaTekst, vatPozycji, type Faktura, type StatusKsef } from '@/dane-przykladowe';
import { KONTRAHENCI } from '@/dane-przykladowe/kontrahenci';
import { EkranListy, Sekcja, Wiersz } from '@/komponenty/lista';
import { NaglowekKwoty } from '@/komponenty/naglowek';
import { OsStatusu, type Krok } from '@/komponenty/os-statusu';
import { PotwierdzenieKsef } from '@/komponenty/potwierdzenie-ksef';
import { PrzyciskGlowny } from '@/komponenty/przycisk-glowny';
import { RzadAkcji, type Akcja } from '@/komponenty/rzad-akcji';
import { StanPusty } from '@/komponenty/stan-pusty';
import { SzkieletListy } from '@/komponenty/szkielet';
import { potwierdz } from '@/komponenty/potwierdz';
import { naStronie, otworzNaStronie } from '@/komponenty/na-stronie';
import { kopiaNaTelefonie } from '@/lib/faktura/wystawienie';
import { dataKrotka, dataPelna, kwota } from '@/lib/format';
import { doZaplaty, pozostaloDoZaplaty, statusFaktury } from '@/lib/status-faktury';
import { useStanFaktur } from '@/stan/faktury';
import { useUdostepnijPdf } from '@/stan/pdf';
import { MARGINES, ODSTEP } from '@/wyglad/odstepy';
import { IKONY_PASKA } from '@/wyglad/ikony-paska';
import { useKoloryPaska, useTytulNaGradiencie } from '@/wyglad/naglowki';

const NAZWA_STATUSU_KSEF: Record<StatusKsef, string> = {
  przyjeta: 'Przyjęta w KSeF',
  wysylanie: 'Wysyłanie do KSeF',
  odrzucona: 'Odrzucona',
  robocza: 'Szkic',
  blad: 'Błąd wysyłki',
};

/** Podsumowanie VAT według stawek (tabela „Stawka, Netto, VAT, Brutto” ze strony); zw i np osobno, nie jako 0%. */
function wedlugStawek(f: Faktura) {
  const mapa = new Map<string, { netto: number; vat: number; brutto: number }>();
  for (const p of f.pozycje) {
    const klucz = stawkaTekst(p);
    const w = mapa.get(klucz) ?? { netto: 0, vat: 0, brutto: 0 };
    mapa.set(klucz, { netto: w.netto + nettoPozycji(p), vat: w.vat + vatPozycji(p), brutto: w.brutto + bruttoPozycji(p) });
  }
  return [...mapa.entries()];
}

/**
 * Szczegół faktury: odpowiednik `invoices/[id]` w układzie Revolut Business
 * (D14; WZORCE-MOBBIN.md 3.3 i 3.7): kwota, rząd akcji, historia jako oś,
 * potem Nabywca, Pozycje i VAT, Płatność, Dokument, Sprzedawca. Po wysłaniu z
 * formularza na górze karta „Wysyłamy do KSeF” → „Przyjęta w KSeF” (8.4).
 * Rzadsze akcje (XML, korekta, duplikat, cykliczna) w menu „…”.
 */
export default function EkranFaktury() {
  const pasek = useKoloryPaska(true);
  const router = useRouter();
  // `uwaga`: szkic zapisany z formularza, ale kolejka KSeF odmówiła (M8); zdanie serwera, co zrobić.
  const { id, uwaga } = useLocalSearchParams<{ id: string; uwaga?: string }>();
  const { faktury, przelaczZaplate, wyslijDoKsef, wrocDoSzkicu, usunSzkic, potwierdzenie, pokazPotwierdzenie, dzis, dane } = useStanFaktur();
  const zBazy = dane.zrodlo === 'baza';
  // W podglądzie z przytrzymania wiersza ekran nie ustawia paska nawigacji.
  const podglad = useIsPreview();
  const { tytul, onScroll, scrollEventThrottle } = useTytulNaGradiencie();
  const f = faktury.find((x) => x.id === id);
  const [wysylanie, setWysylanie] = useState(false);
  // M8b: „Wróć do szkicu” i usunięcie szkicu na prawdziwym koncie idą przez API (kółko w przycisku).
  const [cofanie, setCofanie] = useState(false);
  const [bladWysylki, setBladWysylki] = useState<string>();
  // PDF z serwera w arkuszu udostępniania (M10a); na danych przykładowych opis faktury.
  const udostepnijPdf = useUdostepnijPdf();

  if (!f) {
    // Link do faktury przy pierwszym wczytaniu listy z bazy: szkielet, zanim powiemy, że jej nie ma.
    if (zBazy && dane.stan === 'ladowanie') {
      return (
        <EkranListy>
          <SzkieletListy wiersze={3} etykieta="Wczytujemy fakturę" />
        </EkranListy>
      );
    }
    return (
      <EkranListy>
        <StanPusty
          ikona="file-unknow-line"
          tytul="Nie ma takiej faktury"
          opis={zBazy ? 'Mogła zostać usunięta albo należy do innej firmy. Telefon pokazuje 200 ostatnich faktur.' : 'Mogła zostać usunięta na komputerze.'}
        />
      </EkranListy>
    );
  }
  const status = statusFaktury(f, dzis);
  const mozeZaplacic = doZaplaty(f) || f.zaplacona;
  const przyjeta = f.statusKsef === 'przyjeta';
  // Dane przykładowe: karta kontrahenta po nazwie. Z bazy: adres i e-mail z faktury (karta kontrahenta w M10).
  const nabywca = zBazy ? undefined : KONTRAHENCI.find((k) => k.nazwa === f.kontrahent);
  const adresNabywcy = f.adresKontrahenta ?? nabywca?.adres;
  const emailNabywcy = f.emailKontrahenta ?? nabywca?.email;
  const sprzedawca = f.sprzedawca ?? (zBazy ? undefined : { nazwa: SPRZEDAWCA.nazwa, adres: SPRZEDAWCA.adres, nip: SPRZEDAWCA.nip });
  const bank = f.bank ?? (zBazy ? undefined : SPRZEDAWCA.bank);
  const waluta = f.waluta;
  const doZaplatyKwota = pozostaloDoZaplaty(f);
  const vat = f.brutto - f.netto;

  /** Odmowa serwera przy zmianie faktury: zdanie nad przyciskami i wibracja (ZASADY-DESIGNU.md, sekcja 7). */
  const odmowa = (komunikat: string) => {
    setBladWysylki(komunikat);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  };

  const usun = () =>
    potwierdz({ tytul: 'Usunąć szkic?', opis: 'Numer faktury będzie można użyć ponownie.', potwierdz: 'Usuń szkic' }, () => {
      void usunSzkic(f.id).then((wynik) => (wynik.ok ? router.back() : odmowa(wynik.komunikat)));
    });

  // Jak „Wróć do szkicu” na stronie: dane wysyłki znikają, numer zostaje; potem szkic poprawisz i wyślesz.
  const doSzkicu = () =>
    potwierdz(
      { tytul: 'Wrócić do szkicu?', opis: 'Dane wysyłki zostaną wyczyszczone, numer faktury zostaje.', potwierdz: 'Wróć do szkicu', zwykly: true },
      () => {
        setCofanie(true);
        setBladWysylki(undefined);
        void wrocDoSzkicu(f.id).then((wynik) => {
          setCofanie(false);
          if (!wynik.ok) odmowa(wynik.komunikat);
        });
      },
    );

  // Zmiana szkicu na prawdziwym koncie (M8b): formularz z jego danymi, zapis usuwa stary szkic i zapisuje nowy
  // (strona zmienia szkic tak samo: usunięcie i nowa faktura). Szkic, którego telefon nie skopiuje, na stronie.
  const edytuj = () =>
    zBazy && (f.rodzaj !== 'vat' || !kopiaNaTelefonie(f))
      ? naStronie('edycja', f.id)
      : router.push({ pathname: '/faktury/nowa/[rodzaj]', params: { rodzaj: f.rodzaj, edytuj: f.id, wprost: '1' } });

  // Szkic do KSeF: na prawdziwym koncie przez API (M8), z kółkiem w przycisku i zdaniem serwera przy odmowie.
  const wyslij = async () => {
    if (wysylanie) return;
    setWysylanie(true);
    setBladWysylki(undefined);
    const wynik = await wyslijDoKsef(f.id);
    setWysylanie(false);
    if (wynik.ok) {
      if (zBazy) pokazPotwierdzenie(f.id);
      return;
    }
    if (zBazy) {
      setBladWysylki(wynik.komunikat);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    }
  };
  const powodBezWysylki = bladWysylki ?? (f.statusKsef === 'robocza' ? uwaga : undefined);
  // Jak na stronie (`DraftInvoiceActions`): ze szkicu do KSeF idzie tylko zwykła faktura VAT.
  const szkicDoWysylki = f.statusKsef === 'robocza' && (!zBazy || f.rodzaj === 'vat');

  const stawki = wedlugStawek(f);

  // Rząd akcji przyjętej faktury (WZORCE-MOBBIN.md 3.7); reszta w menu „…”.
  const akcje: Akcja[] = [
    ...(mozeZaplacic
      ? [{ tytul: f.zaplacona ? 'Cofnij zapłatę' : 'Zapłacona', ikona: f.zaplacona ? ('arrow-go-back-line' as const) : ('check-line' as const), onPress: () => przelaczZaplate(f) }]
      : []),
    { tytul: 'E-mail', ikona: 'mail-line', onPress: () => router.push({ pathname: '/faktury/email', params: { id: f.id } }) },
    { tytul: 'PDF', ikona: 'file-download-line', onPress: () => udostepnijPdf(f) },
    ...(status.zalegla
      ? [{ tytul: 'Przypomnij', ikona: 'notification3-line' as const, onPress: () => router.push({ pathname: '/faktury/przypomnienie', params: { id: f.id } }) }]
      : []),
  ];

  // Historia: wystawienie, KSeF, zapłata. Jedna nazwa statusu: „Przyjęta w KSeF” (3.3).
  const kroki: Krok[] = [
    { tytul: f.statusKsef === 'robocza' ? 'Szkic' : 'Wystawiona', opis: dataPelna(f.dataWystawienia), stan: f.statusKsef === 'robocza' ? 'trwa' : 'zrobione' },
    f.statusKsef === 'odrzucona'
      ? { tytul: 'Odrzucona przez KSeF', opis: f.blad?.komunikat, stan: 'blad' }
      : f.statusKsef === 'blad'
        ? { tytul: 'Błąd wysyłki do KSeF', opis: f.blad?.komunikat ?? 'Szczegóły i ponowienie na faktway.pl', stan: 'blad' }
        : f.statusKsef === 'wysylanie'
          ? { tytul: 'Wysyłanie do KSeF', opis: 'KSeF zwykle potwierdza w kilka sekund', stan: 'trwa' }
          : f.statusKsef === 'przyjeta'
            ? { tytul: 'Przyjęta w KSeF', opis: zBazy ? 'Nabywca widzi ją w KSeF' : 'Nabywca widzi ją w KSeF, UPO zapisane', stan: 'zrobione' }
            : { tytul: 'Przyjęcie w KSeF', opis: 'Po wysłaniu szkicu', stan: 'czeka' },
    f.zaplacona
      ? { tytul: 'Zapłacona', stan: 'zrobione' }
      : {
          tytul: status.zalegla ? 'Po terminie' : f.zaplacono ? 'Zapłacona częściowo' : 'Czeka na zapłatę',
          opis: f.zaplacono ? `wpłacono ${kwota(f.zaplacono, waluta)}, termin ${dataKrotka(f.terminPlatnosci)}` : `termin ${dataKrotka(f.terminPlatnosci)}`,
          stan: status.zalegla ? 'blad' : 'czeka',
        },
  ];

  const pobierz = (co: string) => void Share.share({ message: `${co}: faktura ${f.numer} (${f.kontrahent}).` });

  return (
    <>
      {podglad ? null : (
        <>
          <Stack.Screen options={{ title: f.numer, headerTitleStyle: tytul }} />
          <Stack.Toolbar placement="right" {...pasek.narzedzia}>
            <Stack.Toolbar.Button icon={IKONY_PASKA.udostepnij} iconRenderingMode="template" tintColor={pasek.ikona} accessibilityLabel="Pobierz PDF i udostępnij" onPress={() => udostepnijPdf(f)} />
            <Stack.Toolbar.Menu icon={IKONY_PASKA.wiecej} iconRenderingMode="template" tintColor={pasek.ikona} title="Akcje faktury" accessibilityLabel="Akcje faktury">
              <Stack.Toolbar.MenuAction icon="envelope" onPress={() => router.push({ pathname: '/faktury/email', params: { id: f.id } })}>
                Wyślij e-mailem
              </Stack.Toolbar.MenuAction>
              <Stack.Toolbar.MenuAction icon="doc.richtext" onPress={() => udostepnijPdf(f)}>
                Pobierz PDF
              </Stack.Toolbar.MenuAction>
              {przyjeta ? (
                <Stack.Toolbar.MenuAction icon="chevron.left.forwardslash.chevron.right" onPress={() => (zBazy ? naStronie('xml', f.id) : pobierz('XML'))}>
                  Pobierz XML
                </Stack.Toolbar.MenuAction>
              ) : null}
              {przyjeta && (zBazy ? f.rodzaj === 'vat' : f.rodzaj !== 'korygujaca') ? (
                <Stack.Toolbar.MenuAction
                  icon="arrow.uturn.left.square"
                  onPress={() => router.push({ pathname: '/faktury/nowa/[rodzaj]', params: { rodzaj: 'korygujaca', z: f.id, wprost: '1' } })}>
                  Korekta
                </Stack.Toolbar.MenuAction>
              ) : null}
              {f.rodzaj === 'vat' ? (
                <Stack.Toolbar.MenuAction icon="plus.square.on.square" onPress={() => router.push({ pathname: '/faktury/nowa/[rodzaj]', params: { rodzaj: 'vat', wzor: f.id, wprost: '1' } })}>
                  Duplikuj
                </Stack.Toolbar.MenuAction>
              ) : null}
              {przyjeta && f.rodzaj === 'vat' ? (
                <Stack.Toolbar.MenuAction icon="arrow.triangle.2.circlepath" onPress={() => router.push({ pathname: '/faktury/cykliczna', params: { wzor: f.id } })}>
                  Ustaw jako cykliczną
                </Stack.Toolbar.MenuAction>
              ) : null}
              {f.statusKsef === 'odrzucona' || (zBazy && f.statusKsef === 'blad') ? (
                <Stack.Toolbar.MenuAction icon="arrow.uturn.backward" onPress={zBazy ? doSzkicu : () => void wrocDoSzkicu(f.id)}>
                  Wróć do szkicu
                </Stack.Toolbar.MenuAction>
              ) : null}
              {f.statusKsef === 'robocza' ? (
                <Stack.Toolbar.MenuAction icon="trash" destructive onPress={usun}>
                  Usuń szkic
                </Stack.Toolbar.MenuAction>
              ) : null}
            </Stack.Toolbar.Menu>
          </Stack.Toolbar>
        </>
      )}

      <EkranListy gradient onScroll={onScroll} scrollEventThrottle={scrollEventThrottle}>
        <NaglowekKwoty podpis={f.kontrahent} podpisWyrozniony wartosc={kwota(f.brutto, waluta)} status={status.tekst} statusKolor={status.kolor} />

        {!podglad && potwierdzenie === f.id ? (
          <PotwierdzenieKsef
            faktura={f}
            onEmail={() => router.push({ pathname: '/faktury/email', params: { id: f.id } })}
            onUdostepnij={() => udostepnijPdf(f)}
            onGotowe={() => pokazPotwierdzenie(undefined)}
          />
        ) : null}

        {!podglad && powodBezWysylki ? (
          <Sekcja
            naglowek={f.statusKsef === 'robocza' ? 'Nie wysłaliśmy do KSeF' : 'Nie zmieniliśmy faktury'}
            stopka={f.statusKsef === 'robocza' ? 'Szkic jest zapisany. Gdy to poprawisz, wyślij go jeszcze raz.' : undefined}>
            <Wiersz tytul={powodBezWysylki} ikona="alert-fill" ikonaKolor="ostrzezenie" />
          </Sekcja>
        ) : null}

        {!podglad && f.statusKsef === 'robocza' && !szkicDoWysylki ? (
          // Szkic zaliczki, rozliczenia albo korekty (M8b): jak na stronie, bez późniejszej wysyłki.
          <Sekcja naglowek="Szkic do wystawienia od nowa" stopka="Szkicu zaliczki, rozliczenia ani korekty nie wyślesz do KSeF później (tak samo na stronie). Usuń go i wystaw dokument od nowa, od razu z wysyłką.">
            <Wiersz tytul={NAZWA_RODZAJU[f.rodzaj]} podtytul={f.numer} />
          </Sekcja>
        ) : null}

        {!podglad && (f.statusKsef === 'robocza' || f.statusKsef === 'odrzucona' || (zBazy && f.statusKsef === 'blad')) ? (
          <View style={styles.akcja}>
            {f.statusKsef === 'robocza' && szkicDoWysylki ? (
              <>
                <PrzyciskGlowny tytul="Wyślij do KSeF" ikona="send-plane-line" trwa={wysylanie} onPress={() => void wyslij()} />
                <PrzyciskGlowny tytul="Edytuj" ikona="pencil-line" wariant="drugorzedny" onPress={edytuj} />
              </>
            ) : f.statusKsef === 'robocza' ? (
              <PrzyciskGlowny tytul="Usuń szkic" ikona="delete-bin-line" wariant="drugorzedny" onPress={usun} />
            ) : f.statusKsef === 'blad' ? (
              // Błąd wysyłki (M8b): „Wyślij ponownie” jak na stronie; czy wolno, mówi serwer (np. błąd danych: wróć do szkicu).
              <>
                <PrzyciskGlowny tytul="Wyślij ponownie" ikona="send-plane-line" trwa={wysylanie} onPress={() => void wyslij()} />
                <PrzyciskGlowny tytul="Wróć do szkicu" ikona="arrow-go-back-line" wariant="drugorzedny" trwa={cofanie} onPress={doSzkicu} />
              </>
            ) : zBazy ? (
              // Odrzucona przez KSeF: jak na stronie najpierw szkic, potem poprawka i wysyłka.
              <PrzyciskGlowny tytul="Wróć do szkicu" ikona="arrow-go-back-line" trwa={cofanie} onPress={doSzkicu} />
            ) : (
              // Odrzucona: najpierw poprawka (np. NIP), ponowna wysyłka bez zmian jako druga droga.
              <>
                <PrzyciskGlowny tytul="Popraw fakturę" ikona="pencil-line" onPress={edytuj} />
                <PrzyciskGlowny tytul="Wyślij ponownie bez zmian" ikona="send-plane-line" wariant="drugorzedny" onPress={() => void wyslij()} />
              </>
            )}
          </View>
        ) : null}
        {!podglad && przyjeta && potwierdzenie !== f.id ? <RzadAkcji akcje={akcje} /> : null}

        {f.blad ? (
          <Sekcja
            naglowek={f.statusKsef === 'blad' ? 'Dlaczego wysyłka się nie udała' : 'Dlaczego KSeF odrzucił fakturę'}
            stopka={
              [
                f.blad.podpowiedz,
                zBazy ? (f.statusKsef === 'blad' ? 'Wyślij ponownie albo wróć do szkicu i popraw dane.' : 'Wróć do szkicu, popraw dane i wyślij jeszcze raz.') : '',
              ]
                .filter(Boolean)
                .join(' ') || undefined
            }>
            <Wiersz tytul={f.blad.komunikat} ikona="alert-fill" ikonaKolor="blad" />
            {f.blad.pole ? <Wiersz tytul="Pole" wartosc={f.blad.pole} /> : null}
            {zBazy ? (
              <Wiersz tytul="Otwórz fakturę na stronie" strzalka onPress={() => otworzNaStronie('edycja', f.id)} />
            ) : (
              <Wiersz tytul="Ustawienia KSeF" strzalka onPress={() => router.push('/wiecej/ustawienia/ksef')} />
            )}
          </Sekcja>
        ) : null}

        <Sekcja naglowek="Historia" swobodna>
          <OsStatusu kroki={kroki} />
        </Sekcja>
        {f.numerKsef || przyjeta ? (
          <Sekcja>
            {f.numerKsef ? <Wiersz tytul="Numer KSeF" podtytul={f.numerKsef} zaznaczalna /> : null}
            {przyjeta && !zBazy ? <Wiersz tytul="Urzędowe Poświadczenie Odbioru" podtytul="UPO dostępne" strzalka onPress={() => pobierz('UPO (PDF)')} /> : null}
          </Sekcja>
        ) : null}

        <Sekcja naglowek="Nabywca">
          <Wiersz
            tytul={f.kontrahent}
            podtytul={[adresNabywcy, f.nipKontrahenta ? `NIP: ${f.nipKontrahenta}` : undefined, emailNabywcy].filter(Boolean).join('\n') || undefined}
            zaznaczalna
          />
          {nabywca ? <Wiersz tytul="Karta kontrahenta" strzalka onPress={() => router.push({ pathname: '/wiecej/kontrahenci/[id]', params: { id: nabywca.id } })} /> : null}
        </Sekcja>

        <Sekcja naglowek="Pozycje">
          {f.pozycje.map((p, i) => (
            <Wiersz
              key={i}
              tytul={p.nazwa}
              podtytul={`${p.ilosc.toLocaleString('pl-PL')} ${p.jednostka} × ${cenaPozycji(p, waluta)} netto · VAT ${stawkaTekst(p)}`}
              wartosc={kwota(bruttoPozycji(p), waluta)}
              wartoscKolor="etykieta"
            />
          ))}
          {stawki.length > 1
            ? stawki.map(([stawka, w]) => (
                <Wiersz key={`stawka-${stawka}`} tytul={`Stawka ${stawka}`} podtytul={`Netto ${kwota(w.netto, waluta)}, VAT ${kwota(w.vat, waluta)}`} wartosc={kwota(w.brutto, waluta)} />
              ))
            : null}
          <Wiersz tytul="Razem netto" wartosc={kwota(f.netto, waluta)} />
          <Wiersz tytul="VAT" wartosc={kwota(vat, waluta)} />
          <Wiersz tytul="Razem brutto" wartosc={kwota(f.brutto, waluta)} wartoscKolor="etykieta" />
        </Sekcja>

        <Sekcja naglowek="Płatność">
          <Wiersz tytul="Do zapłaty" wartosc={kwota(doZaplatyKwota, waluta)} wartoscKolor="etykieta" />
          <Wiersz tytul="Termin" wartosc={dataPelna(f.terminPlatnosci)} />
          <Wiersz tytul="Forma płatności" wartosc={f.metodaPlatnosci} />
          {f.rachunek ? <Wiersz tytul="Rachunek" podtytul={f.rachunek} zaznaczalna /> : null}
          {f.rachunek && bank ? <Wiersz tytul="Bank" wartosc={bank} /> : null}
          {f.mpp ? <Wiersz tytul="MPP" wartosc="Mechanizm podzielonej płatności" /> : null}
        </Sekcja>

        <Sekcja naglowek={`${NAZWA_RODZAJU[f.rodzaj]} nr ${f.numer}`}>
          <Wiersz tytul="Data wystawienia" wartosc={dataPelna(f.dataWystawienia)} />
          {f.rodzaj === 'vat' ? <Wiersz tytul="Data sprzedaży" wartosc={dataPelna(f.dataSprzedazy ?? f.dataWystawienia)} /> : null}
          <Wiersz
            tytul="Status KSeF"
            wartosc={NAZWA_STATUSU_KSEF[f.statusKsef]}
            wartoscKolor={f.statusKsef === 'odrzucona' ? 'blad' : f.statusKsef === 'blad' ? 'ostrzezenie' : f.statusKsef === 'przyjeta' ? 'sukces' : undefined}
          />
        </Sekcja>

        {sprzedawca ? (
          <Sekcja naglowek="Sprzedawca">
            <Wiersz tytul={sprzedawca.nazwa} podtytul={[sprzedawca.adres, sprzedawca.nip ? `NIP: ${sprzedawca.nip}` : undefined].filter(Boolean).join('\n') || undefined} zaznaczalna />
          </Sekcja>
        ) : null}

        {f.uwagi ? (
          <Sekcja naglowek="Uwagi">
            <Wiersz tytul={f.uwagi} />
          </Sekcja>
        ) : null}
      </EkranListy>
    </>
  );
}

const styles = StyleSheet.create({
  akcja: { marginHorizontal: MARGINES, marginTop: ODSTEP.m, gap: ODSTEP.s },
});
