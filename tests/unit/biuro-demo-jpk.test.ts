import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import { parseJpkV7mXml, type PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { FIRMY_DEMO, NR_KLIENTA, NR_SPOLKI_JPK } from '@/scripts/demo/biuro-demo-dane';
import { dokumentyFirmy } from '@/scripts/demo/biuro-demo-dokumenty';
import { przygotujPlikiJpk, type SciezkiJpk } from '@/scripts/demo/biuro-demo-jpk';

/** Z-038: pliki JPK_V7M biura demo bez bazy. Ocena względem faktur z bazy: tests/rls-biuro-demo-pytania.test.ts. */

const katalog = mkdtempSync(path.join(tmpdir(), 'biuro-demo-jpk-'));
afterAll(() => rmSync(katalog, { recursive: true, force: true }));
const zapiszPlikiJpk = async (sciezki: SciezkiJpk, miesiac: string) => (await przygotujPlikiJpk(sciezki, miesiac, 'test'))();
const sciezka = (nazwa: string) => path.join(katalog, nazwa);

async function odczytaj(plik: string): Promise<PlikJpkV7m> {
  const xml = readFileSync(plik, 'utf8');
  expect(await validateJpkV7m(xml)).toEqual({ valid: true, errors: [] });
  const wynik = parseJpkV7mXml(xml);
  if (!wynik.ok) throw new Error(wynik.komunikat);
  return wynik.plik;
}

const numery = (plik: PlikJpkV7m) => [...plik.sprzedaz, ...plik.zakupy].map((x) => (x.oznaczenie.rodzaj === 'numer' ? x.oznaczenie.numer : x.oznaczenie.rodzaj));

// Cztery przebiegi oficjalnego schematu MF na miesiąc.
describe('pliki JPK_V7M biura demo', { timeout: 30_000 }, () => {
  // Kwiecień to najwcześniejszy miesiąc, który przyjmuje --miesiac.
  it.each(['2026-11', '2026-04'])('%s: spółka bez jednej faktury sprzedaży, działalność z każdą fakturą', async (miesiac) => {
    const [spolka, klient] = [sciezka(`spolka-${miesiac}.xml`), sciezka(`klient-${miesiac}.xml`)];
    expect(await zapiszPlikiJpk({ spolka, klient }, miesiac)).toEqual([spolka, klient]);
    for (const [plik, nr, brakuje] of [[spolka, NR_SPOLKI_JPK, 1], [klient, NR_KLIENTA, 0]] as const) {
      const jpk = await odczytaj(plik);
      const faktury = dokumentyFirmy(nr, miesiac, 'test').faktury.filter((f) => f.issue_date.startsWith(miesiac));
      expect(jpk.naglowek).toMatchObject({ nip: FIRMY_DEMO[nr]!.nip, rok: 2026, miesiac: Number(miesiac.slice(5)) });
      const wPliku = new Set(numery(jpk));
      const poza = faktury.filter((f) => !wPliku.has(f.ksef_number));
      expect(poza.map((f) => f.direction)).toEqual(Array(brakuje).fill('outgoing'));
      expect(numery(jpk)).toHaveLength(faktury.length - brakuje);
    }
  });

  it('ta sama ścieżka dla obu plików: odmowa, zanim cokolwiek powstanie', async () => {
    const plik = sciezka('jeden.xml');
    await expect(zapiszPlikiJpk({ spolka: plik, klient: `${katalog}/./jeden.xml` }, '2026-11')).rejects.toThrow('ten sam plik');
    expect(readdirSync(katalog)).not.toContain('jeden.xml');
  });

  it('bez ścieżek nie zapisuje niczego, a zły folder to błąd jeszcze przed zapisem', async () => {
    const przed = readdirSync(katalog);
    expect(await zapiszPlikiJpk({}, '2026-11')).toEqual([]);
    expect(readdirSync(katalog)).toEqual(przed);
    await expect(przygotujPlikiJpk({ klient: sciezka('nie-ma/klient.xml') }, '2026-11', 'test')).rejects.toThrow('ENOENT');
  });
});
