import { Stack } from 'expo-router';

import { OPCJE_DODAJ_WYDATEK, useOpcjeStosu, useOpcjeSzczegoluNaGradiencie } from '@/wyglad/naglowki';

/** Lista zakładki zawsze leży pod spodem: arkusze i ekrany otwarte linkiem mają „wstecz” i prezentują się jako arkusze. */
export const unstable_settings = { anchor: 'index' };

/** Stos zakładki Pulpit: przegląd, pytania od biura (Z-030), finanse (karty, które zeszły z Pulpitu), przepływy, analizy. */
export default function UkladPulpitu() {
  const opcje = useOpcjeStosu();
  const szczegol = useOpcjeSzczegoluNaGradiencie();
  return (
    <Stack screenOptions={opcje}>
      {/* Pulpit ma własny pasek z logo FaktWay na gradiencie (komponenty/pasek-marki), więc jasny pasek stanu; tytuł zostaje dla przycisku wstecz. */}
      <Stack.Screen name="index" options={{ title: 'Pulpit', headerShown: false, statusBarStyle: 'light' }} />
      <Stack.Screen name="pytania" options={{ title: 'Pytania od biura' }} />
      {/* Te same ekrany co w Kosztach, otwarte z pytania (Z-153): „Wstecz” i zapis wracają do pytań. */}
      <Stack.Screen name="pytania/koszt/[id]" options={{ title: '', ...szczegol }} />
      <Stack.Screen name="pytania/zdjecie" options={OPCJE_DODAJ_WYDATEK} />
      <Stack.Screen name="finanse" options={{ title: 'Finanse' }} />
      <Stack.Screen name="przeplywy" options={{ title: 'Przepływy' }} />
      <Stack.Screen name="analizy" options={{ title: 'Analizy' }} />
    </Stack>
  );
}
