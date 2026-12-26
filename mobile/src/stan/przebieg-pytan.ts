/**
 * Które pytanie biura jest na ekranie, także po powrocie z formularza kosztu (Z-153). Czy zapisany koszt zamknął pytanie, mówi
 * serwer: ekran pyta o listę od nowa, a pytanie, które dalej na niej jest, zostaje.
 * Importy względne, bo hook uruchamia też `tests/unit/mobile-koszt-z-pytania.test.ts`.
 */
import { useEffect, useEffectEvent, useState } from 'react';

import type { PytaniaOdpowiedz } from '../lib/api/kontrakt-pytania';
import { POCZATEK, poKoszcie, pytaniaDoPokazania, zgraj } from '../lib/pytania';
import { kosztyZPytan, type KosztZPytania } from '../lib/wydatek/skad';

type Lista = { dane?: PytaniaOdpowiedz; firma: string | null; odNowa: () => void; odswiez: () => Promise<void> };

export function usePrzebieg(
  pytania: Lista,
  { wstrzymaj, poZapisie, poSprawdzeniu }: { wstrzymaj: boolean; poZapisie: (pytanie: string) => void; poSprawdzeniu: () => void },
) {
  const [zapamietany, setPrzebieg] = useState(POCZATEK);
  const [sprawdzany, setSprawdzany] = useState<KosztZPytania>();

  // Bez odpowiedzi serwera nie ma czego zgrywać. W trakcie wysyłania (`wstrzymaj`) też nie: serwer zdejmuje wtedy pytanie z
  // listy, a po nieudanym zapisie oddaje je z powrotem, więc ekran czeka z nim na wynik.
  const przebieg = pytania.dane && !wstrzymaj ? zgraj(zapamietany, pytaniaDoPokazania(pytania.dane)) : zapamietany;
  if (przebieg !== zapamietany) setPrzebieg(przebieg);

  const poZgloszeniu = useEffectEvent(async () => {
    const k = kosztyZPytan.ostatni();
    if (!k || k.firma !== pytania.firma) return;
    setPrzebieg((s) => poKoszcie(s, k.pytanie));
    setSprawdzany(k);
    if (k.zapisany) poZapisie(k.pytanie);
    // Odpowiedź na pytanie wysłane przed zapisem jest nieaktualna.
    pytania.odNowa();
    await pytania.odswiez();
    setSprawdzany((s) => (s === k ? undefined : s));
    poSprawdzeniu();
  });
  // Ekran leży pod formularzem, więc zapis zastaje go otwartego; zgłoszenia sprzed otwarcia nie dostaje.
  useEffect(() => kosztyZPytan.subskrybuj(() => void poZgloszeniu()), []);

  return {
    przebieg,
    setPrzebieg,
    /** Pytanie, którego koszt jest już na serwerze, a serwer jeszcze nie powiedział, czy je zamknął. */
    sprawdzane: sprawdzany?.pytanie,
  };
}
