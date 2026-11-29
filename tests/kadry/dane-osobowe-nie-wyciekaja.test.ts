import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  KADRY_KLUCZ_ENV,
  KadryKluczError,
  odszyfrujDaneOsobowe,
  walidujPesel,
  zaszyfrujDaneOsobowe,
  type DaneOsobowe,
} from '@/lib/kadry/dane-osobowe';

/**
 * I-11 (plan kadr i płac, K2): PESEL, adres i rachunek zleceniobiorcy są
 * szyfrowane kluczem aplikacji, wiązane z firmą i osobą (AAD), i nie trafiają
 * do logów, `audit_logs` ani zdarzeń pg-boss.
 */

const KLUCZ = 'k'.repeat(40);
const STARY = 's'.repeat(40);
const env = { [KADRY_KLUCZ_ENV]: KLUCZ };
const wiazanie = { tenantId: '11111111-1111-4111-8111-111111111111', osobaId: '22222222-2222-4222-8222-222222222222' };
const dane: DaneOsobowe = {
  pesel: '44051401359',
  adres: 'ul. Testowa 5/7, 00-001 Warszawa',
  rachunek: 'PL61109010140000071219812874',
};

afterEach(() => vi.restoreAllMocks());

describe('szyfrowanie danych osobowych (I-11)', () => {
  it('szyfrogram nie zawiera jawnych danych, a odszyfrowanie je odtwarza', () => {
    const szyfrogram = zaszyfrujDaneOsobowe(dane, wiazanie, env);
    const surowe = Buffer.from(szyfrogram, 'base64').toString('latin1');
    for (const wartosc of [dane.pesel, dane.adres, dane.rachunek]) {
      expect(szyfrogram).not.toContain(String(wartosc));
      expect(surowe).not.toContain(String(wartosc));
    }
    expect(odszyfrujDaneOsobowe(szyfrogram, wiazanie, env)).toEqual(dane);
  });

  it('dwa szyfrowania tych samych danych dają różne szyfrogramy (losowa sól i IV)', () => {
    expect(zaszyfrujDaneOsobowe(dane, wiazanie, env)).not.toBe(zaszyfrujDaneOsobowe(dane, wiazanie, env));
  });

  it('szyfrogram przeniesiony do innej osoby albo firmy się nie odszyfruje (AAD)', () => {
    const szyfrogram = zaszyfrujDaneOsobowe(dane, wiazanie, env);
    expect(() => odszyfrujDaneOsobowe(szyfrogram, { ...wiazanie, osobaId: '33333333-3333-4333-8333-333333333333' }, env)).toThrow();
    expect(() => odszyfrujDaneOsobowe(szyfrogram, { ...wiazanie, tenantId: '33333333-3333-4333-8333-333333333333' }, env)).toThrow();
  });

  it('uszkodzony szyfrogram nie daje danych', () => {
    const blob = Buffer.from(zaszyfrujDaneOsobowe(dane, wiazanie, env), 'base64');
    blob[blob.length - 1] ^= 0xff;
    expect(() => odszyfrujDaneOsobowe(blob.toString('base64'), wiazanie, env)).toThrow();
    expect(() => odszyfrujDaneOsobowe('nie-szyfrogram', wiazanie, env)).toThrow();
  });

  it('brak klucza albo za krótki klucz: odmowa z nazwą zmiennej, bez zapisu jawnych danych', () => {
    for (const zle of [{}, { [KADRY_KLUCZ_ENV]: 'krotki' }]) {
      expect(() => zaszyfrujDaneOsobowe(dane, wiazanie, zle)).toThrow(KadryKluczError);
      expect(() => zaszyfrujDaneOsobowe(dane, wiazanie, zle)).toThrow(KADRY_KLUCZ_ENV);
    }
  });

  it('rotacja: stary klucz w *_PREVIOUS odczytuje stare zapisy, nowe idą nowym kluczem', () => {
    const stary = zaszyfrujDaneOsobowe(dane, wiazanie, { [KADRY_KLUCZ_ENV]: STARY });
    const po = { [KADRY_KLUCZ_ENV]: KLUCZ, [`${KADRY_KLUCZ_ENV}_PREVIOUS`]: STARY };
    expect(odszyfrujDaneOsobowe(stary, wiazanie, po)).toEqual(dane);
    expect(() => odszyfrujDaneOsobowe(stary, wiazanie, env)).toThrow();
  });

  it('PESEL: poprawna suma kontrolna przechodzi, błędna i zła długość nie', () => {
    expect(walidujPesel('44051401359')).toBe(true);
    expect(walidujPesel('44051401358')).toBe(false);
    expect(walidujPesel('4405140135')).toBe(false);
    expect(walidujPesel('4405140135a')).toBe(false);
  });

  it('kod obszaru nie loguje, nie zapisuje do audit_logs ani nie wysyła zdarzeń pg-boss', () => {
    const katalog = join(process.cwd(), 'lib', 'kadry');
    const pliki = readdirSync(katalog).filter((p) => p.endsWith('.ts'));
    expect(pliki).toContain('dane-osobowe.ts');
    for (const plik of pliki) {
      const kod = readFileSync(join(katalog, plik), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(kod, `${plik}: console`).not.toMatch(/\bconsole\./);
      expect(kod, `${plik}: audit z aplikacji (audyt robi wyzwalacz bazy)`).not.toMatch(/logAudit/);
      expect(kod, `${plik}: pg-boss`).not.toMatch(/lib\/jobs|pg-boss/);
    }
  });
});
