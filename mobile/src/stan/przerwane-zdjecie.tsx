/**
 * Podpięcie `lib/wydatek/przerwane-zdjecie.ts` pod telefon (Z-061): Android,
 * pęk kluczy i `expo-image-picker`. Przez `zdjeciaSystemu.otworz` idzie każde
 * otwarcie aparatu i galerii.
 */
import * as ImagePicker from 'expo-image-picker';
import { useRouter } from 'expo-router';
import { useEffect, useEffectEvent } from 'react';
import { Alert, AppState, Platform } from 'react-native';

import { ustawienia } from '@/lib/supabase';
import { utworzZdjeciaSystemu } from '@/lib/wydatek/przerwane-zdjecie';
import { useKontoFirmy } from '@/stan/dane';
import { useSesja } from '@/stan/sesja';

export const zdjeciaSystemu = utworzZdjeciaSystemu({
  android: Platform.OS === 'android',
  pek: ustawienia,
  oczekujacy: ImagePicker.getPendingResultAsync,
});

/** System potrafi oddać wynik chwilę po starcie ekranu: drugie pytanie po tylu ms. */
const DRUGIE_PYTANIE_MS = 1500;

/**
 * Po starcie, odblokowaniu i powrocie na wierzch pyta system o zdjęcie sprzed
 * zamknięcia aplikacji i otwiera z nim „Dodaj wydatek”. Leży w układzie
 * zakładek, więc działa tylko po zalogowaniu. Nic nie rysuje.
 */
export function PrzerwaneZdjecie() {
  const router = useRouter();
  const { stan, konto: kontoSesji, zablokowana } = useSesja();
  const kontoFirmy = useKontoFirmy();
  const konto = stan === 'aktywna' && !zablokowana ? kontoSesji?.id : undefined;
  const firma = kontoFirmy?.firma?.id;

  const odbierz = useEffectEvent(async (kto: { konto: string; firma: string }) => {
    const d = await zdjeciaSystemu.odbierz(kto);
    if (d.rodzaj === 'dodaj') {
      // Klucz w adresie: otwarty już arkusz też zauważy nowe zdjęcie.
      router.push({ pathname: '/koszty/dodaj', params: { odebrane: d.klucz } }, { withAnchor: true });
    } else if (d.rodzaj === 'inna-firma') {
      const nazwa = kontoFirmy?.konto?.firmy.find((f) => f.id === d.firma)?.nazwa;
      Alert.alert(
        'Zdjęcie kosztu nie zostało dodane',
        nazwa ? `Zrobiono je w firmie ${nazwa}: wybierz ją w Więcej i dodaj zdjęcie jeszcze raz.` : 'Zrobiono je w firmie, do której nie masz już dostępu.',
      );
    }
  });

  useEffect(() => {
    if (Platform.OS !== 'android' || !konto || !firma) return;
    const pytaj = () => void odbierz({ konto, firma });
    pytaj();
    const drugie = setTimeout(pytaj, DRUGIE_PYTANIE_MS);
    const powrot = AppState.addEventListener('change', (s) => {
      if (s === 'active') pytaj();
    });
    return () => {
      clearTimeout(drugie);
      powrot.remove();
    };
  }, [konto, firma]);

  return null;
}
