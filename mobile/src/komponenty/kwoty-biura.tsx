/**
 * „Ten miesiąc” i „Dane do przelewu” z kwotami od biura (Z-036). Rysuje to, co
 * ustalił `lib/kwoty-biura.ts` z odpowiedzi serwera. Własnego wyliczenia, zatwierdzania
 * miesiąca i nadwyżki VAT tu nie ma, żeby klient nie widział dwóch różnych kwot.
 */
import * as Haptics from 'expo-haptics';
import { Stack, useRouter } from 'expo-router';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Share, StyleSheet, View } from 'react-native';

import { KartyTerminow } from '@/komponenty/karty-terminow';
import { EkranListy, Sekcja, usePrzewijanie, Wiersz } from '@/komponenty/lista';
import { otworzStrone } from '@/komponenty/na-stronie';
import { NaglowekKwoty } from '@/komponenty/naglowek';
import { PrzyciskGlowny } from '@/komponenty/przycisk-glowny';
import { StanPusty } from '@/komponenty/stan-pusty';
import { SzkieletKwoty, SzkieletListy } from '@/komponenty/szkielet';
import { Tekst } from '@/komponenty/tekst';
import { ZnakBiura } from '@/komponenty/znak-biura';
import type { PodatekPoliczyBiuro, ZaplataKwotyBiuraOdpowiedz } from '@/lib/api/kontrakt-kwoty-biura';
import { dataPelna, kwota } from '@/lib/format';
import { miesiaceKwot, nadchodzaceBiura, numerDotkniecia, podpisZaplaty, poOdmowieZaplaty, przyciskZaplaty, skladkaZWidoku, wejscieVat, wiadomoscPrzelewu, type Skladka, type WidokKwot } from '@/lib/kwoty-biura';
import { kiedyTermin } from '@/lib/status-faktury';
import { znakPodKwotami } from '@/lib/znak-biura';
import { useBiuro } from '@/stan/biuro';
import type { KontoFirmy } from '@/stan/dane';
import { useStanFaktur } from '@/stan/faktury';
import { nazwaMiesiaca } from '@/stan/ksiegowosc';
import { oznaczKwotyNieaktualne, useModulKsiegowosci, zapiszZaplateKwoty } from '@/stan/kwoty-biura';
import { useSwiezyPoPowrocie } from '@/stan/swiezy';
import { IKONY_PASKA } from '@/wyglad/ikony-paska';
import { useKoloryPaska } from '@/wyglad/naglowki';
import { MARGINES, ODSTEP } from '@/wyglad/odstepy';

/** Bez `bez-biura`: tę firmę obsługuje dotychczasowy ekran. */
export type WidokBiura = Exclude<WidokKwot, { rodzaj: 'bez-biura' }>;

type PropsEkranu = { widok: WidokBiura; odswiez: () => Promise<void>; miesiac: string | undefined; onMiesiac: (m: string) => void; klik: string | undefined };

