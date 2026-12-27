import type { DaneNaLiscie, DaneStanu, PytanieKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';

import { dane, id, koszt, ok, SKLADKI, zapis } from './miesiac-klienta';

/** Zatwierdzone kwoty tego samego biura, takie same jak te, które moduł liczy teraz. */
export const kwotyZatwierdzone = (o: { wyslano_o?: string | null; biuro_id?: string; zdrowotna?: number } = {}) => ({
  kto: 'Osoba z biura',
  kiedy: '2026-12-05T10:00:00Z',
  dokumenty: null,
  kwoty: SKLADKI.map((s, i) => ({
    id: id(800 + i), biuro_id: o.biuro_id ?? id(901), tenant_id: id(1), miesiac: '2026-11-01', wersja: 1, rodzaj: s.rodzaj as 'zus_spoleczne' | 'zdrowotna',
    kwota_gr: s.rodzaj === 'zdrowotna' ? (o.zdrowotna ?? s.kwotaGr) : s.kwotaGr, termin: '2026-12-21', zatwierdzil: null, zatwierdzono_o: '2026-12-05T10:00:00Z',
    wyslano_o: o.wyslano_o ?? null, zaplacono_o: null, zaplacil: null, zrodlo: 'program' as const,
  })),
});

/**
 * Dane firmy, z których wychodzą liczby z wiersza listy: pytania (także ze starszych miesięcy), nieopisane koszty, dokumenty, KSeF i zapis miesiąca.
 * Resztę (kwoty składek, brak awarii) ma z `dane()`: bez spraw w wierszu miesiąc da się zatwierdzić.
 */
export function daneZWiersza(w: BiuroStanMiesiacaRow, miesiac = '2026-11', zmiany: Partial<DaneStanu> = {}): DaneNaLiscie {
  const suma = (liczba: number) => ({ liczba, nettoGr: liczba * 100_000, bezKwoty: 0, nieprzyjete: 0 });
  const { forma: _forma, bank: _bank, wyslane: _wyslane, ...reszta } = dane();
  return {
    ...reszta,
    miesiac,
    rodzaj: w.rodzaj,
    firma: ok({ nazwa: w.nazwa, ksefPodlaczony: w.ksef_podlaczony, certyfikatWygaslO: w.ksef_certyfikat_wygasl_o }),
    koszty: ok({ miesiac: Array.from({ length: w.koszty_do_opisania }, (_, i) => koszt(100 + i, { opisany: false, dataWystawienia: `${miesiac}-10` })), historia: [] }),
    sprzedaz: ok({ miesiac: suma(w.dokumenty), poprzedni: suma(1), faktury: [], korektyBezPrzyczyny: [], bezPrzyjeciaWRoku: [] }),
    pytania: ok(Array.from({ length: w.pytania_otwarte }, (_, i): PytanieKlienta => ({ id: id(200 + i), kosztId: null, utworzono: w.najstarsze_pytanie_o ?? '' }))),
    zapis: ok(zapis({ tenant_id: w.tenant_id, dokumenty_komplet_o: w.dokumenty_komplet_o, zatwierdzono_o: w.zatwierdzono_o, kwoty_wyslano_o: w.kwoty_wyslano_o })),
    zatwierdzone: ok(w.zatwierdzono_o === null || w.rodzaj === 'spolka' ? null : kwotyZatwierdzone({ wyslano_o: w.kwoty_wyslano_o })),
    starsze: { sprawy: Array.from({ length: w.starsze_pytania }, () => ({ miesiac: w.najstarszy_miesiac_pytan!.slice(0, 7), klucz: null })), niepelne: false, fakturyPoprzedniego: [] },
    ...zmiany,
  };
}
