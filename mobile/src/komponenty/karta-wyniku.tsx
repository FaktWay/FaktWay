/**
 * Karta wyniku miesiąca na Pulpicie, jak w Copilocie (plan aplikacji, D14;
 * makieta z 12.11.2026): wyśrodkowana duża kwota z groszami w indeksie,
 * wykres narastająco od początku miesiąca z przerywaną linią średniego
 * miesiąca i plakietką różnicy przy końcu linii, a pod spodem rząd trzech
 * liczb. Zastępuje kafle, żeby zadania były widać bez przewijania.
 *
 * Od Z-045 rysuje też prawdziwe konto: bez średniej nie ma linii, plakietki
 * ani legendy, bez punktów nie ma wykresu, a przy stracie oś obejmuje kwoty
 * ujemne (linia zera), zamiast kłaść linię na zerze.
 */
import { useState } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import Svg, { Circle, Defs, LinearGradient, Line, Path, Stop } from 'react-native-svg';

import { Karta } from '@/komponenty/karta';
import { KwotaZGroszami } from '@/komponenty/naglowek';
import { RzadLiczb, type Liczba } from '@/komponenty/rzad-liczb';
import { Tekst } from '@/komponenty/tekst';
import { Znacznik } from '@/komponenty/znacznik';
import { kwota } from '@/lib/format';
import { useKolory } from '@/wyglad/kolory';
import { MARGINES, ODSTEP, SKALA_PIONOWA } from '@/wyglad/odstepy';

const WYSOKOSC = 88;
const MARGINES_WYKRESU = 6;

type Props = {
  podpis: string;
  /** Wynik od początku miesiąca w groszach. */
  wynik: number;
  /** Zdanie pod kwotą, np. „średnio 16 650,00 zł miesięcznie”. */
  opis?: string;
  /** Wynik narastająco na koniec kolejnych dni miesiąca (od 1. do dziś), w groszach; `null`: bez wykresu. */
  narastajaco: number[] | null;
  dniWMiesiacu: number;
  /** Średni wynik całego miesiąca w groszach: przerywana linia od zera do końca miesiąca; `null`: bez porównania. */
  sredniMiesiac: number | null;
  /** Podpisy osi: pierwszy i ostatni dzień miesiąca. */
  od: string;
  do: string;
  liczby: Liczba[];
  /** Zdania pod liczbami, np. „Koszty z KSeF są pełne od 1 grudnia 2026.”. */
  uwagi?: string[];
};