/** „Ten miesiąc” firmy z biurem oraz miesiąca, za który kwoty wysłało biuro, którego firma już nie ma. */
export function EkranKwotBiura({ widok, odswiez, miesiac, onMiesiac, klik }: PropsEkranu) {
  const pasek = useKoloryPaska(true);
  const { dzis, dane } = useStanFaktur();
  const modul = useModulKsiegowosci();
  const biuro = useBiuro();
  // Kwoty po powrocie do aplikacji odświeża zakładka, a biuro mogło się w tym czasie zmienić.
  useSwiezyPoPowrocie(() => void biuro.odswiez(), dane.bezSieci);
  const { lista, naPoczatek } = usePrzewijanie();
  const naPoczatekTeraz = useEffectEvent(naPoczatek);
  const pierwszyKlik = useRef(klik);
  // Dotknięcie na Pulpicie zmienia miesiąc w otwartej zakładce, która mogła być przewinięta.
  useEffect(() => {
    if (klik === pierwszyKlik.current) return;
    pierwszyKlik.current = klik;
    naPoczatekTeraz();
  }, [klik]);
  const otwarty = 'miesiac' in widok ? widok.miesiac : miesiac;

  // Spółka nie ma tu kwot za żaden miesiąc, więc nie ma czego wybierać.
  const menu =
    widok.rodzaj === 'spolka' ? null : (
      <Stack.Toolbar placement="right" {...pasek.narzedzia}>
        <Stack.Toolbar.Menu icon={IKONY_PASKA.kalendarz} iconRenderingMode="template" tintColor={pasek.ikona} title="Miesiąc rozliczenia" accessibilityLabel="Miesiąc rozliczenia">
          {miesiaceKwot(dzis).map((m) => (
            <Stack.Toolbar.MenuAction key={m} isOn={otwarty === m} onPress={() => onMiesiac(m)}>
              {nazwaMiesiaca(m)}
            </Stack.Toolbar.MenuAction>
          ))}
        </Stack.Toolbar.Menu>
      </Stack.Toolbar>
    );

  if (widok.rodzaj === 'ladowanie' || widok.rodzaj === 'blad') {
    return (
      <>
        {menu}
        <EkranListy {...lista} gradient>
          {widok.rodzaj === 'blad' ? (
            <BladKwot zdanie={widok.zdanie} odswiez={odswiez} />
          ) : (
            <>
              <SzkieletKwoty />
              <SzkieletListy wiersze={4} etykieta="Wczytujemy rozliczenie" />
            </>
          )}
        </EkranListy>
      </>
    );
  }

  const znak = widok.rodzaj === 'kwoty' ? znakPodKwotami(biuro.znak, widok.odBiura) : null;
  return (
    <>
      {menu}
      <EkranListy {...lista} gradient onOdswiez={async () => void (await Promise.all([odswiez(), modul.odswiez(), biuro.odswiez()]))}>
        {widok.rodzaj === 'kwoty' ? (
          <>
            <NaglowekKwoty podpis={`Rozliczenie za ${nazwaMiesiaca(widok.miesiac)}`} wartosc={kwota(widok.sumaGr)} styl="title1" status={widok.status} statusKolor={widok.statusKolor} />
            {widok.uwaga ? <Nota>{widok.uwaga}</Nota> : null}
            <Sekcja
              naglowek="Do zapłaty"
              naglowekWartosc={widok.zaplacono}
              stopka={[widok.zatwierdzenie, widok.bezPrzycisku].filter(Boolean).join(' ')}
            >
              {widok.skladki.flatMap((s) => [
                <WierszSkladki key={s.id} skladka={s} miesiac={widok.miesiac} />,
                s.zmiana ? <ZmianaKwoty key={`${s.id}-zmiana`} zmiana={s.zmiana} /> : null,
              ])}
              {widok.podatki.map((p) => (
                <WierszPodatku key={p.rodzaj} podatek={p} />
              ))}
              {znak ? (
                <View key="biuro" style={styles.znak}>
                  <ZnakBiura znak={znak} />
                </View>
              ) : null}
            </Sekcja>
            {widok.wczesniejsze.length > 0 ? (
              <Sekcja naglowek="Wcześniejsze miesiące">
                {widok.wczesniejsze.map((m) => (
                  <Wiersz
                    key={m.miesiac}
                    tytul={m.tytul}
                    podtytul={m.opis}
                    wartosc={kwota(m.kwotaGr)}
                    strzalka
                    onPress={() => {
                      // Lista stoi nisko, a wybrany miesiąc czyta się od góry.
                      naPoczatek();
                      onMiesiac(m.miesiac);
                    }}
                    etykietaDostepnosci={`${m.tytul}, ${m.zmiana === 'po_zaplacie' ? '' : 'do zapłaty '}${kwota(m.kwotaGr)}. ${m.opis.replace(/\.$/, '')}. Dotknij, żeby otworzyć ten miesiąc.`}
                  />
                ))}
              </Sekcja>
            ) : null}
          </>
        ) : (
          <>
            {/* Nazwa w karcie, nie nad nią: nagłówek sekcji na gradiencie traci kontrast. */}
            <Sekcja swobodna>
              <Tekst styl="headline" style={styles.biuro}>
                {widok.biuro}
              </Tekst>
              <Tekst styl="body">{widok.rodzaj === 'czeka' ? `${widok.zdanie}.` : widok.zdanie}</Tekst>
              {widok.rodzaj === 'czeka' && widok.dopisek ? (
                <Tekst styl="footnote" kolor="etykietaDrugorzedna" style={styles.dopisek}>
                  {widok.dopisek}
                </Tekst>
              ) : null}
            </Sekcja>
            {widok.rodzaj === 'czeka' ? (
              <Sekcja naglowek="Podatki">
                {widok.podatki.map((p) => (
                  <WierszPodatku key={p.rodzaj} podatek={p} />
                ))}
              </Sekcja>
            ) : null}
          </>
        )}
        {widok.blad ? <Nota>{`Nie udało się odświeżyć: ${widok.blad}`}</Nota> : null}
        <RejestryFirmyZBiurem modul={modul.wlaczony} miesiac={otwarty} vat={wejscieVat(widok, modul.wlaczony)} />
      </EkranListy>
    </>
  );
}

