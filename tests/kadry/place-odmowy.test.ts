import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ flag: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', async (orig) => ({
  ...(await orig<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: mocks.flag,
}));

import { PARAMETRY_PLAC } from '@/lib/kadry/place/parametry';
import { policzPozycje } from '@/lib/kadry/place/silnik';
import { policzPozycjeZaWylacznikiem } from '@/lib/kadry/place/za-wylacznikiem';
import { REJESTR_PLAC_PODPISANY, wejsciePlacy } from './pomocnicze-place';

/**
 * K10: I-4 (brak stawek w kodzie), I-9 (fail-closed z wyjściem), I-15 (bez
 * porad), I-17 (wyłącznik) dla listy płac.
 */
beforeEach(() => vi.clearAllMocks());

const DOKUMENT = /Lista płac/;
const ZAKAZANE = /zapłać|zaplac|wybierz umow|zalecamy|radzimy|opłaca się|oplaca sie|—|–/i;

const PRZYPADKI: Array<[string, ReturnType<typeof wejsciePlacy>]> = [
  ['brak_oswiadczenia_o_kosztach', wejsciePlacy({ koszty: null })],
  ['brak_informacji_podatkowej', wejsciePlacy({ pit2Zlozony: null })],
  ['brak_ulgi_dla_mlodych', wejsciePlacy({ ulgaDlaMlodych: null })],
  ['brak_stopy_wypadkowej', wejsciePlacy({ stopaWypadkowaPb: null })],
  ['nieprawidlowe_dane', wejsciePlacy({ wynagrodzenieGr: 0 })],
  ['nieprawidlowe_dane', wejsciePlacy({ wynagrodzenieGr: 1.5 })],
  ['nieprawidlowe_dane', wejsciePlacy({ okres: '2026-13' })],
  ['ponizej_minimalnej', wejsciePlacy({ wynagrodzenieGr: 400_000 })],
  ['niepelny_miesiac', wejsciePlacy({ umowaOd: '2026-06-02' })],
  ['przelom_roku', wejsciePlacy({ okres: '2026-12', dataWyplaty: '2027-01-10' })],
  ['limit_ulgi_dla_mlodych', wejsciePlacy({ ulgaDlaMlodych: true, dotychczas: { podstawaLimituSpolecznychGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 8_500_000 } })],
  ['brak_roku', wejsciePlacy({ okres: '2031-01', dataWyplaty: '2031-02-10' })],
];

describe('fail-closed z wyjściem dla listy płac (I-9, I-15)', () => {
  it.each(PRZYPADKI)('%s: odmowa z nazwą dokumentu, wyjściem dla klienta i ścieżką operatora', (powod, w) => {
    const wynik = policzPozycje(w, REJESTR_PLAC_PODPISANY);
    expect(wynik.ok).toBe(false);
    if (wynik.ok) return;
    expect(wynik.odmowa.powod).toBe(powod);
    expect(wynik.odmowa.komunikat).toMatch(DOKUMENT);
    expect(wynik.odmowa.komunikat.length).toBeGreaterThan(60);
    expect(wynik.odmowa.komunikat).not.toMatch(/\d|%/);
    expect(wynik.odmowa.komunikat).not.toMatch(ZAKAZANE);
    expect(wynik.odmowa.operator).toMatch(/lib\/kadry|PR|runbook|księgow|kartotece/i);
    expect(wynik.odmowa.operator).not.toMatch(/—|–/);
  });

  it('rejestr produkcyjny bez podpisu księgowej nigdy nie liczy', () => {
    const wynik = policzPozycje(wejsciePlacy());
    expect(wynik.ok).toBe(false);
    if (!wynik.ok) {
      expect(wynik.odmowa.powod).toBe('niesprawdzone');
      expect(wynik.odmowa.operator).toMatch(/sprawdzila/);
    }
  });

  it('wszystkie sekcje rejestru produkcyjnego mają sprawdzila równe null (fail-closed)', () => {
    for (const rok of Object.values(PARAMETRY_PLAC)) {
      for (const sekcja of [rok.placa, rok.skladki, rok.podatek, rok.potracenia]) expect(sekcja.sprawdzila).toBeNull();
    }
  });

  it('kwota wolna w rejestrze produkcyjnym jest pusta, bo wartość wpisuje księgowa', () => {
    expect(PARAMETRY_PLAC[2026].potracenia.liczby.kwotaWolna.wartosc).toBeNull();
  });
});

describe('lista płac za wyłącznikiem kadry (I-17)', () => {
  it.each([false, null, undefined, 'tak'])('flaga %s: odmowa kadry_wylaczone, bez kwot', async (wartosc) => {
    mocks.flag.mockResolvedValue(wartosc);
    const w = await policzPozycjeZaWylacznikiem(wejsciePlacy(), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.odmowa.powod).toBe('kadry_wylaczone');
      expect(JSON.stringify(w)).not.toMatch(/Gr"/);
    }
  });

  it('błąd odczytu flagi to odmowa, nie liczenie', async () => {
    mocks.flag.mockRejectedValue(new Error('baza'));
    const w = await policzPozycjeZaWylacznikiem(wejsciePlacy(), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(false);
  });

  it('włączona flaga: lista się liczy', async () => {
    mocks.flag.mockResolvedValue(true);
    const w = await policzPozycjeZaWylacznikiem(wejsciePlacy(), REJESTR_PLAC_PODPISANY);
    expect(w.ok).toBe(true);
  });
});

describe('brak stawek w kodzie listy płac (I-4)', () => {
  const KATALOG = join(process.cwd(), 'lib/kadry/place');
  const DOZWOLONE = new Set(['0', '1', '2', '100', '10000']);
  const bezKomentarzy = (z: string) => z.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const pliki = readdirSync(KATALOG).filter((p) => p.endsWith('.ts'));

  it('katalog silnika ma pliki', () => {
    expect(pliki.length).toBeGreaterThan(3);
  });

  it.each(pliki)('%s: tylko dozwolone literały liczbowe', (plik) => {
    const kod = bezKomentarzy(readFileSync(join(KATALOG, plik), 'utf8')).replace(/(\d)_(?=\d)/g, '$1');
    const liczby = kod.replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, ' ').match(/\d[\d_]*(?:\.\d+)?/g) ?? [];
    expect(liczby.filter((l) => !DOZWOLONE.has(l)), plik).toEqual([]);
  });

  it('teksty w silniku nie zawierają cyfr ani znaku procentu', () => {
    for (const plik of pliki) {
      const teksty = bezKomentarzy(readFileSync(join(KATALOG, plik), 'utf8')).match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? [];
      for (const t of teksty) {
        if (/^'\d{4}-\d{2}-\d{2}'$/.test(t)) continue;
        expect(t, `${plik}: ${t}`).not.toMatch(/\d|%/);
      }
    }
  });
});
