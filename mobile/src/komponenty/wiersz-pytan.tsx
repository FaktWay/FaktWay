import { useRouter } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { Wiersz } from '@/komponenty/lista';
import { wierszPytan } from '@/lib/pytania';
import type { Pytania } from '@/stan/pytania';
import { useKolory } from '@/wyglad/kolory';

/** „2 pytania od biura” na początku „Do przejrzenia” (Z-030); bez pytań nie rysuje nic. */
export function WierszPytan({ pytania, bezSieci }: { pytania: Pytania; bezSieci?: boolean }) {
  const router = useRouter();
  const kolory = useKolory();
  const w = wierszPytan(pytania, bezSieci);
  if (!w) return null;
  if (w.rodzaj === 'blad') {
    return (
      <Wiersz
        tytul="Nie sprawdziliśmy pytań od biura"
        podtytul={`${w.zdanie} Dotknij, żeby sprawdzić ponownie.`}
        ikona="error-warning-line"
        ikonaKolor="ostrzezenie"
        onPress={() => void pytania.odswiez()}
      />
    );
  }
  const podtytul = pytania.dane?.mozeOdpowiadac ? 'Dotknij, żeby odpowiedzieć.' : 'Odpowiada właściciel albo administrator.';
  return (
    <Wiersz
      tytul={w.tytul}
      podtytul={podtytul}
      prawaStrona={<View style={[styles.kropka, { backgroundColor: kolory.akcent }]} />}
      onPress={() => router.push('/pytania')}
      etykietaDostepnosci={`${w.tytul}. ${podtytul}`}
    />
  );
}

const styles = StyleSheet.create({
  kropka: { width: 8, height: 8, borderRadius: 4 },
});
