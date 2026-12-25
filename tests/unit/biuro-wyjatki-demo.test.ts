import { describe, expect, it } from 'vitest';

import type { KosztKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { FIRMY_DEMO } from '@/lib/demo/biuro/dane';
import { dokumentyFirmy } from '@/lib/demo/biuro/dokumenty';
import { nip10 } from '@/lib/expenses/document-identity';

import { dane, koszt, ok } from './helpers/miesiac-klienta';

/** Z-147: ile razy biuro klika „Sprawdzone” przy „Nietypowej kwocie” na danych skryptu demo za listopad 2026 r. */
const MIESIAC = '2026-11';
const DZIALALNOSCI = FIRMY_DEMO.flatMap((f, nr) => (f.rodzaj === 'dzialalnosc' ? [nr] : []));
const CZYNSZ_GR = 344_769;

const kosztyFirmy = (nr: number): KosztKlienta[] =>
  dokumentyFirmy(nr, MIESIAC, 'test').koszty.map((k) => ({
    ...koszt(1), id: k.id, dataWystawienia: k.issue_date, dostawca: k.seller_name, nip: nip10(k.seller_nip), bruttoGr: Math.round(k.gross_amount * 100), opisany: k.is_reviewed,
  }));
/** Ten sam wynajmujący co miesiąc od sierpnia; NIP-u nie ma w danych demo. */
const czynsz = ['2026-08', '2026-09', '2026-10', MIESIAC].map((m, i) => koszt(900 + i, { dataWystawienia: `${m}-05`, dostawca: 'Wynajmujący', nip: '1234567890', bruttoGr: CZYNSZ_GR }));

function nietypowe(dodatkowe: KosztKlienta[] = [], zmien: (k: KosztKlienta) => KosztKlienta = (k) => k) {
  return DZIALALNOSCI.map((nr) => {
    const koszty = [...kosztyFirmy(nr), ...dodatkowe].map(zmien);
    const wMiesiacu = (k: KosztKlienta) => k.dataWystawienia.startsWith(MIESIAC);
    const { otwarte } = wyjatki(dane({ koszty: ok({ miesiac: koszty.filter(wMiesiacu), historia: koszty.filter((k) => !wMiesiacu(k)) }) }));
    return otwarte.filter((w) => /nietypowa kwota/i.test(w.tytul));
  });
}
const policz = (firmy: unknown[][]) => ({ wpisy: firmy.flat().length, firmy: firmy.filter((f) => f.length > 0).length });

describe('„Nietypowa kwota” na danych demo', () => {
  it('5 wpisów w 5 z 45 działalności, bo te kwoty są nietypowe także u swojego dostawcy', () => {
    expect(DZIALALNOSCI).toHaveLength(45);
    const firmy = nietypowe();
    expect(policz(firmy)).toEqual({ wpisy: 5, firmy: 5 });
    for (const w of firmy.flat()) expect(w.powod).toMatch(/Od tego dostawcy jest to zwykle|Poprzedni koszt od tego dostawcy to/);
  });

  it('stały czynsz w każdej działalności nie dodaje ani jednego wpisu, a bez porównania z dostawcą dodaje 45', () => {
    expect(policz(nietypowe(czynsz))).toEqual({ wpisy: 5, firmy: 5 });
    // Bez NIP-u wynajmującego nie ma z czym porównać, więc liczy się sama mediana firmy, jak przed Z-147.
    expect(policz(nietypowe(czynsz.map((k) => ({ ...k, nip: null }))))).toEqual({ wpisy: 50, firmy: 45 });
  });

  it('czynsz 12 000,00 zł zamiast 3 447,69 zł jest wyłapany w każdej działalności', () => {
    const pomylka = czynsz.map((k) => (k.dataWystawienia.startsWith(MIESIAC) ? { ...k, bruttoGr: 1_200_000 } : k));
    expect(policz(nietypowe(pomylka))).toEqual({ wpisy: 50, firmy: 45 });
  });
});
