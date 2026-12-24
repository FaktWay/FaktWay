import { describe, expect, it } from 'vitest';

import { ETAPY_ZUS, FORMY, profilSchema, type ProfilWejscie } from '@/lib/ksiegowosc/profil';
import { sprawdzSkladkiZus } from '@/lib/ksiegowosc/skladki-ksiegowej';
import { ODPOWIEDZI } from '@/lib/ksiegowosc/skladki-pytania';

/**
 * Z-100: księgowa nie podaje formy opodatkowania, więc `sprawdzSkladkiZus` sprawdza
 * składki przy podstawionej skali. Wolno, bo żadna reguła `profilSchema` nie łączy
 * składek z formą, stawką ani najmem. Gdy taka reguła dojdzie, ten test padnie:
 * dla każdej formy właściciel ma dostać dokładnie te same odmowy co księgowa.
 */

const POLA_SKLADEK = ['validFrom', 'zusEtap', 'zusOd', 'chorobowe', 'inneOsoby', 'wylaczenieUlg'];
const RESZTA = FORMY.flatMap((forma): Pick<ProfilWejscie, 'forma' | 'stawkaDomyslna' | 'najem' | 'nrsZus'>[] =>
  forma === 'ryczalt'
    ? [
        { forma, stawkaDomyslna: 850, najem: true, nrsZus: null },
        { forma, stawkaDomyslna: 1200, najem: false, nrsZus: null },
      ]
    : [{ forma, stawkaDomyslna: null, najem: false, nrsZus: null }],
);

/** Każdy etap z datą i bez, z chorobowym i bez, z każdą odpowiedzią i bez niej, od dobrego i od za wczesnego dnia. */
const ZESTAWY = ETAPY_ZUS.flatMap((zusEtap) =>
  [null, '2027-01-01'].flatMap((zusOd) =>
    [false, true].flatMap((chorobowe) =>
      [null, ...ODPOWIEDZI].flatMap((inneOsoby) =>
        [null, ...ODPOWIEDZI].flatMap((wylaczenieUlg) =>
          ['2027-02-01', '2025-12-31'].map((validFrom) => ({ validFrom, zusEtap, zusOd, chorobowe, inneOsoby, wylaczenieUlg })),
        ),
      ),
    ),
  ),
);

const odmowy = (wynik: ReturnType<typeof sprawdzSkladkiZus>) =>
  wynik.success ? [] : wynik.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);

describe('składki księgowej: te same odmowy co u właściciela przy każdej formie', () => {
  it.each(RESZTA)('$forma, stawka $stawkaDomyslna, najem $najem', (reszta) => {
    const rozne = ZESTAWY.filter(
      (s) => odmowy(profilSchema.safeParse({ ...s, ...reszta })).join() !== odmowy(sprawdzSkladkiZus(s)).join(),
    );
    expect(rozne).toEqual([]);
  });

  it('zestawy mają i zapisy, i odmowy, a odmowy dotyczą tylko pól składek', () => {
    const wyniki = ZESTAWY.map(sprawdzSkladkiZus);
    // Każdy etap da się zapisać przy każdej formie, także „Mały ZUS plus” na ryczałcie.
    expect(new Set(wyniki.flatMap((w) => (w.success ? [w.data.zusEtap] : [])))).toEqual(new Set(ETAPY_ZUS));
    const pola = new Set(wyniki.flatMap((w) => (w.success ? [] : w.error.issues.map((i) => String(i.path[0])))));
    expect([...pola].sort()).toEqual(['inneOsoby', 'validFrom', 'wylaczenieUlg', 'zusOd']);
    expect([...pola].every((p) => POLA_SKLADEK.includes(p))).toBe(true);
  });
});
