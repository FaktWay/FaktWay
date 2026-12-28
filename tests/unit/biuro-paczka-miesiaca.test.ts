import { describe, expect, it } from 'vitest';

import { czegoBrakuje } from '@/app/(dashboard)/biuro/klienci/_components/braki';
import { klienciPaczki, kluczPliku, nazwaPliku } from '@/lib/biuro/paczka-miesiaca';
import { NIEZNANY, type StanNaLiscie } from '@/lib/biuro/stan-miesiaca';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { isOfficePackageFileKey, isTenantStoragePath } from '@/lib/storage/tenant-path';

/** Paczka miesiąca biura (Z-181): kto do niej wchodzi i gdzie leży plik. Dostęp i odmowy bazy: `tests/rls-biuro-paczka.test.ts`. */

const PACZKA = '00298298-0000-4000-8000-000000000001';
const BIURO = '00298298-0000-4000-8000-0000000000b1';
const firma = (n: number) => `00298298-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

describe('kto wchodzi do paczki', () => {
  const wiersz = (n: number, zmiany: Partial<BiuroStanMiesiacaRow> = {}) => ({
    tenant_id: firma(n), nazwa: `Firma Testowa ${n}`, nip: '1234567890', rodzaj: 'dzialalnosc', ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, ...zmiany,
  }) as BiuroStanMiesiacaRow;
  const etapy = { dokumenty: 'zrobione', pytania: 'zrobione', przeglad: 'zrobione', zatwierdzenie: 'zrobione', kwoty: 'otwarte' } as const;
  const { zatwierdzenie: _z, kwoty: _k, ...etapySpolki } = etapy;
  const stan = (zmiany: Partial<StanNaLiscie>): StanNaLiscie => ({ ...NIEZNANY, stan: 'do_wyslania', zatwierdzony: true, komplet: false, etapy, ...zmiany });

  it.each<[string, BiuroStanMiesiacaRow, StanNaLiscie | null, boolean]>([
    ['zatwierdzona działalność', wiersz(1), stan({}), true],
    ['zatwierdzona i wysłana', wiersz(1), stan({ stan: 'zatwierdzony' }), true],
    ['zatwierdzona, a potem doszło pytanie', wiersz(1), stan({ stan: 'czeka', pytania: 1 }), true],
    ['do ponownego zatwierdzenia', wiersz(1), stan({ stan: 'do_ponownego', powod: 'Doszedł koszt.', etapy: { ...etapy, zatwierdzenie: 'otwarte' } }), false],
    ['z otwartym pytaniem przed zatwierdzeniem', wiersz(1), stan({ stan: 'czeka', pytania: 2, zatwierdzony: false, etapy: { ...etapy, zatwierdzenie: 'otwarte' } }), false],
    ['gotowa, ale niezatwierdzona', wiersz(1), stan({ stan: 'gotowy', zatwierdzony: false, etapy: { ...etapy, zatwierdzenie: 'otwarte' } }), false],
    ['spółka z kompletem', wiersz(1, { rodzaj: 'spolka' }), stan({ stan: 'gotowy', zatwierdzony: false, komplet: true, etapy: etapySpolki }), true],
    ['spółka bez kompletu', wiersz(1, { rodzaj: 'spolka' }), stan({ stan: 'brak_dokumentow', zatwierdzony: false, etapy: { ...etapySpolki, dokumenty: 'otwarte' } }), false],
    ['stanu nie udało się sprawdzić', wiersz(1), NIEZNANY, false],
    ['firma bez policzonego stanu', wiersz(1), null, false],
  ])('%s', (_opis, w, s, wchodzi) => {
    const [k] = klienciPaczki([w], s === null ? {} : { [w.tenant_id]: s }, czegoBrakuje);
    // Pominięty ma słowo w słowo to zdanie, które stoi przy nim na liście.
    expect(k).toEqual({ tenant_id: w.tenant_id, powod: wchodzi ? null : czegoBrakuje(w, s ?? NIEZNANY) });
    expect(wchodzi || k!.powod!.length > 10).toBe(true);
  });
});

describe('klucz pliku paczki', () => {
  it('leży w katalogu biura i zlecenia, a zwykłą drogą nie otworzy go żadna firma', () => {
    const klucz = kluczPliku(BIURO, PACZKA, nazwaPliku('2026-11', 1));
    expect(klucz).toBe(`biura/${BIURO}/paczki/${PACZKA}/Paczka_2026-11.zip`);
    expect(nazwaPliku('2026-11', 2)).toBe('Paczka_2026-11_2.zip');
    expect(isOfficePackageFileKey(klucz, PACZKA)).toBe(true);
    expect(isOfficePackageFileKey(klucz, BIURO)).toBe(false);
    expect([firma(1), BIURO].some((id) => isTenantStoragePath(klucz, id))).toBe(false);
  });

  it.each([
    `biura/${BIURO}/logo/${PACZKA}.png`,
    `biura/${BIURO}/paczki/${PACZKA}/../x.zip`,
    `biura/${BIURO}/paczki/${PACZKA}/dalej/x.zip`,
    `biura/${BIURO}/paczki/${PACZKA}/`,
    `biura/x/paczki/${PACZKA}/x.zip`,
    `exports/${BIURO}/paczki/${PACZKA}/x.zip`,
  ])('odmowa: %s', (klucz) => expect(isOfficePackageFileKey(klucz, PACZKA)).toBe(false));
});
