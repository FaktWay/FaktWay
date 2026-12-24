/**
 * Odświeżanie ekranu, który się nie zamyka: korzeń zakładki pyta serwer tylko przy pierwszym
 * otwarciu, więc bez tego po powrocie pokazywałby stare liczby (Pulpit, „Ten miesiąc”).
 */
import { useIsFocused } from 'expo-router';
import { useEffect, useEffectEvent, useRef } from 'react';
import { AppState } from 'react-native';

/** Po powrocie do aplikacji pytamy, gdy ostatnie pytanie jest starsze (jak `SWIEZE_MS` w `stan/dane.tsx`). */
const SWIEZE_MS = 2 * 60 * 1000;

/** Pyta od nowa po powrocie na zakładkę, do aplikacji i do sieci. */
export function useSwiezyPoPowrocie(odswiez: () => void, bezSieci: boolean) {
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
      if (s === 'active' && Date.now() - ostatnio.current > SWIEZE_MS) odswiezTeraz();
    });
    return () => sub.remove();
  }, [naWierzchu, bezSieci]);
}
