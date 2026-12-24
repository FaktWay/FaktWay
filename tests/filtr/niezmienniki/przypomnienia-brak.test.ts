import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { niezaplacone } from '@/lib/ksiegowosc/przypomnienia';
import type { PozycjaZeSkrotem, Rozliczenie } from '@/lib/ksiegowosc/ten-miesiac-dane';

import { profil } from '../generatory/ksiegowosc';
import { opcje } from '../generatory/ustawienia';

// Z-112: osobne linie, bo istniejących w tests/filtr/** się nie zmienia.
import { terminDla } from '@/lib/ksiegowosc/kalendarz';
import { trescTerminu } from '@/lib/ksiegowosc/przypomnienia';

/**
 * FZ-030 (niezmiennik przypomnień): gdy bieżące dane dają dla pozycji brak,
 * przypomnienie nie podaje kwoty (żadnej liczby z zatwierdzonej wersji), a gdy
 * najnowsza wersja czeka na zapłatę albo nic nie jest zapłacone, przypomnienie
 * o tej pozycji wychodzi (bez kwoty), więc dopłata nie znika po cichu.
 * Dowolne wersje rozliczenia (kwoty, zapłata, skrót wejść) i szkic z brakiem.
 */

const RODZAJE = ['ryczalt', 'zus_spoleczne', 'zdrowotna'] as const;
type Rodzaj = (typeof RODZAJE)[number];

const wersjeArb = fc.array(
  fc.record({ kwotaGr: fc.integer({ min: 0, max: 300_000 }), zaplacona: fc.boolean(), skrot: fc.constantFrom('a', 'b') }),
  { maxLength: 3 },
);

const rozliczenia = (rodzaj: Rodzaj, wersje: { kwotaGr: number; zaplacona: boolean; skrot: string }[]): Rozliczenie[] =>
  wersje.map((v, i) => ({
    id: `${rodzaj}-${i + 1}`,
    miesiac: '2026-10',
    rodzaj,
    wersja: i + 1,
    kwotaGr: v.kwotaGr,
    termin: '2026-11-20',
    status: v.zaplacona ? 'zaplacone' : 'zatwierdzone',
    wejsciaHash: v.skrot.repeat(64),
    zatwierdzoneO: `2026-11-0${i + 1}T10:00:00Z`,
    zaplaconeO: v.zaplacona ? `2026-11-0${i + 2}` : null,
    spoleczneBezFpGr: 0,
    reczna: false,
  }));

describe('FZ-030: brak w szkicu pozycji w przypomnieniu o terminie', () => {
  it('brak nigdy nie daje kwoty, a niezapłacona najnowsza wersja albo brak zapłat nigdy nie daje ciszy', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RODZAJE), wersjeArb, (rodzaj, wersje) => {
        const r = rozliczenia(rodzaj, wersje);
        const pozycje: PozycjaZeSkrotem[] = [{ ok: false, rodzaj, termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' }];
        const wynik = niezaplacone({ grupy: rodzaj === 'ryczalt' ? ['ryczalt'] : ['zus'], rozliczenia: r, pozycje, profil: profil() }).filter((p) => p.rodzaj === rodzaj);
        expect(wynik.every((p) => p.kwotaGr === null), JSON.stringify(wersje)).toBe(true);
        const najnowsza = r.at(-1);
        // D64 (FZ-030, zmiana niezmiennika z #910): zapłata 0 zł to oznaczona zapłata; o zapłacie decyduje status wersji, nie kwota.
        const niczegoNieZaplacono = r.every((v) => v.status !== 'zaplacone');
        if (niczegoNieZaplacono || (najnowsza && najnowsza.status !== 'zaplacone')) {
          expect(wynik, JSON.stringify(wersje)).toEqual([{ rodzaj, kwotaGr: null }]);
        }
      }),
      opcje(),
    );
  });
});

