/**
 * „Nadchodzące” na Pulpicie: płatności (ZUS, PIT, VAT) pogrupowane po
 * terminie, w rzędzie przewijanym w bok (plan aplikacji, D14). Te same karty
 * rysują dane przykładowe i prawdziwe konto (Z-045).
 */
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';

import { useStylKarty } from '@/komponenty/karta';
import { Tekst } from '@/komponenty/tekst';
import { dataKrotka, kwota } from '@/lib/format';
import { kiedyTermin } from '@/lib/status-faktury';
import { CEL_DOTYKU, MARGINES, ODSTEP, SKALA_PIONOWA } from '@/wyglad/odstepy';

type Props = {
  dzis: string;
  terminy: { termin: string; pozycje: { klucz: string; nazwa: string; kwotaGr: number }[] }[];
  /** Dostaje `klucz` dotkniętej pozycji. */
  onPress: (klucz: string) => void;
};

export function KartyTerminow({ dzis, terminy, onPress }: Props) {
  const stylKarty = useStylKarty();
  // Przy dużym tekście kwota obok nazwy wychodziła poza ekran, więc stoi pod nią.
  const { fontScale, width } = useWindowDimensions();
  const pionowo = fontScale >= SKALA_PIONOWA;
  // Długa nazwa („Składki za październik 2026, kwota zmieniona”) zawija się, zamiast wypychać kwotę poza ekran (Z-139).
  const najszersza = { maxWidth: width - 2 * MARGINES };
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.terminy}>
      {terminy.map(({ termin, pozycje }) => (
        // Sam termin nie wystarcza: wcześniejszy miesiąc (Z-139) może mieć taki sam.
        <View key={`${termin}-${pozycje[0]?.klucz}`} style={styles.grupa}>
          <Tekst styl="footnote" kolor="etykietaDrugorzedna" style={[styles.kiedy, najszersza]}>
            {`${dataKrotka(termin)}, ${kiedyTermin(dzis, termin)}`}
          </Tekst>
          <View style={styles.platnosci}>
            {pozycje.map((p) => (
              <Pressable
                key={p.klucz}
                onPress={() => onPress(p.klucz)}
                accessibilityRole="button"
                accessibilityLabel={`${p.nazwa}, ${kwota(p.kwotaGr)}, termin ${dataKrotka(termin)}`}
                style={[styles.platnosc, pionowo ? styles.platnoscPionowa : null, najszersza, stylKarty]}>
                <Tekst styl="callout" style={styles.nazwa}>{p.nazwa}</Tekst>
                <Tekst styl="callout" waga="semibold" cyfry>
                  {kwota(p.kwotaGr)}
                </Tekst>
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  terminy: { paddingHorizontal: MARGINES, gap: ODSTEP.s, paddingBottom: ODSTEP.xs },
  grupa: { gap: ODSTEP.xs },
  kiedy: { paddingLeft: ODSTEP.xxs },
  platnosci: { flexDirection: 'row', gap: ODSTEP.s },
  platnosc: { minHeight: CEL_DOTYKU + ODSTEP.xxs, paddingHorizontal: ODSTEP.m - 2, paddingVertical: ODSTEP.xs, flexDirection: 'row', alignItems: 'center', gap: ODSTEP.s },
  nazwa: { flexShrink: 1 },
  platnoscPionowa: { flexDirection: 'column', alignItems: 'flex-start', gap: ODSTEP.linia, paddingVertical: ODSTEP.s },
});
