import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { doWiersza, ETAPY_ZUS, FORMY, profilSchema, zWiersza, type ProfilWejscie } from '@/lib/ksiegowosc/profil';
import { sprawdzSkladkiZus } from '@/lib/ksiegowosc/skladki-ksiegowej';
import { MIESIAC_WIEKU, NIE_O_TYTULACH_W_BAZIE, ODPOWIEDZI, pytaniaUstawien, pytaOWiek, type PoleZus } from '@/lib/ksiegowosc/skladki-pytania';

/**
 * Z-100: które etapy ZUS wolno zapisać przy której formie opodatkowania.
 *
 * Źródło: ustawa o systemie ubezpieczeń społecznych (Dz.U. 2025 poz. 350).
 * - Mały ZUS plus przy ryczałcie przysługuje: art. 18c ust. 12 pkt 2 mówi, że dochodem
 *   jest wtedy przychód „pomnożony przez współczynnik 0,5”.
 * - Wyłączenie zależne od formy jest jedno, art. 18c ust. 11 pkt 1: karta podatkowa ze
 *   zwolnieniem z VAT. Karty podatkowej program nie ma w `FORMY`.
 * - Składki preferencyjne (art. 18a) nie mają warunku o formie.
 * Od formy zależy za to pytanie o najniższą pensję na etacie (Z-111), więc księgowa dostaje te same odmowy
 * co właściciel przy formie, która obowiązuje w tym dniu.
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
const NOWE_ODPOWIEDZI = [null, ...ODPOWIEDZI].flatMap((wyzszaPodstawa) => [null, ...ODPOWIEDZI].map((najnizszaPensja) => ({ wyzszaPodstawa, najnizszaPensja })))
  // Z-150: bez odpowiedzi, z każdą i ze złym miesiącem; pary po kolei, bo iloczyn wszystkich dałby setki tysięcy zestawów.
  .map((o, i) => ({ ...o, inneTytuly: [null, ...ODPOWIEDZI][Math.floor(i / 4) % 4]!, miesiacWieku: [null, 'nie_wiem', '2026-10', '1985-03'][(i + Math.floor(i / 4)) % 4]! }));
const ZESTAWY = ETAPY_ZUS.flatMap((zusEtap) =>
  [null, '2027-01-01'].flatMap((zusOd) =>
    [false, true].flatMap((chorobowe) =>
      [null, ...ODPOWIEDZI].flatMap((inneOsoby) =>
        [null, ...ODPOWIEDZI].flatMap((wylaczenieUlg) =>
          ['2027-02-01', '2025-12-31'].flatMap((validFrom) =>
            NOWE_ODPOWIEDZI.map((nowe) => ({ validFrom, zusEtap, zusOd, chorobowe, inneOsoby, wylaczenieUlg, ...nowe })),
          ),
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
      (s) => odmowy(profilSchema.safeParse({ ...s, ...reszta })).join() !== odmowy(sprawdzSkladkiZus(s, reszta.forma)).join(),
    );
    expect(rozne).toEqual([]);
  });

  it('program zna trzy formy, bez karty podatkowej (art. 18c ust. 11 pkt 1 jej dotyczy)', () => {
    expect(FORMY).toEqual(['ryczalt', 'skala', 'liniowy']);
  });

  it('Mały ZUS plus: właściciel i księgowa zapiszą go przy ryczałcie (art. 18c ust. 12 pkt 2), skali i liniowym', () => {
    const maly = { validFrom: '2027-02-01', zusEtap: 'maly_zus_plus' as const, zusOd: null, chorobowe: false, inneOsoby: 'nie' as const, wylaczenieUlg: null };
    expect(sprawdzSkladkiZus(maly, 'ryczalt').success).toBe(true);
    for (const reszta of RESZTA) expect(profilSchema.safeParse({ ...maly, ...reszta }).success, reszta.forma).toBe(true);
  });

  it('odmowy dotyczą tylko pól składek, a każdy etap ma zestaw, który przechodzi', () => {
    const wyniki = ZESTAWY.map((s) => sprawdzSkladkiZus(s, 'ryczalt'));
    expect(new Set(wyniki.flatMap((w) => (w.success ? [w.data.zusEtap] : [])))).toEqual(new Set(ETAPY_ZUS));
    const pola = new Set(wyniki.flatMap((w) => (w.success ? [] : w.error.issues.map((i) => String(i.path[0])))));
    expect([...pola].sort()).toEqual(['inneOsoby', 'inneTytuly', 'miesiacWieku', 'najnizszaPensja', 'validFrom', 'wylaczenieUlg', 'wyzszaPodstawa', 'zusOd']);
  });

  it('baza (00297) przyjmuje dawne odpowiedzi i nową wartość z programu, a „nie” z formularza zapisuje się jako nowa', () => {
    const katalog = 'supabase/migrations';
    const sql = readFileSync(`${katalog}/${readdirSync(katalog).find((p) => p.endsWith('_skladki_inne_tytuly_i_zwolnienie.sql'))}`, 'utf8');
    const wartosci = /CHECK \(zus_inne_tytuly IN \(([^)]*)\)\)/.exec(sql)![1]!.split(',').map((w) => w.trim().replaceAll("'", ''));
    expect(wartosci).toEqual([...ODPOWIEDZI, NIE_O_TYTULACH_W_BAZIE]);
    // Zapisanych wierszy ta migracja nie zmienia.
    expect(sql.replaceAll(/^--.*$/gm, '')).not.toMatch(/UPDATE|DELETE|INSERT/i);
    const profil = profilSchema.parse({ validFrom: '2026-01-01', forma: 'skala', stawkaDomyslna: null, zusEtap: 'pelny', zusOd: null, chorobowe: true, inneOsoby: 'nie', wyzszaPodstawa: 'nie', inneTytuly: 'nie', miesiacWieku: 'nie_wiem', nrsZus: null });
    const wiersz = { ...doWiersza('f', profil), id: 'p1' };
    expect(wiersz.zus_inne_tytuly).toBe(NIE_O_TYTULACH_W_BAZIE);
    expect(zWiersza(wiersz).inneTytuly).toBe('nie');
    expect(zWiersza(wiersz)).not.toHaveProperty('dawneNieOTytulach');
    expect(zWiersza({ ...wiersz, zus_inne_tytuly: 'nie' })).toMatchObject({ inneTytuly: null, dawneNieOTytulach: true });
    for (const o of ['tak', 'nie_wiem'] as const) expect(zWiersza({ ...wiersz, zus_inne_tytuly: o }).inneTytuly).toBe(o);
  });

  it('baza (00294) pyta przy tych samych ustawieniach co formularz', () => {
    const katalog = 'supabase/migrations';
    const sql = readFileSync(`${katalog}/${readdirSync(katalog).find((p) => p.endsWith('_skladki_inne_tytuly_i_wiek.sql'))}`, 'utf8');
    const zPytaniem = (pole: PoleZus) => ETAPY_ZUS.flatMap((e) => FORMY.filter((f) => pytaniaUstawien(e, f).some((p) => p.pole === pole)).map((f) => `${e}/${f}`));
    for (const [pole, parametr] of [['wylaczenieUlg', 'p_wylaczenie_ulg'], ['wyzszaPodstawa', 'p_wyzsza_podstawa'], ['inneTytuly', 'p_inne_tytuly']] as const) {
      const lista = new RegExp(`p_etap IN \\(([^)]*)\\)\\) <> \\(${parametr} IS NOT NULL\\)`).exec(sql)?.[1] ?? '';
      expect(lista.split(',').map((e) => e.trim().replaceAll("'", '')).flatMap((e) => FORMY.map((f) => `${e}/${f}`)).sort()).toEqual(zPytaniem(pole).sort());
    }
    const [, etap, forma] = /p_etap = '(\w+)' AND v_przed\.forma = '(\w+)'\) <> \(p_najnizsza_pensja IS NOT NULL\)/.exec(sql) ?? [];
    expect([`${etap}/${forma}`]).toEqual(zPytaniem('najnizszaPensja'));
    expect([/\(p_etap = '(\w+)'\) <> \(p_miesiac_wieku IS NOT NULL\)/.exec(sql)?.[1]]).toEqual(ETAPY_ZUS.filter(pytaOWiek));
    // Ten sam wzór miesiąca w bazie i w formularzu.
    const wzor = new RegExp(/zus_miesiac_wieku ~ '([^']+)'/.exec(sql)![1]!);
    for (const m of ['2010-01', '2026-10', '2099-12', '2009-12', '2001-05', '1985-03', '2026-13', '2026-00', '2026-1', '10.2026', '2026-10-01']) expect(wzor.test(m), m).toBe(MIESIAC_WIEKU.test(m));
  });
});