function BladKwot({ zdanie, odswiez }: { zdanie: string; odswiez: () => Promise<void> }) {
  return <StanPusty ikona="error-warning-line" tytul="Nie udało się wczytać kwot" opis={zdanie} akcja={{ tytul: 'Spróbuj ponownie', onPress: () => void odswiez() }} />;
}

function Nota({ children, blad }: { children: string; blad?: boolean }) {
  return (
    <Tekst styl="footnote" kolor={blad ? 'blad' : 'etykietaDrugorzedna'} style={styles.nota}>
      {children}
    </Tekst>
  );
}

function WierszSkladki({ skladka: s, miesiac }: { skladka: Skladka; miesiac: string }) {
  const router = useRouter();
  const zaplacone = podpisZaplaty(s);
  return (
    <Wiersz
      tytul={s.nazwa}
      podtytul={s.opis}
      wartosc={kwota(s.kwotaGr)}
      wartoscPodpis={zaplacone}
      wartoscPodpisKolor="sukces"
      strzalka
      onPress={() => router.push({ pathname: '/ksiegowosc/przelew', params: { id: s.rodzaj, miesiac } })}
      etykietaDostepnosci={`${s.nazwa}, ${kwota(s.kwotaGr)}, ${zaplacone ?? s.opis}. Dotknij, żeby zobaczyć dane przelewu.`}
    />
  );
}

function WierszPodatku({ podatek }: { podatek: PodatekPoliczyBiuro }) {
  return <Wiersz tytul={podatek.nazwa} wartosc="policzy biuro" />;
}

/** Zmieniona kwota: poprzednia obok nowej, bez policzonej różnicy. */
function ZmianaKwoty({ zmiana }: { zmiana: NonNullable<Skladka['zmiana']> }) {
  return (
    <View style={styles.zmiana} accessible>
      <Tekst styl="footnote" waga="medium" cyfry>
        {zmiana.poprzednia}
      </Tekst>
      <Tekst styl="footnote" kolor="etykietaDrugorzedna">
        {zmiana.zdanie}
      </Tekst>
    </View>
  );
}

/** „Nadchodzące” na Pulpicie: te same kwoty co w „Ten miesiąc” (`nadchodzaceBiura`). */
export function NadchodzaceOdBiura({ widok, odswiez, firma }: { widok: WidokBiura; odswiez: () => Promise<void>; firma: string | undefined }) {
  const router = useRouter();
  const { dzis } = useStanFaktur();
  // Zakładka jest już otwarta, może na innym miesiącu: `miesiacPoLinku` ustawia go przy każdym dotknięciu.
  const otworz = (miesiac?: string) => router.push({ pathname: '/ksiegowosc', params: { ...(miesiac && { miesiac }), firma, klik: numerDotkniecia() } });
  if (widok.rodzaj === 'ladowanie') return null;
  if (widok.rodzaj === 'blad') {
    // Bez tego wiersza brak sekcji znaczyłby „nic do zapłaty”.
    return (
      <Sekcja naglowek="Nadchodzące">
        <Wiersz tytul="Nie udało się wczytać terminów" podtytul={widok.zdanie} ikona="error-warning-line" ikonaKolor="ostrzezenie" />
        <Wiersz tytul="Spróbuj ponownie" akcja onPress={() => void odswiez()} />
      </Sekcja>
    );
  }
  const n = nadchodzaceBiura(widok);
  const nieOdswiezono = widok.blad ? `Nie udało się odświeżyć: ${widok.blad}` : '';
  if (n.rodzaj === 'terminy') {
    return (
      <Sekcja naglowek="Nadchodzące" naglowekAkcja={{ tytul: 'Ten miesiąc', onPress: () => otworz() }} stopka={[n.zdanie, nieOdswiezono].filter(Boolean).join(' ') || undefined} bezKarty>
        <KartyTerminow
          dzis={dzis}
          terminy={n.terminy.map((t) => ({ termin: t.termin, pozycje: t.pozycje.map((p) => ({ klucz: p.rodzaj, nazwa: p.nazwa, kwotaGr: p.kwotaGr })) }))}
          onPress={(klucz) => otworz(n.terminy.flatMap((t) => t.pozycje).find((p) => p.rodzaj === klucz)?.miesiac)}
        />
      </Sekcja>
    );
  }
  return (
    <Sekcja naglowek="Nadchodzące" stopka={nieOdswiezono || undefined}>
      <Wiersz tytul={n.tytul} podtytul={n.opis} strzalka onPress={() => otworz()} />
    </Sekcja>
  );
}

