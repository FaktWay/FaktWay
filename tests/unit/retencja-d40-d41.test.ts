import { describe, expect, it, vi } from 'vitest';

import {
  DNI_UPRZEDZENIA,
  granicaUprzedzenia,
  terminUsunieciaFaktury,
} from '@/lib/retention/terminy';
import { wstepnyFiltr } from '@/lib/retention/warunki-d40';
import {
  kluczPaczki,
  trescUprzedzenia,
  wyslijUprzedzenia,
  type FakturaDoUprzedzenia,
  type UprzedzeniaDeps,
} from '@/lib/retention/uprzedzenia';

/**
 * O3, decyzje D40 i D41 (plan kompletnej aplikacji; żelazny filtr, obszar `retencja`, R1).
 * D40: faktura klienta jest usuwana najwcześniej 10 lat od KOŃCA roku wystawienia
 * (art. 112aa ustawy o VAT: KSeF liczy 10 lat od końca roku) i dopiero 90 dni po mailu
 * z linkiem do eksportu. D41: faktura-wzór aktywnego cyklu nie znika, dopóki cykl nie
 * ma własnej kopii danych (migracja 00239); bez kopii usunięcie czeka.
 */

const DZIEN = 86_400_000;
const TERAZ = new Date('2034-11-20T03:00:00.000Z');

describe('D40: termin usunięcia liczony od końca roku wystawienia', () => {
  it('faktura z 2026-03-15: usunięcie od północy 1 stycznia 2037 w Polsce', () => {
    expect(terminUsunieciaFaktury('2026-03-15')).toBe('2036-12-31T23:00:00.000Z');
  });

  it('faktura z 31 grudnia i z 1 stycznia mają ten sam koniec roku', () => {
    expect(terminUsunieciaFaktury('2026-12-31')).toBe(terminUsunieciaFaktury('2026-01-01'));
  });

  it('każdy dzień 2020-2060: termin po końcu dnia 31 grudnia roku wystawienia plus 10 lat i przed 2 stycznia', () => {
    const bledy: string[] = [];
    for (let rok = 2020; rok <= 2060; rok++) {
      for (const dzien of [`${rok}-01-01`, `${rok}-02-29`.replace('02-29', '02-28'), `${rok}-06-30`, `${rok}-12-31`]) {
        const t = Date.parse(terminUsunieciaFaktury(dzien));
        // 31 grudnia 23:59:59.999 w Polsce to najpóźniej 22:59:59.999 UTC (CEST nie dotyczy grudnia).
        if (!(t > Date.UTC(rok + 10, 11, 31, 22, 59, 59, 999))) bledy.push(`${dzien}: za wcześnie`);
        if (!(t <= Date.UTC(rok + 10, 11, 31, 23, 0, 0, 0))) bledy.push(`${dzien}: za późno`);
      }
    }
    expect(bledy).toEqual([]);
  });

  it.each(['2026-02-30', '', '2026-1-01'])('odrzuca niepoprawną datę „%s”', (d) => {
    expect(() => terminUsunieciaFaktury(d)).toThrow(/nieprawidłowa data/);
  });

  it('uprzedzenie 90 dni przed usunięciem', () => {
    expect(DNI_UPRZEDZENIA).toBe(90);
    expect(Date.parse(granicaUprzedzenia(TERAZ)) - TERAZ.getTime()).toBe(90 * DZIEN);
  });
});

const k = (id: string, issue: string | null) => ({ id, issue_date: issue });