/**
 * D31 i D32 (FZ-030, `docs/koordynacja/DECYZJE-2026-11-25.md`): miesiąc, który się
 * nie liczy (`pozycje: null`), nigdy nie daje kwoty; przy braku w szkicu i najnowszej
 * zapłaconej wersji z kwotą przypomnienie wychodzi bez kwoty, gdy wersję wyliczył
 * moduł (może zostać dopłata), a cisza, gdy to zapłata spoza wyliczenia (`reczna`,
 * kwota z PUE ZUS).
 */
describe('D31 i D32: miesiąc bez kwot i zapłacona najnowsza wersja przy braku', () => {
  const zZaplacona = (rodzaj: Rodzaj, wersje: { kwotaGr: number; zaplacona: boolean; skrot: string }[], kwotaGr: number, reczna: boolean): Rozliczenie[] => {
    const r = rozliczenia(rodzaj, [...wersje, { kwotaGr, zaplacona: true, skrot: 'a' }]);
    return r.map((v, i) => (i === r.length - 1 ? { ...v, reczna } : v));
  };
  const grupy = (rodzaj: Rodzaj) => (rodzaj === 'ryczalt' ? (['ryczalt'] as const) : (['zus'] as const));

  const WSZYSTKIE = ['ryczalt', 'pit', 'zus_spoleczne', 'zdrowotna', 'vat'] as const;
  const grupaDla = (rodzaj: (typeof WSZYSTKIE)[number]) =>
    rodzaj === 'zus_spoleczne' || rodzaj === 'zdrowotna' ? (['zus'] as const) : ([rodzaj] as const);

  it('D31: miesiąc, który się nie liczy, nigdy nie daje kwoty, a bez zapłaty albo przy niezapłaconej najnowszej wersji przypomnienie wychodzi', () => {
    fc.assert(
      fc.property(fc.constantFrom(...WSZYSTKIE), wersjeArb, fc.array(fc.boolean(), { maxLength: 3 }), (rodzaj, wersje, reczne) => {
        const r: Rozliczenie[] = rozliczenia('ryczalt', wersje).map((v, i) => ({ ...v, id: `${rodzaj}-${i + 1}`, rodzaj, reczna: reczne[i] ?? false }));
        const p = profil();
        const wynik = niezaplacone({ grupy: grupaDla(rodzaj), rozliczenia: r, pozycje: null, profil: p }).filter((x) => x.rodzaj === rodzaj);
        expect(wynik.every((x) => x.kwotaGr === null), JSON.stringify(wersje)).toBe(true);
        // Składki społeczne w uldze na start albo przy etacie obok pomija etap ZUS (bez braku w szkicu).
        const pominiete = rodzaj === 'zus_spoleczne' && (p.zusEtap === 'ulga_na_start' || p.zusEtap === 'etat_obok');
        const najnowsza = r.at(-1);
        // D64 (FZ-030, zmiana niezmiennika z #910): zapłata 0 zł to oznaczona zapłata; o zapłacie decyduje status wersji, nie kwota.
        const niczegoNieZaplacono = r.every((v) => v.status !== 'zaplacone');
        if (!pominiete && (niczegoNieZaplacono || (najnowsza && najnowsza.status !== 'zaplacone'))) {
          expect(wynik, JSON.stringify(wersje)).toEqual([{ rodzaj, kwotaGr: null }]);
        }
      }),
      opcje(),
    );
  });

  it('D32: decyduje najnowsza zapłacona wersja: wyliczona daje przypomnienie po zapłacie, spoza wyliczenia ciszę (wcześniejsze wersje dowolne)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RODZAJE),
        wersjeArb,
        fc.array(fc.boolean(), { maxLength: 3 }),
        fc.integer({ min: 1, max: 300_000 }),
        fc.boolean(),
        (rodzaj, wersje, reczne, kwotaGr, recznaNajnowszej) => {
          const r = zZaplacona(rodzaj, wersje, kwotaGr, recznaNajnowszej).map((v, i, all) =>
            i < all.length - 1 ? { ...v, reczna: reczne[i] ?? false } : v,
          );
          const pozycje: PozycjaZeSkrotem[] = [{ ok: false, rodzaj, termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' }];
          const wynik = niezaplacone({ grupy: grupy(rodzaj), rozliczenia: r, pozycje, profil: profil() }).filter((p) => p.rodzaj === rodzaj);
          expect(wynik, JSON.stringify({ wersje, reczne, recznaNajnowszej })).toEqual(
            recznaNajnowszej ? [] : [{ rodzaj, kwotaGr: null, poZaplacie: true }],
          );
        },
      ),
      opcje(),
    );
  });

  it('D32: brak w szkicu i najnowsza zapłacona wersja wyliczona przez moduł: dokładnie przypomnienie bez kwoty, oznaczone jako po zapłacie', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RODZAJE), wersjeArb, fc.integer({ min: 1, max: 300_000 }), (rodzaj, wersje, kwotaGr) => {
        const r = zZaplacona(rodzaj, wersje, kwotaGr, false);
        const pozycje: PozycjaZeSkrotem[] = [{ ok: false, rodzaj, termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' }];
        const wynik = niezaplacone({ grupy: grupy(rodzaj), rozliczenia: r, pozycje, profil: profil() }).filter((p) => p.rodzaj === rodzaj);
        expect(wynik, JSON.stringify(wersje)).toEqual([{ rodzaj, kwotaGr: null, poZaplacie: true }]);
      }),
      opcje(),
    );
  });

  it('D32: brak w szkicu i najnowsza zapłacona to zapłata spoza wyliczenia: cisza', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RODZAJE), wersjeArb, fc.integer({ min: 1, max: 300_000 }), (rodzaj, wersje, kwotaGr) => {
        const r = zZaplacona(rodzaj, wersje, kwotaGr, true);
        const pozycje: PozycjaZeSkrotem[] = [{ ok: false, rodzaj, termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' }];
        const wynik = niezaplacone({ grupy: grupy(rodzaj), rozliczenia: r, pozycje, profil: profil() }).filter((p) => p.rodzaj === rodzaj);
        expect(wynik, JSON.stringify(wersje)).toEqual([]);
      }),
      opcje(),
    );
  });
});