export function KartaWyniku({ podpis, wynik, opis, narastajaco, dniWMiesiacu, sredniMiesiac, od, do: doDnia, liczby, uwagi = [] }: Props) {
  const kolory = useKolory();
  const { fontScale } = useWindowDimensions();
  // Przy dużym tekście z ustawień plakietka nie mieści się obok końca linii (wychodziła poza kartę),
  // więc stoi pod wykresem, a legenda osi pod datami (obchód U36).
  const duzyTekst = fontScale >= SKALA_PIONOWA;
  const [szerokosc, setSzerokosc] = useState(0);
  const dzis = narastajaco?.length ?? 0;
  // Porównanie ze średnią jest na wykresie: bez punktów albo bez średniej go nie ma.
  const roznica = sredniMiesiac === null || narastajaco === null ? null : wynik - Math.round((sredniMiesiac * dzis) / dniWMiesiacu);
  const plakietka = roznica === null ? null : `${roznica >= 0 ? '+' : '−'}${kwota(Math.abs(roznica))} wobec średniej`;
  const tonPlakietki = roznica !== null && roznica < 0 ? 'blad' : 'sukces';

  const punkty = [0, ...(narastajaco ?? [])];
  const maks = Math.max(sredniMiesiac ?? 0, ...punkty, 1) * 1.08;
  const min = Math.min(sredniMiesiac ?? 0, ...punkty) * 1.08;
  const x = (dzien: number) => MARGINES_WYKRESU + (dzien / dniWMiesiacu) * (szerokosc - 2 * MARGINES_WYKRESU);
  const y = (v: number) => WYSOKOSC - MARGINES_WYKRESU - ((v - min) / (maks - min)) * (WYSOKOSC - 2 * MARGINES_WYKRESU);
  const linia = punkty.map((v, d) => `${d === 0 ? 'M' : 'L'}${x(d).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  // Pole pod linią sięga dołu wykresu, a przy kwotach ujemnych linii zera.
  const podstawa = min < 0 ? y(0) : WYSOKOSC;
  const pole = `${linia} L${x(dzis).toFixed(1)} ${podstawa.toFixed(1)} L${x(0).toFixed(1)} ${podstawa.toFixed(1)} Z`;
  const koniecX = x(dzis);
  const koniecY = y(punkty[dzis] ?? 0);
  // Plakietka obok końca linii; za połową szerokości stoi po jego lewej stronie.
  const plakietkaPoLewej = koniecX > szerokosc * 0.55;

  return (
    <Karta style={styles.karta}>
      <View style={styles.tresc}>
        <View style={styles.naglowek} accessible accessibilityLabel={[`${podpis}: ${kwota(wynik)}`, opis, plakietka].filter(Boolean).map((z) => `${z}.`).join(' ')}>
          <Tekst styl="subheadline" kolor="etykietaDrugorzedna">
            {podpis}
          </Tekst>
          <KwotaZGroszami wartosc={kwota(wynik)} styl="largeTitle" />
          {opis ? (
            <Tekst styl="subheadline" kolor="etykietaDrugorzedna" style={styles.srodek}>
              {opis}
            </Tekst>
          ) : null}
        </View>

        {narastajaco === null ? null : (
          <>
            <View style={styles.wykres} onLayout={(e) => setSzerokosc(e.nativeEvent.layout.width)} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              {szerokosc > 0 ? (
                <>
                  <Svg width={szerokosc} height={WYSOKOSC}>
                    <Defs>
                      <LinearGradient id="pole-wyniku" x1="0" y1="0" x2="0" y2="1">
                        <Stop offset={0} stopColor={kolory.akcent} stopOpacity={0.22} />
                        <Stop offset={1} stopColor={kolory.akcent} stopOpacity={0} />
                      </LinearGradient>
                    </Defs>
                    {min < 0 ? <Line x1={x(0)} y1={y(0)} x2={x(dniWMiesiacu)} y2={y(0)} stroke={kolory.separator} strokeWidth={1} /> : null}
                    {sredniMiesiac === null ? null : (
                      <Line x1={x(0)} y1={y(0)} x2={x(dniWMiesiacu)} y2={y(sredniMiesiac)} stroke={kolory.etykietaTrzeciorzedna} strokeWidth={1.5} strokeDasharray="3 5" />
                    )}
                    <Path d={pole} fill="url(#pole-wyniku)" />
                    <Path d={linia} stroke={kolory.akcent} strokeWidth={3} fill="none" strokeLinejoin="round" strokeLinecap="round" />
                    <Circle cx={koniecX} cy={koniecY} r={5.5} fill={kolory.tloKomorki} stroke={kolory.akcent} strokeWidth={3} />
                  </Svg>
                  {duzyTekst || plakietka === null ? null : (
                    <View
                      style={[
                        styles.plakietka,
                        { top: Math.max(0, koniecY - 12) },
                        plakietkaPoLewej ? { right: szerokosc - koniecX + ODSTEP.s } : { left: koniecX + ODSTEP.s },
                      ]}>
                      <Znacznik ton={tonPlakietki}>{plakietka}</Znacznik>
                    </View>
                  )}
                </>
              ) : null}
            </View>
            {duzyTekst && plakietka !== null ? (
              // Plakietka jest już w etykiecie nagłówka: czytnik ekranu nie czyta jej drugi raz.
              <View style={styles.plakietkaPod} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <View style={styles.plakietkaPodOpakowanie}>
                  <Znacznik ton={tonPlakietki}>{plakietka}</Znacznik>
                </View>
              </View>
            ) : null}
            <View style={styles.os}>
              <Tekst styl="caption2" kolor="etykietaDrugorzedna">
                {od}
              </Tekst>
              {duzyTekst || plakietka === null ? null : (
                <Tekst styl="caption2" kolor="etykietaDrugorzedna" style={styles.legenda} numberOfLines={1}>
                  przerywana: średni miesiąc
                </Tekst>
              )}
              <Tekst styl="caption2" kolor="etykietaDrugorzedna">
                {doDnia}
              </Tekst>
            </View>
            {duzyTekst && plakietka !== null ? (
              <Tekst styl="caption2" kolor="etykietaDrugorzedna" style={styles.legenda}>
                przerywana: średni miesiąc
              </Tekst>
            ) : null}
          </>
        )}

        <View style={[styles.separator, { backgroundColor: kolory.separator }]} />
        <RzadLiczb liczby={liczby} />
        {uwagi.map((u) => (
          <Tekst key={u} styl="footnote" kolor="etykietaDrugorzedna" style={styles.uwaga}>
            {u}
          </Tekst>
        ))}
      </View>
    </Karta>
  );
}

const styles = StyleSheet.create({
  karta: { marginTop: ODSTEP.s },
  tresc: { padding: MARGINES, gap: ODSTEP.xs },
  naglowek: { alignItems: 'center', gap: ODSTEP.linia },
  srodek: { textAlign: 'center' },
  wykres: { height: WYSOKOSC, marginTop: ODSTEP.xs },
  plakietka: { position: 'absolute' },
  // Duży tekst: plakietka pod wykresem, wyśrodkowana, zawija się w obrębie karty.
  plakietkaPod: { flexDirection: 'row', justifyContent: 'center' },
  plakietkaPodOpakowanie: { flexShrink: 1 },
  os: { flexDirection: 'row', justifyContent: 'space-between', gap: ODSTEP.xs },
  legenda: { flexShrink: 1, textAlign: 'center' },
  uwaga: { marginTop: ODSTEP.xxs },
  separator: { height: StyleSheet.hairlineWidth, marginVertical: ODSTEP.xs },
});