describe('wstepnyFiltr: co czeka przed usunięciem (D40 i D41)', () => {
  const baza = { teraz: TERAZ, uprzedzenia: new Map<string, string>(), cyklBezKopii: new Set<string>() };
  const stareUprzedzenie = new Map([['a', '2034-08-01T04:00:00.000Z']]); // +90 dni = 30.10.2034, po nim

  it('wyłącznik wyłączony: tylko cykl bez kopii czeka (30 dni), reszta idzie bez zmian', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: false, kandydaci: [k('a', '2024-11-15'), k('b', '2020-01-10')], cyklBezKopii: new Set(['b']) });
    expect(w.dalej).toEqual(['a']);
    expect(w.odroczone).toEqual([{ id: 'b', powod: 'cykl', termin: new Date(TERAZ.getTime() + 30 * DZIEN).toISOString() }]);
  });

  it('wyłącznik włączony: faktura z 2024 przed końcem roku plus 10 lat czeka do północy 1.01.2035', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: true, kandydaci: [k('a', '2024-11-15')], uprzedzenia: stareUprzedzenie });
    expect(w.dalej).toEqual([]);
    expect(w.odroczone).toEqual([{ id: 'a', powod: 'rok', termin: '2034-12-31T23:00:00.000Z' }]);
  });

  it('wyłącznik włączony: faktura z 2023 po końcu roku, z uprzedzeniem sprzed 90 dni, idzie do usunięcia', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: true, kandydaci: [k('a', '2023-05-05')], uprzedzenia: stareUprzedzenie });
    expect(w).toEqual({ dalej: ['a'], odroczone: [] });
  });

  it('bez uprzedzenia czeka 30 dni, aż zadanie wyśle mail', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: true, kandydaci: [k('a', '2023-05-05')] });
    expect(w.odroczone).toEqual([{ id: 'a', powod: 'uprzedzenie', termin: new Date(TERAZ.getTime() + 30 * DZIEN).toISOString() }]);
  });

  it('uprzedzenie sprzed mniej niż 90 dni: czeka do dnia wysyłki plus 90 dni', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: true, kandydaci: [k('a', '2023-05-05')], uprzedzenia: new Map([['a', '2034-09-01T04:00:00.000Z']]) });
    expect(w.odroczone).toEqual([{ id: 'a', powod: 'uprzedzenie', termin: new Date(Date.parse('2034-09-01T04:00:00.000Z') + 90 * DZIEN).toISOString() }]);
  });

  it('brak daty wystawienia przy włączonym wyłączniku: czeka (nie zgadujemy końca roku)', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: true, kandydaci: [k('a', null)], uprzedzenia: stareUprzedzenie });
    expect(w.dalej).toEqual([]);
    expect(w.odroczone[0]).toMatchObject({ id: 'a', powod: 'rok' });
  });

  it('kilka powodów naraz: bierze najpóźniejszy termin', () => {
    const w = wstepnyFiltr({ ...baza, wlaczone: true, kandydaci: [k('a', '2024-11-15')], cyklBezKopii: new Set(['a']) });
    expect(w.odroczone).toEqual([{ id: 'a', powod: 'rok', termin: '2034-12-31T23:00:00.000Z' }]);
  });
});

const faktura = (id: string, tenantId: string, termin = '2034-12-31T23:00:00.000Z'): FakturaDoUprzedzenia => ({
  id, tenantId, numer: `FV/${id}`, terminUsuniecia: termin,
});

function deps(over: Partial<UprzedzeniaDeps> = {}) {
  const wyslane: Array<{ tenantId: string; klucz: string; ids: string[] }> = [];
  const zapisane: Array<{ klucz: string; ids: string[] }> = [];
  const d: UprzedzeniaDeps = {
    czyWlaczone: async () => true,
    pobierz: async () => [faktura('2', 't1'), faktura('1', 't1'), faktura('3', 't2')],
    wyslij: async (p) => {
      wyslane.push({ tenantId: p.tenantId, klucz: p.klucz, ids: p.faktury.map((f) => f.id) });
      return 'wyslano';
    },
    zapisz: async (p) => {
      zapisane.push({ klucz: p.klucz, ids: p.faktury.map((f) => f.id) });
    },
    ...over,
  };
  return { d, wyslane, zapisane };
}