describe('D64 (FZ-030): zapłata 0 zł i VAT 0 zł z przyjętym JPK_V7M', () => {
  const w = (rodzaj: Rodzaj, kwotaGr: number, status: 'zaplacone' | 'zatwierdzone') =>
    rozliczenia(rodzaj, [{ kwotaGr, zaplacona: status === 'zaplacone', skrot: 'a' }]);

  it('wersja zapłacona z kwotą 0 zł przy miesiącu bez kwot to cisza, nie „Bez oznaczonej zapłaty”', () => {
    fc.assert(
      fc.property(fc.constantFrom(...RODZAJE), (rodzaj) => {
        const grupy: Parameters<typeof niezaplacone>[0]['grupy'] = rodzaj === 'ryczalt' ? ['ryczalt'] : ['zus'];
        expect(niezaplacone({ grupy, rozliczenia: w(rodzaj, 0, 'zaplacone'), pozycje: null, profil: profil() }).filter((p) => p.rodzaj === rodzaj)).toEqual([]);
        expect(niezaplacone({ grupy, rozliczenia: w(rodzaj, 0, 'zatwierdzone'), pozycje: null, profil: profil() }).filter((p) => p.rodzaj === rodzaj)).toEqual([{ rodzaj, kwotaGr: null }]);
      }),
      opcje(),
    );
  });

  it('VAT 0 zł z przyjętym JPK_V7M w miesiącu bez kwot to cisza; bez przyjęcia przypomnienie bez kwoty', () => {
    const r: Rozliczenie[] = w('ryczalt', 0, 'zatwierdzone').map((v) => ({ ...v, rodzaj: 'vat' }));
    expect(niezaplacone({ grupy: ['vat'], rozliczenia: r, pozycje: null, profil: profil(), jpkPrzyjete: true })).toEqual([]);
    expect(niezaplacone({ grupy: ['vat'], rozliczenia: r, pozycje: null, profil: profil(), jpkPrzyjete: false })).toEqual([{ rodzaj: 'vat', kwotaGr: null }]);
  });
});

