/**
 * Co robi formularz, gdy serwer zapisał koszt (Z-153). Bez React Native: czyta to `tests/unit/mobile-koszt-z-pytania.test.ts`.
 */
import { kosztyZPytan, type Skad } from './skad';

/**
 * Pytania dowiadują się o zapisie zawsze. Cofa się tylko formularz, który jest jeszcze na wierzchu: klient mógł wyjść przed
 * odpowiedzią serwera, a spóźnione cofnięcie zdjęłoby ekran pytań albo następny otwarty formularz. Uwagę widzi też wtedy
 * (`wroc: null`), bo koszt został poza KPiR.
 */
export function poZapisieKosztu(
  { skad, firma, uwaga }: { skad: Skad; /** `null` na danych przykładowych. */ firma: string | null; /** Zapis się udał, ale np. poza KPiR. */ uwaga?: string },
  ekran: { odNowa: () => void; naWierzchu: () => boolean; pokazUwage: (uwaga: string, wroc: (() => void) | null) => void; wroc: () => void },
): void {
  kosztyZPytan.zglos(skad, firma);
  ekran.odNowa();
  const wroc = () => {
    if (ekran.naWierzchu()) ekran.wroc();
  };
  if (!uwaga) return wroc();
  ekran.pokazUwage(uwaga, ekran.naWierzchu() ? wroc : null);
}
