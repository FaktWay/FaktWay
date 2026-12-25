/**
 * Logo i nazwa biura, które prowadzi firmę (Z-047): na pasku Pulpitu, nad pytaniami i pod kwotami.
 * Logo leży na białej tabliczce w obu motywach, jak na papierze: biura mają je zwykle ciemne, z
 * przezroczystym tłem, i na niebieskim gradiencie albo ciemnej karcie by zniknęło. Białe logo z
 * przezroczystym tłem dostaje ciemną; które to, mówi serwer.
 */
import { Image } from 'expo-image';
import { StyleSheet, useWindowDimensions, View } from 'react-native';

import { Tekst } from '@/komponenty/tekst';
import { odrzucLogo, rozmiarLogo, zapiszWymiary, type Znak } from '@/lib/znak-biura';
import { useKolory } from '@/wyglad/kolory';
import { ODSTEP, SKALA_PIONOWA } from '@/wyglad/odstepy';

/** `naGradiencie`: pasek Pulpitu, nazwa w jednej linii; gdzie indziej długa nazwa się zawija. */
export function ZnakBiura({ znak, naGradiencie }: { znak: Znak | null; naGradiencie?: boolean }) {
  const { fontScale } = useWindowDimensions();
  if (!znak) return null;
  // Przy dużym tekście logo stoi nad nazwą, jak wartość pod tytułem w wierszu listy.
  const pionowo = !naGradiencie && fontScale >= SKALA_PIONOWA;
  return (
    <View style={pionowo ? styles.pionowo : styles.znak} accessible accessibilityLabel={`Twoje biuro: ${znak.nazwa}`}>
      {znak.logo ? <Logo key={znak.logo.klucz} logo={znak.logo} /> : null}
      {naGradiencie ? (
        // Pasek ma stałą wysokość, jak inicjały obok: pełną nazwę mają czytnik ekranu i Więcej.
        <Tekst styl="subheadline" waga="medium" kolor="naGradiencie" numberOfLines={1} maxFontSizeMultiplier={1.3} style={styles.nazwa}>
          {znak.nazwa}
        </Tekst>
      ) : (
        <Tekst styl="subheadline" waga="medium" style={styles.nazwa}>
          {znak.nazwa}
        </Tekst>
      )}
    </View>
  );
}

const MIEJSCE = { szer: 64, wys: 24 };

/** Dopóki telefon nie zna wymiarów, obrazek jest niewidoczny i nie zajmuje miejsca. */
function Logo({ logo }: { logo: NonNullable<Znak['logo']> }) {
  const kolory = useKolory();
  const r = logo.wymiary ? rozmiarLogo(logo.wymiary, MIEJSCE) : null;
  return (
    <View style={r ? [styles.tabliczka, { backgroundColor: logo.ciemneTlo ? kolory.tabliczkaLogoCiemna : kolory.tabliczkaLogo }] : styles.pomiar}>
      <Image
        source={{ uri: logo.adres }}
        cachePolicy="memory"
        contentFit="contain"
        allowDownscaling={r !== null}
        style={r ? { width: r.szer, height: r.wys } : { width: MIEJSCE.szer, height: MIEJSCE.wys }}
        onLoad={(e) => zapiszWymiary(logo.klucz, { szer: e.source.width, wys: e.source.height })}
        onError={() => odrzucLogo(logo.klucz)}
        accessibilityIgnoresInvertColors
      />
    </View>
  );
}

const styles = StyleSheet.create({
  znak: { flexDirection: 'row', alignItems: 'center', gap: ODSTEP.xs, flexShrink: 1 },
  pionowo: { alignItems: 'flex-start', gap: ODSTEP.xs },
  nazwa: { flexShrink: 1 },
  tabliczka: { padding: ODSTEP.xxs, borderRadius: ODSTEP.xs },
  pomiar: { position: 'absolute', opacity: 0 },
});
