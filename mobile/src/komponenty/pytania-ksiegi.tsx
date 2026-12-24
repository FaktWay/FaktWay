import { useState } from 'react';
import { StyleSheet } from 'react-native';

import { PoleDaty, PoleTekstowe, PoleWyboru } from '@/komponenty/formularz';
import { Sekcja, Wiersz } from '@/komponenty/lista';
import { Tekst } from '@/komponenty/tekst';
import { useZapis, type ZapisWspolny } from '@/komponenty/zapisy-ksiegi';
import type { PolePytaniaTelefonu, PytanieTelefonu } from '@/lib/api/kontrakt-ksiegi';
import { gotowaOdpowiedz, polaWidoczne, wartosciStartowe, zadanieOdpowiedzi } from '@/lib/pytania-ksiegi';
import { MARGINES, ODSTEP } from '@/wyglad/odstepy';

type Props = ZapisWspolny & {
  /** Brak pola: serwer sprzed Z-074. */
  pytania: PytanieTelefonu[] | undefined;
  miesiac: string;
};

/**
 * Pytania programu pod brakami księgi i VAT (Z-074). Treść, pola i dozwolone odpowiedzi przysyła
 * serwer, a zapisuje je `POST /ksiegowosc/odpowiedzi`; po zapisie ekran wczytuje kwoty od nowa.
 * Pytanie z odpowiedzią zostaje na liście, żeby dało się ją zmienić. Odpowiada właściciel albo
 * administrator, pozostali widzą pytanie do odczytu.
 */
export function PytaniaKsiegi({ pytania, miesiac, ...zapis }: Props) {
  return (pytania ?? []).map((p) => (
    // Klucz z odpowiedzią: po zapisie i po zmianie miesiąca pola zaczynają od stanu z serwera.
    <Pytanie key={`${miesiac}:${p.dotyczy}:${p.dotyczyId}:${JSON.stringify(p.odpowiedz)}`} p={p} miesiac={miesiac} {...zapis} />
  ));
}

function Pytanie({ p, miesiac, ...wspolne }: ZapisWspolny & { p: PytanieTelefonu; miesiac: string }) {
  const zapis = useZapis(wspolne);
  const [w, setW] = useState(() => wartosciStartowe(p, miesiac));
  const [otwarte, setOtwarte] = useState(p.odpowiedz === null);
  const rola = wspolne.konto.firma?.rola;
  const mozeOdpowiadac = rola === 'owner' || rola === 'admin';
  const zmien = (klucz: string) => (v: string) => setW((s) => ({ ...s, [klucz]: v }));
  const wyslij = () => void zapis.zapisz('ksiegowosc/odpowiedzi', zadanieOdpowiedzi(p, miesiac, w), () => setOtwarte(false), true);
  const pola = mozeOdpowiadac && otwarte ? polaWidoczne(p, w) : [];

  return (
    <Sekcja naglowek={p.tytul} opis={p.tresc} stopka={mozeOdpowiadac ? undefined : 'Odpowiada właściciel albo administrator firmy.'}>
      {p.odpowiedzTekst ? (
        <Wiersz tytul={p.odpowiedzTekst} podtytul="Zapisana odpowiedź" />
      ) : mozeOdpowiadac ? null : (
        <Wiersz tytul="Pytanie czeka na odpowiedź" />
      )}
      {pola.flatMap((pole) => polePytania(pole, w, zmien, zapis.bledy))}
      {zapis.blad ? (
        <Tekst styl="footnote" kolor="blad" style={styles.nota}>
          {zapis.blad}
        </Tekst>
      ) : null}
      {!mozeOdpowiadac ? null : otwarte ? (
        <Wiersz tytul={zapis.trwa ? 'Zapisujemy' : 'Zapisz odpowiedź'} ikona="checkbox-circle-fill" akcja onPress={zapis.trwa || !gotowaOdpowiedz(p, w) ? undefined : wyslij} />
      ) : (
        <Wiersz tytul="Zmień odpowiedź" ikona="edit-circle-line" akcja onPress={() => setOtwarte(true)} />
      )}
    </Sekcja>
  );
}

/** Pole pytania po rodzaju z kontraktu. Rodzaju, którego ta wersja nie zna, nie pokazuje: odpowiedź odrzuci wtedy serwer. */
function polePytania(pole: PolePytaniaTelefonu, w: Record<string, string>, zmien: (klucz: string) => (v: string) => void, bledy: Record<string, string>) {
  const wartosc = w[pole.klucz] ?? '';
  const blad = (klucz: string) =>
    bledy[klucz] ? (
      <Tekst key={`${klucz}-blad`} styl="footnote" kolor="blad" style={styles.nota}>
        {bledy[klucz]}
      </Tekst>
    ) : null;
  switch (pole.rodzaj) {
    case 'wybor':
      return [
        <PoleWyboru key={pole.klucz} etykieta={pole.etykieta} wartosc={wartosc} opcje={pole.opcje.map((o) => ({ wartosc: o.wartosc, etykieta: o.nazwa }))} onZmiana={zmien(pole.klucz)} />,
        blad(pole.klucz),
      ];
    case 'dzien':
      return [<PoleDaty key={pole.klucz} etykieta={pole.etykieta} wartosc={wartosc} onZmiana={zmien(pole.klucz)} />, blad(pole.klucz)];
    case 'okres':
      return [
        <PoleDaty key={pole.klucz} etykieta={`${pole.etykieta}: pierwszy dzień`} wartosc={wartosc} onZmiana={zmien(pole.klucz)} />,
        blad(pole.klucz),
        <PoleDaty key={pole.kluczDo} etykieta={`${pole.etykieta}: ostatni dzień`} wartosc={w[pole.kluczDo] ?? ''} onZmiana={zmien(pole.kluczDo)} />,
        blad(pole.kluczDo),
      ];
    case 'kwota':
      return [<PoleTekstowe key={pole.klucz} etykieta={pole.etykieta} wartosc={wartosc} onZmiana={zmien(pole.klucz)} podpowiedz="zł" klawiatura="decimal-pad" blad={bledy[pole.klucz]} />];
    case 'tekst':
      return [<PoleTekstowe key={pole.klucz} etykieta={pole.etykieta} wartosc={wartosc} onZmiana={(t) => zmien(pole.klucz)(t.slice(0, pole.maks))} blad={bledy[pole.klucz]} />];
    default:
      return [];
  }
}

const styles = StyleSheet.create({
  nota: { marginHorizontal: MARGINES, marginTop: ODSTEP.s },
});
