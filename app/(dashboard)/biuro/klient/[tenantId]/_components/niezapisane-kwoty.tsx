'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import type { RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import { kwotaNaGrosze } from '@/lib/ksiegowosc/wpisy-reczne';

/**
 * Pola kwot i sekcja zatwierdzenia stoją w różnych miejscach strony (Z-144). Serwer zna tylko zapisane kwoty,
 * więc bez tego biuro zatwierdza starą, choć w polu widzi już nową. Pole zgłasza tu, że czeka na zapis.
 */

type Zgloszenia = Readonly<Record<RodzajKwoty, string | null>>;
type Zglos = (rodzaj: RodzajKwoty, powod: string | null) => void;

const Powody = createContext<readonly string[]>([]);
const Zglaszanie = createContext<Zglos>(() => {});
/** Odpowiedź „tak” o wakacjach składkowych albo zasiłku (Z-150): pytanie stoi w zatwierdzeniu, a kwota, której dotyczy, w „Kwotach”. */
const Zasilek = createContext(false);
const UstawZasilek = createContext<(tak: boolean) => void>(() => {});

export function NiezapisaneKwoty({ children }: { children: ReactNode }) {
  const [zgloszenia, setZgloszenia] = useState<Zgloszenia>({ zus_spoleczne: null, zdrowotna: null });
  const zglos = useCallback<Zglos>((rodzaj, powod) => setZgloszenia((z) => (z[rodzaj] === powod ? z : { ...z, [rodzaj]: powod })), []);
  const [zasilek, setZasilek] = useState(false);
  const powody = useMemo(() => Object.values(zgloszenia).filter((p) => p !== null), [zgloszenia]);
  return (
    <Zglaszanie value={zglos}>
      <UstawZasilek value={setZasilek}>
        <Zasilek value={zasilek}>
          <Powody value={powody}>{children}</Powody>
        </Zasilek>
      </UstawZasilek>
    </Zglaszanie>
  );
}

/** Dlaczego nie można teraz użyć kwot ze strony: po jednym zdaniu na pole, w którym stoi co innego niż zapisano. */
export const useNiezapisaneKwoty = () => useContext(Powody);

/** `powod: null`: w polu stoi to, co zapisano. Pole, które znika ze strony, niczego już nie zatrzymuje. */
export function useZglosNiezapisana(rodzaj: RodzajKwoty, powod: string | null) {
  const zglos = useContext(Zglaszanie);
  useEffect(() => {
    zglos(rodzaj, powod);
    return () => zglos(rodzaj, null);
  }, [zglos, rodzaj, powod]);
}

/** Formularz pytań mówi tu, czy jest „tak”. Znika razem z nim: po zmianie danych biuro odpowiada od nowa. */
export function useZglosZasilek(tak: boolean) {
  const ustaw = useContext(UstawZasilek);
  useEffect(() => {
    ustaw(tak);
    return () => ustaw(false);
  }, [ustaw, tak]);
}

/** Kwota programu, a po „tak” o wakacjach składkowych albo zasiłku `brak`. To tylko ekran: zapis z „tak” odrzuca serwer (`odmowaZOdpowiedzi`). */
export const KwotaAlboBrak = ({ kwota, brak }: { kwota: ReactNode; brak: ReactNode }) => (useContext(Zasilek) ? brak : kwota);

export type StanPola = 'zapisane' | 'inna' | 'puste';

/** Porównuje kwoty, a nie napisy: „858.94” i „858,94” to to samo. Tekst, który nie jest kwotą, też czeka: nic z niego nie zapisano. */
export function stanPola(wPolu: string, zapisana: string): StanPola {
  if (wPolu.trim() === '') return zapisana.trim() === '' ? 'zapisane' : 'puste';
  const kwota = kwotaNaGrosze(wPolu);
  return kwota !== null && kwota === kwotaNaGrosze(zapisana) ? 'zapisane' : 'inna';
}
