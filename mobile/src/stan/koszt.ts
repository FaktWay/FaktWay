/**
 * Jeden wydatek dla formularza (Z-153): z listy w pamięci, a gdy go tam nie ma (telefon trzyma 200 najnowszych), doczytany
 * po id w firmie, w której otwarto ekran. Lista i jej sumy się od tego nie zmieniają.
 * Importy względne, bo hook uruchamia też `tests/unit/mobile-starszy-koszt.test.ts`.
 */
import { useEffect, useEffectEvent, useState } from 'react';

import type { Koszt } from '../dane-przykladowe';
import { widokKosztu, type Doczytany, type WidokKosztu } from '../lib/wydatek/doczytanie';
import { useKontoFirmy } from './dane';
import { useStanFaktur } from './faktury';

/** `id: null`: wydatku jeszcze nie ma (wpis ręczny), więc nie ma o co pytać. `odNowa`: ponowienie po błędzie i odczyt po zapisie. Wydatek już pokazany zostaje na ekranie do odpowiedzi. */
export function useKoszt(id: string | null): WidokKosztu & { odNowa: () => void } {
  const { koszty, dane, doczytajKoszt } = useStanFaktur();
  const firma = useKontoFirmy()?.firma?.id ?? null;
  // Firma ekranu: ta, w której go otwarto (albo pierwsza, gdy konto dopiero się wczytuje).
  const [firmaEkranu, setFirmaEkranu] = useState(firma);
  if (!firmaEkranu && firma) setFirmaEkranu(firma);
  const [ostatni, setOstatni] = useState<Koszt>();
  const [doczytany, setDoczytany] = useState<Doczytany>();
  const [proba, setProba] = useState(0);

  const naKoncie = dane.zrodlo === 'baza';
  const innaFirma = firmaEkranu !== null && firma !== null && firma !== firmaEkranu;
  const naLiscie = innaFirma ? undefined : koszty.find((k) => k.id === id);
  if (naLiscie && naLiscie !== ostatni) setOstatni(naLiscie);

  const pytaj = useEffectEvent((idKosztu: string, firmaPytania: string) => doczytajKoszt(idKosztu, firmaPytania));
  // Pierwsza lista jeszcze idzie: koszt może w niej być, więc pytanie o niego czeka na nią.
  const firmaPytania = naKoncie && !naLiscie && !innaFirma && dane.stan !== 'ladowanie' ? firma : null;
  useEffect(() => {
    if (!firmaPytania || id === null) return;
    let biezace = true;
    void pytaj(id, firmaPytania).then((w) => {
      if (!biezace) return;
      setDoczytany(w);
      if (w.rodzaj === 'koszt') setOstatni(w.koszt);
    });
    return () => {
      biezace = false;
    };
  }, [firmaPytania, id, proba]);

  const odNowa = () => {
    // Bez firmy nie ma o co pytać: najpierw konto.
    if (naKoncie && !firma) return void dane.odswiez();
    setDoczytany((d) => (d?.rodzaj === 'blad' ? undefined : d));
    setProba((n) => n + 1);
  };

  if (innaFirma) return { rodzaj: 'inna-firma', odNowa };
  if (id === null) return { rodzaj: 'brak', odNowa };
  // Wydatek już pokazany zostaje, gdy lista wczytuje się od nowa: na ekranie jest formularz z polami klienta.
  if (!naLiscie && !firmaPytania && !(naKoncie && ostatni)) {
    if (naKoncie && dane.stan === 'ladowanie') return { rodzaj: 'ladowanie', odNowa };
    if (naKoncie && dane.stan === 'blad') return { rodzaj: 'blad', zdanie: dane.blad ?? 'Spróbuj ponownie za chwilę.', bezSieci: dane.bezSieci, odNowa };
    // Dane przykładowe i konto bez firmy: poza listą nie ma nic.
    return { rodzaj: 'brak', odNowa };
  }
  return { ...widokKosztu({ naLiscie, doczytany, ostatni }), odNowa };
}
