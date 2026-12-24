import { useIsFocused } from 'expo-router';
import { useEffect, useEffectEvent, useRef } from 'react';
import { AppState } from 'react-native';

/** Po powrocie do aplikacji pytamy, gdy ostatnie pytanie jest starsze (jak `SWIEZE_MS` w `stan/dane.tsx`). */
const SWIEZE_MS = 2 * 60 * 1000;

/**
 * Ekran, który zostaje otwarty (Pulpit jest pierwszą zakładką i nie zamyka się), pokazywałby po
 * wystawieniu faktury, zapłacie albo nocy w tle stare dane, bo same odczyty pytają tylko przy otwarciu.
 * Pytamy od nowa po powrocie na zakładkę, do aplikacji i do sieci. `swiezeMs`: 0 pyta przy
 * każdym powrocie do aplikacji.
 */
export function useSwiezyPoPowrocie(odswiez: () => void, bezSieci: boolean, swiezeMs = SWIEZE_MS) {
  const naWierzchu = useIsFocused();
  const pierwszyRaz = useRef(true);
  const ostatnio = useRef(0);
  const odswiezTeraz = useEffectEvent(() => {
    ostatnio.current = Date.now();
    odswiez();
  });
  useEffect(() => {
    // Pierwsze pytanie wysyłają same odczyty.
    const poPowrocie = !pierwszyRaz.current;
    pierwszyRaz.current = false;
    if (!naWierzchu || bezSieci) return;
    if (poPowrocie) odswiezTeraz();
    else ostatnio.current = Date.now();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active' && Date.now() - ostatnio.current > swiezeMs) odswiezTeraz();
    });
    return () => sub.remove();
  }, [naWierzchu, bezSieci, swiezeMs]);
}
