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

export function NiezapisaneKwoty({ children }: { children: ReactNode }) {
  const [zgloszenia, setZgloszenia] = useState<Zgloszenia>({ zus_spoleczne: null, zdrowotna: null });
  const zglos = useCallback<Zglos>((rodzaj, powod) => setZgloszenia((z) => (z[rodzaj] === powod ? z : { ...z, [rodzaj]: powod })), []);
  const powody = useMemo(() => Object.values(zgloszenia).filter((p) => p !== null), [zgloszenia]);
  return (
    <Zglaszanie value={zglos}>
      <Powody value={powody}>{children}</Powody>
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

export type StanPola = 'zapisane' | 'inna' | 'puste';

/** Porównuje kwoty, a nie napisy: „858.94” i „858,94” to to samo. Tekst, który nie jest kwotą, też czeka: nic z niego nie zapisano. */
export function stanPola(wPolu: string, zapisana: string): StanPola {
  if (wPolu.trim() === '') return zapisana.trim() === '' ? 'zapisane' : 'puste';
  const kwota = kwotaNaGrosze(wPolu);
  return kwota !== null && kwota === kwotaNaGrosze(zapisana) ? 'zapisane' : 'inna';
}
