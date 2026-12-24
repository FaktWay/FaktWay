/**
 * Znacznik przy ikonie filtra w aplikacji (Z-062, usterki AN8 i AN1 z
 * docs/mobile/OBCHOD-ANDROID-2026-12-22.md): ikona wyglądała tak samo z
 * filtrem i bez niego, więc klient brał część listy za całość.
 */
import { describe, expect, it } from 'vitest';

import { filtryListy, znacznikWPasku } from '../../mobile/src/lib/filtry';

describe('filtryListy: liczba przy ikonie filtra i napis dla czytnika ekranu', () => {
  it('bez włączonych filtrów nie ma znacznika, a napis to „Filtry”', () => {
    expect(filtryListy([])).toEqual({ ile: 0, znacznik: null, napis: 'Filtry' });
    expect(filtryListy([false, false, false])).toEqual({ ile: 0, znacznik: null, napis: 'Filtry' });
  });

  it('jeden i trzy włączone filtry: znacznik z liczbą i napis z odmianą', () => {
    expect(filtryListy([false, true, false])).toEqual({ ile: 1, znacznik: '1', napis: 'Filtry, 1 włączony' });
    expect(filtryListy([true, true, true])).toEqual({ ile: 3, znacznik: '3', napis: 'Filtry, 3 włączone' });
  });

  it('dwa z trzech liczą się bez względu na kolejność, a pięć ma trzecią formę odmiany', () => {
    expect(filtryListy([true, false, true]).napis).toBe('Filtry, 2 włączone');
    expect(filtryListy([true, true, true, true, true]).napis).toBe('Filtry, 5 włączonych');
  });
});

describe('znacznikWPasku: gdzie system rysuje znacznik', () => {
  it('Android zawsze, iPhone od iOS 26 (react-native-screens pomija go na starszych)', () => {
    expect(znacznikWPasku('android', 28)).toBe(true);
    expect(znacznikWPasku('ios', '27.2')).toBe(true);
    expect(znacznikWPasku('ios', '26.0')).toBe(true);
    expect(znacznikWPasku('ios', '18.6.2')).toBe(false);
    expect(znacznikWPasku('ios', '16.4')).toBe(false);
  });
});