describe('wyslijUprzedzenia (D40: mail 90 dni przed usunięciem)', () => {
  it('wyłącznik wyłączony: nic nie czyta i nie wysyła', async () => {
    const pobierz = vi.fn();
    const { d, wyslane } = deps({ czyWlaczone: async () => false, pobierz });
    expect(await wyslijUprzedzenia(d, TERAZ)).toMatchObject({ wlaczone: false, wyslane: 0 });
    expect(pobierz).not.toHaveBeenCalled();
    expect(wyslane).toEqual([]);
  });

  it('błąd odczytu wyłącznika przerywa zadanie (nie wiem to nie tak)', async () => {
    const { d } = deps({ czyWlaczone: async () => { throw new Error('baza'); } });
    await expect(wyslijUprzedzenia(d, TERAZ)).rejects.toThrow('baza');
  });

  it('jeden mail na firmę, potem zapis uprzedzenia dla jej faktur; granica to teraz plus 90 dni', async () => {
    const pobierz = vi.fn(async () => [faktura('2', 't1'), faktura('1', 't1'), faktura('3', 't2')]);
    const { d, wyslane, zapisane } = deps({ pobierz });
    const w = await wyslijUprzedzenia(d, TERAZ);
    expect(pobierz).toHaveBeenCalledWith(granicaUprzedzenia(TERAZ));
    expect(wyslane.map((x) => [x.tenantId, x.ids])).toEqual([['t1', ['1', '2']], ['t2', ['3']]]);
    expect(zapisane.map((x) => x.ids)).toEqual([['1', '2'], ['3']]);
    expect(w).toMatchObject({ wlaczone: true, wyslane: 2, bezAdresu: 0 });
  });

  it('klucz paczki nie zależy od kolejności faktur (ponowienie wysyła pod tym samym kluczem dostawcy)', () => {
    expect(kluczPaczki('t1', ['2', '1'])).toBe(kluczPaczki('t1', ['1', '2']));
    expect(kluczPaczki('t1', ['1'])).not.toBe(kluczPaczki('t2', ['1']));
    expect(kluczPaczki('t1', ['1', '2'])).not.toBe(kluczPaczki('t1', ['1']));
  });

  it('firma bez adresu: brak zapisu uprzedzenia (usunięcie czeka), reszta idzie dalej', async () => {
    const { d, zapisane } = deps({ wyslij: async (p) => (p.tenantId === 't1' ? 'brak-adresu' : 'wyslano') });
    const w = await wyslijUprzedzenia(d, TERAZ);
    expect(zapisane.map((x) => x.ids)).toEqual([['3']]);
    expect(w).toMatchObject({ wyslane: 1, bezAdresu: 1 });
  });

  it('błąd wysyłki: zapis nie następuje, wyjątek idzie do ponowienia zadania', async () => {
    const zapisz = vi.fn();
    const { d } = deps({ wyslij: async () => { throw new Error('resend'); }, zapisz });
    await expect(wyslijUprzedzenia(d, TERAZ)).rejects.toThrow('resend');
    expect(zapisz).not.toHaveBeenCalled();
  });

  it('błąd zapisu po wysyłce: wyjątek, a ponowienie wyśle pod tym samym kluczem', async () => {
    const klucze: string[] = [];
    let proba = 0;
    const { d } = deps({
      pobierz: async () => [faktura('1', 't1')],
      wyslij: async (p) => { klucze.push(p.klucz); return 'wyslano'; },
      zapisz: async () => { if (proba++ === 0) throw new Error('zapis'); },
    });
    await expect(wyslijUprzedzenia(d, TERAZ)).rejects.toThrow('zapis');
    await wyslijUprzedzenia(d, TERAZ);
    expect(new Set(klucze).size).toBe(1);
  });
});

describe('trescUprzedzenia', () => {
  const t = trescUprzedzenia({ nazwaFirmy: 'Firma <Test>', liczba: 3, najwczesniejszyTermin: '2035-01-01T00:00:00.000Z', adresEksportu: 'https://faktway.pl/reports/exports' });

  it('zawiera link do eksportu, liczbę faktur i datę, a nazwę firmy zabezpiecza przed HTML', () => {
    expect(t.html).toContain('https://faktway.pl/reports/exports');
    expect(t.html).toContain('3');
    expect(t.html).toContain('1 stycznia 2035');
    expect(t.html).toContain('Firma &lt;Test&gt;');
    expect(t.html).not.toContain('<Test>');
  });

  it('bez długich myślników i bez starych nazw produktu', () => {
    expect(t.temat + t.html).not.toMatch(/[—–]|FaktFlow|KSeF SaaS/);
  });
});