/**
 * Wejścia bez kwot podatku. Ekran VAT pokazuje kwotę do wpłaty z pominięciem biura, więc ma go tylko firma bez biura.
 * Przy wyłączonym module (pierwsi klienci biur) ewidencja i ustawienia podatkowe odmawiają, więc ich tu nie ma.
 */
function RejestryFirmyZBiurem({ modul, miesiac, vat }: { modul: boolean; miesiac: string | undefined; vat: boolean }) {
  const router = useRouter();
  const params = miesiac ? { miesiac } : {};
  return (
    <Sekcja naglowek="Rejestry i pliki" stopka={modul ? 'Wpisy ręczne, spis z natury i ustawienia podatkowe prowadzisz na faktway.pl.' : undefined}>
      {vat ? (
        <Wiersz tytul="VAT i JPK_V7M" podtytul="Deklaracja, termin, przelew i plik" strzalka onPress={() => router.push({ pathname: '/ksiegowosc/vat', params })} />
      ) : null}
      {modul ? <Wiersz tytul="Ewidencja i księga" podtytul="Wpisy, sumy i plik JPK" strzalka onPress={() => router.push({ pathname: '/ksiegowosc/ewidencja', params })} /> : null}
      <Wiersz tytul="KPiR raportu" podtytul="Wynik, koszty według kolumn i księga" strzalka onPress={() => router.push({ pathname: '/ksiegowosc/kpir', params })} />
      <Wiersz tytul="Eksport" podtytul="Pliki dla księgowej i programów" strzalka onPress={() => router.push('/ksiegowosc/eksport')} />
      {modul ? <Wiersz tytul="Ustawienia podatkowe" strzalka onPress={() => otworzStrone('/reports/ustawienia-podatkowe')} /> : null}
    </Sekcja>
  );
}

/**
 * „Dane do przelewu” jednej składki: kwota, termin i rachunek z tej samej odpowiedzi co lista.
 * Zapis ustawia stan, więc ponowiony po zerwanym połączeniu nic nie psuje, a data zostaje pierwsza.
 */