/**
 * Z-112: w miesiącu, który prowadzi biuro, o składce rozstrzyga ostatnia wysłana kwota biura. Dla dowolnych wersji
 * modułu, zapłat i kwot biura: kwoty w treści nie ma, niezapłacona składka nie znika po cichu, a o zapłacie podatku
 * i VAT przypomnienie nie pisze, bo klient nie ma gdzie jej oznaczyć.
 */
describe('Z-112: przypomnienie w miesiącu, który prowadzi biuro', () => {
  const GRUPY = ['ryczalt', 'zus', 'vat'] as const;
  const SKLADKI = ['zus_spoleczne', 'zdrowotna'] as const;
  const termin = terminDla({ rodzaj: 'zus', rok: 2026, miesiac: 10 })!;
  const kwotaBiuraArb = fc.option(fc.record({ kwota_gr: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 300_000 })), zaplacona: fc.boolean() }), { nil: null });
  const modulArb = fc.array(fc.record({ kwotaGr: fc.integer({ min: 0, max: 300_000 }), zaplacona: fc.boolean(), reczna: fc.boolean() }), { maxLength: 3 });
  const wersjeModulu = (rodzaj: Rozliczenie['rodzaj'], wersje: { kwotaGr: number; zaplacona: boolean; reczna: boolean }[]) =>
    rozliczenia('zdrowotna', wersje.map((v) => ({ ...v, skrot: 'a' }))).map((r, i) => ({ ...r, rodzaj, reczna: wersje[i].reczna }));

  it('bez kwot, z każdą niezapłaconą składką i bez słów o zapłacie podatku i VAT', () => {
    fc.assert(
      fc.property(kwotaBiuraArb, kwotaBiuraArb, modulArb, modulArb, modulArb, modulArb, (spoleczne, zdrowotna, mSpoleczne, mZdrowotna, mRyczalt, mVat) => {
        const biura = { zus_spoleczne: spoleczne, zdrowotna };
        const modulu = { zus_spoleczne: mSpoleczne, zdrowotna: mZdrowotna };
        const wyslane = SKLADKI.flatMap((rodzaj) => {
          const k = biura[rodzaj];
          return k ? [{ rodzaj, kwota_gr: k.kwota_gr, zaplacono_o: k.zaplacona ? '2026-11-12T10:00:00Z' : null }] : [];
        });
        const pozycje = niezaplacone({
          grupy: GRUPY,
          rozliczenia: [...wersjeModulu('zus_spoleczne', mSpoleczne), ...wersjeModulu('zdrowotna', mZdrowotna), ...wersjeModulu('ryczalt', mRyczalt), ...wersjeModulu('vat', mVat)],
          pozycje: null,
          profil: profil(),
          biuro: { wyslane },
        });
        expect(pozycje.every((p) => p.kwotaGr === null)).toBe(true);
        for (const p of pozycje) if (p.rodzaj === 'ryczalt' || p.rodzaj === 'vat') expect(p.zdanie).toBe('biuro');
        for (const rodzaj of SKLADKI) {
          const k = biura[rodzaj];
          const wynik = pozycje.filter((p) => p.rodzaj === rodzaj);
          const recznieGr = Math.max(0, ...modulu[rodzaj].filter((v) => v.reczna && v.zaplacona).map((v) => v.kwotaGr));
          if (k) expect(wynik).toEqual(k.zaplacona || k.kwota_gr <= recznieGr ? [] : [{ rodzaj, kwotaGr: null }]);
          else if (!modulu[rodzaj].some((v) => v.reczna && v.zaplacona)) expect(wynik).toMatchObject([{ rodzaj, kwotaGr: null, zdanie: 'biuro' }]);
        }
        const { tresc } = trescTerminu({ miesiac: '2026-10', termin, dni: 5, pozycje });
        expect(tresc).not.toMatch(/\d\s*zł/);
        if (pozycje.length > 0) expect(tresc.includes('oznaczon')).toBe(pozycje.some((p) => !p.zdanie));
      }),
      opcje(),
    );
  });
});
