import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ETAPY_ZUS, FORMY, profilSchema, type ProfilWejscie } from '@/lib/ksiegowosc/profil';
import { sprawdzSkladkiZus } from '@/lib/ksiegowosc/skladki-ksiegowej';
import { ODPOWIEDZI, pytaniaEtapu } from '@/lib/ksiegowosc/skladki-pytania';

/**
 * Z-100: które etapy ZUS wolno zapisać przy której formie opodatkowania.
 *
 * Źródło: ustawa o systemie ubezpieczeń społecznych (Dz.U. 2025 poz. 350).
 * - Mały ZUS plus przy ryczałcie przysługuje: art. 18c ust. 12 pkt 2 mówi, że dochodem
 *   jest wtedy przychód „pomnożony przez współczynnik 0,5”.
 * - Wyłączenie zależne od formy jest jedno, art. 18c ust. 11 pkt 1: karta podatkowa ze
 *   zwolnieniem z VAT. Karty podatkowej program nie ma w `FORMY`.
 * - Składki preferencyjne (art. 18a) nie mają warunku o formie.
 * Dlatego księgowa, która formy nie podaje, dostaje te same odmowy co właściciel.
 */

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

  it('program zna trzy formy, bez karty podatkowej (art. 18c ust. 11 pkt 1 jej dotyczy)', () => {
    expect(FORMY).toEqual(['ryczalt', 'skala', 'liniowy']);
  });

  it('Mały ZUS plus: właściciel i księgowa zapiszą go przy ryczałcie (art. 18c ust. 12 pkt 2), skali i liniowym', () => {
    const maly = { validFrom: '2027-02-01', zusEtap: 'maly_zus_plus' as const, zusOd: null, chorobowe: false, inneOsoby: 'nie' as const, wylaczenieUlg: null };
    expect(sprawdzSkladkiZus(maly).success).toBe(true);
    for (const reszta of RESZTA) expect(profilSchema.safeParse({ ...maly, ...reszta }).success, reszta.forma).toBe(true);
  });

  it('odmowy dotyczą tylko pól składek, a każdy etap ma zestaw, który przechodzi', () => {
    const wyniki = ZESTAWY.map(sprawdzSkladkiZus);
    expect(new Set(wyniki.flatMap((w) => (w.success ? [w.data.zusEtap] : [])))).toEqual(new Set(ETAPY_ZUS));
    const pola = new Set(wyniki.flatMap((w) => (w.success ? [] : w.error.issues.map((i) => String(i.path[0])))));
    expect([...pola].sort()).toEqual(['inneOsoby', 'validFrom', 'wylaczenieUlg', 'zusOd']);
  });

  it('baza (00255) pyta o wyłączenie ulg przy tych samych etapach co formularz', () => {
    const katalog = 'supabase/migrations';
    const sql = readFileSync(`${katalog}/${readdirSync(katalog).find((p) => p.endsWith('_skladki_zus_ksiegowa.sql'))}`, 'utf8');
    const lista = /p_etap IN \(([^)]*)\)\) <> \(p_wylaczenie_ulg IS NOT NULL\)/.exec(sql)?.[1] ?? '';
    const zPytaniem = ETAPY_ZUS.filter((e) => pytaniaEtapu(e).some((p) => p.pole === 'wylaczenieUlg'));
    expect(lista.split(',').map((e) => e.trim().replaceAll("'", ''))).toEqual(zPytaniem);
  });
});