export function ArkuszKwotyBiura({ konto, widok, rodzaj, odswiez }: { konto: KontoFirmy; widok: WidokBiura; rodzaj: string | undefined; odswiez: () => Promise<void> }) {
  const router = useRouter();
  const { dzis } = useStanFaktur();
  const [trwa, setTrwa] = useState(false);
  const [blad, setBlad] = useState<string>();
  const wToku = useRef(false);
  const otwarty = useRef(true);
  // Kwota, o której serwer powiedział, że jest inna; nowa wersja ma inne id, więc późniejszy błąd sieci jej nie zasłoni.
  const [nieaktualna, setNieaktualna] = useState<string>();
  // Arkusz z linku przy zimnym starcie otwiera się, zanim wiadomo, jaka to firma: zapamiętuje pierwszą znaną.
  const [firmaEkranu, setFirmaEkranu] = useState(konto.firma?.id ?? null);
  if (firmaEkranu === null && konto.firma) setFirmaEkranu(konto.firma.id);
  useEffect(() => {
    otwarty.current = true;
    return () => {
      otwarty.current = false;
    };
  }, []);

  const s = skladkaZWidoku(widok, rodzaj);
  if (widok.rodzaj !== 'kwoty' || !s) {
    return (
      <EkranListy>
        {widok.rodzaj === 'ladowanie' ? (
          <SzkieletListy wiersze={3} etykieta="Wczytujemy dane przelewu" />
        ) : widok.rodzaj === 'blad' ? (
          <BladKwot zdanie={widok.zdanie} odswiez={odswiez} />
        ) : (
          <StanPusty ikona="file-unknow-line" tytul="Nie ma takiej płatności" opis={blad ?? (widok.rodzaj === 'kwoty' ? 'Wróć do „Ten miesiąc” i wybierz płatność z listy.' : widok.zdanie)} />
        )}
      </EkranListy>
    );
  }

  // Serwer powiedział, że te kwoty są inne, a nowych nie ma: starej nie wolno zapłacić ani udostępnić.
  if (nieaktualna === s.id && widok.blad) {
    return (
      <EkranListy>
        <BladKwot zdanie={widok.blad} odswiez={odswiez} />
      </EkranListy>
    );
  }

  const zaplacone = s.zaplacono !== null;
  // Klient już coś za tę kwotę zapłacił, więc zamiast terminu stoi to samo zdanie co nad sumą.
  const zmieniona = !zaplacone && s.zmiana?.poZaplacie === true && s.kwotaGr > 0;
  const przycisk = przyciskZaplaty(widok, s);

  const zapisz = async () => {
    if (wToku.current) return;
    wToku.current = true;
    setTrwa(true);
    setBlad(undefined);
    try {
      const w = await konto.zapytaj<ZaplataKwotyBiuraOdpowiedz>(`biuro/kwoty/${s.id}/zaplata`, { metoda: 'POST', cialo: { zaplacone: !zaplacone }, firmaEkranu });
      const magazyn = konto.konto && firmaEkranu ? { konto: konto.konto.konto.id, firma: firmaEkranu } : null;
      void Haptics.notificationAsync(w.ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning);
      if (w.ok) {
        if (magazyn) zapiszZaplateKwoty(magazyn.konto, magazyn.firma, widok.miesiac, s.id, !zaplacone);
        // Arkusz zamknięty gestem w trakcie zapisu nie może cofnąć ekranu pod nim.
        if (!zaplacone && otwarty.current) router.back();
        return;
      }
      const odmowa = poOdmowieZaplaty(w.blad);
      if (odmowa.odNowa) {
        setNieaktualna(s.id);
        if (magazyn) oznaczKwotyNieaktualne(magazyn.konto, magazyn.firma);
        await odswiez();
      }
      setBlad(odmowa.zdanie);
    } finally {
      wToku.current = false;
      setTrwa(false);
    }
  };

  return (
    <EkranListy>
      <NaglowekKwoty
        podpis={`${s.nazwa}, ${nazwaMiesiaca(widok.miesiac)}`}
        podpisWyrozniony
        wartosc={kwota(s.kwotaGr)}
        status={s.zaplacono ? `Zapłacone ${dataPelna(s.zaplacono)}` : zmieniona ? widok.status : s.poTerminie || s.kwotaGr === 0 ? s.opis : `${s.opis}, ${kiedyTermin(dzis, s.termin)}`}
        statusKolor={zaplacone ? 'sukces' : zmieniona || s.poTerminie ? 'ostrzezenie' : 'etykietaDrugorzedna'}
      />
      <Sekcja naglowek="Dane do przelewu" stopka="Przytrzymaj tekst, żeby go zaznaczyć i skopiować.">
        <Wiersz tytul="Kwota" wartosc={kwota(s.kwotaGr)} wartoscKolor="etykieta" zaznaczalna />
        {s.zmiana ? <ZmianaKwoty zmiana={s.zmiana} /> : null}
        <Wiersz tytul="Termin" wartosc={dataPelna(s.termin)} />
        <Wiersz tytul="Rachunek i opis" podtytul={s.przelew} zaznaczalna />
      </Sekcja>
      {blad ? <Nota blad>{blad}</Nota> : null}
      {widok.blad ? <Nota>{`Nie udało się odświeżyć: ${widok.blad}`}</Nota> : null}
      {widok.bezPrzycisku ? <Nota>{widok.bezPrzycisku}</Nota> : null}
      <View style={styles.akcje}>
        <PrzyciskGlowny
          tytul="Udostępnij dane przelewu"
          ikona="share-forward-line"
          wariant="drugorzedny"
          onPress={() => void Share.share({ message: wiadomoscPrzelewu(s) })}
        />
        {przycisk ? (
          <PrzyciskGlowny
            tytul={przycisk === 'cofnij' ? 'Cofnij zapłatę' : 'Oznacz jako zapłacone'}
            ikona={zaplacone ? 'arrow-go-back-line' : 'check-line'}
            wariant={zaplacone ? 'drugorzedny' : 'glowny'}
            trwa={trwa}
            onPress={() => void zapisz()}
          />
        ) : null}
      </View>
    </EkranListy>
  );
}

const styles = StyleSheet.create({
  nota: { marginHorizontal: MARGINES, marginTop: ODSTEP.s },
  biuro: { marginBottom: ODSTEP.xxs },
  znak: { paddingHorizontal: MARGINES, paddingTop: ODSTEP.s },
  dopisek: { marginTop: ODSTEP.xs },
  zmiana: { paddingHorizontal: MARGINES, paddingBottom: ODSTEP.s, gap: ODSTEP.linia },
  akcje: { marginHorizontal: MARGINES, marginTop: ODSTEP.l, gap: ODSTEP.s },
});
