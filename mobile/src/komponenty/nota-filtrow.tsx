/**
 * „Filtry, 2 włączone” nad listą na iPhonie z systemem starszym niż iOS 26,
 * który nie rysuje znacznika przy ikonie filtra (`znacznikWPasku`). Na nowszym
 * iPhonie i na Androidzie liczba stoi przy ikonie i tu nie ma nic.
 */
import { Platform, StyleSheet } from 'react-native';

import { Tekst } from '@/komponenty/tekst';
import { znacznikWPasku, type FiltryListy } from '@/lib/filtry';
import { MARGINES, ODSTEP } from '@/wyglad/odstepy';

export function NotaFiltrow({ filtry }: { filtry: FiltryListy }) {
  if (filtry.ile === 0 || znacznikWPasku(Platform.OS, Platform.Version)) return null;
  return (
    <Tekst styl="footnote" kolor="etykietaDrugorzedna" style={styles.nota}>
      {filtry.napis}
    </Tekst>
  );
}

const styles = StyleSheet.create({
  nota: { marginHorizontal: MARGINES + ODSTEP.xxs, marginTop: ODSTEP.s },
});
