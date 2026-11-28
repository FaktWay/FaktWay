import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ flag: vi.fn() }));
vi.mock('@/lib/feature-flags/global-flags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/feature-flags/global-flags')>()),
  getGlobalFlagForExecution: m.flag,
}));

import { GLOBAL_FLAGS } from '@/lib/feature-flags/global-flags';
import {
  cenaZKatalogu,
  FLAGA_PODPOWIEDZI_DOKUMENTOW,
  notaKodowKorekty,
  stawkaZKatalogu,
} from '@/lib/produkty/podpowiedz-dokumenty';
import { podpowiedziDokumentowDostepne } from '@/lib/produkty/podpowiedz-wylacznik';
import type { ProductSuggestion } from '@/lib/produkty/model';

/**
 * Plan kompletnej aplikacji, krok 2.6: podpowiedź produktów z katalogu w
 * zaliczce, korekcie i proformie. Reguły wstawiania (stawka, cena, kody) i
 * wyłącznik `catalogHintsDocumentsEnabled` (domyślnie wyłączony).
 */

const P: ProductSuggestion = {
  id: 'p1', name: 'Szkolenie', unit: 'godz.', priceNet: 100, priceGross: 123, vatRate: '23', pkwiuCode: null, gtuCode: null,
};
const WSZYSTKIE = ['23', '8', '5', '0', 'zw', 'oo', 'np'] as const;

describe('stawkaZKatalogu', () => {
  it('stawka dozwolona w dokumencie jest wstawiana bez uwagi', () => {
    expect(stawkaZKatalogu(P, WSZYSTKIE, false)).toEqual({ rate: '23', note: null });
  });
  it('produkt bez stawki zostawia stawkę pozycji', () => {
    expect(stawkaZKatalogu({ ...P, vatRate: null }, WSZYSTKIE, false)).toEqual({ rate: null, note: null });
  });
  it('stawka spoza listy dokumentu nie jest wstawiana i klient widzi dlaczego', () => {
    const r = stawkaZKatalogu({ ...P, vatRate: 'np_ii' }, WSZYSTKIE, false);
    expect(r.rate).toBeNull();
    expect(r.note).toContain('np. II');
    expect(r.note).toContain('bez zmian');
  });
  it('firma zwolniona z VAT: stawka z podatkiem nie zastępuje stawki pozycji, z uwagą', () => {
    for (const rate of ['23', '8', '5'] as const) {
      const r = stawkaZKatalogu({ ...P, vatRate: rate }, WSZYSTKIE, true);
      expect(r.rate).toBeNull();
      expect(r.note).toContain('zwolnienie z VAT');
    }
  });
  it('firma zwolniona z VAT: stawka bez podatku z katalogu jest wstawiana', () => {
    expect(stawkaZKatalogu({ ...P, vatRate: 'zw' }, WSZYSTKIE, true)).toEqual({ rate: 'zw', note: null });
  });
});

describe('cenaZKatalogu', () => {
  it('faktura w cenach netto: cena netto produktu', () => {
    expect(cenaZKatalogu(P, false)).toEqual({ value: 100, note: null });
  });
  it('cena netto bez ceny w katalogu: brak, bez uwagi', () => {
    expect(cenaZKatalogu({ ...P, priceNet: null }, false)).toEqual({ value: null, note: null });
  });
  it('faktura w cenach brutto: cena brutto produktu', () => {
    expect(cenaZKatalogu(P, true)).toEqual({ value: 123, note: null });
  });
  it('faktura w cenach brutto, produkt bez ceny brutto: brak (nie cena netto) i uwaga', () => {
    const r = cenaZKatalogu({ ...P, priceGross: null }, true);
    expect(r.value).toBeNull();
    expect(r.note).toContain('brutto');
  });
});

describe('notaKodowKorekty', () => {
  it('produkt bez kodów: bez uwagi', () => {
    expect(notaKodowKorekty(P)).toBeNull();
  });
  it('produkt z GTU albo PKWiU: uwaga, że korekta bierze kody z faktury korygowanej, z kodami', () => {
    const n = notaKodowKorekty({ ...P, pkwiuCode: '85.59.13.0', gtuCode: 'GTU_12' });
    expect(n).toContain('85.59.13.0');
    expect(n).toContain('GTU_12');
    expect(n).toContain('faktury korygowanej');
  });
});

describe('wyłącznik podpowiedzi w dokumentach', () => {
  beforeEach(() => { m.flag.mockReset(); });
  it('flaga jest znana i nazywa się catalogHintsDocumentsEnabled', () => {
    expect(FLAGA_PODPOWIEDZI_DOKUMENTOW).toBe('catalogHintsDocumentsEnabled');
    expect(GLOBAL_FLAGS).toContain('catalogHintsDocumentsEnabled');
  });
  it('włączony: tak', async () => {
    m.flag.mockResolvedValue(true);
    await expect(podpowiedziDokumentowDostepne()).resolves.toBe(true);
    expect(m.flag).toHaveBeenCalledWith('catalogHintsDocumentsEnabled');
  });
  it('wyłączony: nie', async () => {
    m.flag.mockResolvedValue(false);
    await expect(podpowiedziDokumentowDostepne()).resolves.toBe(false);
  });
  it('błąd odczytu: nie (nie wiem to nie tak)', async () => {
    m.flag.mockImplementation(() => Promise.reject(new Error('baza')));
    await expect(podpowiedziDokumentowDostepne()).resolves.toBe(false);
  });
});
