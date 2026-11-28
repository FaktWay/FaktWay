import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  obliczRekompensate,
  pobierzTabeleEurDlaRekompensaty,
  wybierzKursRekompensaty,
} from '@/lib/odsetki/rekompensata';

const tab = (effectiveDate: string, mid: number, no = `${effectiveDate}/A`) => ({ currency: 'EUR', mid, tableNo: no, effectiveDate });

describe('kurs rekompensaty (art. 10 ust. 2: ostatni dzień roboczy miesiąca przed miesiącem wymagalności; D37 b)', () => {
  const tabele = [tab('2026-06-26', 4.25), tab('2026-06-29', 4.26), tab('2026-06-30', 4.27), tab('2026-07-01', 4.5), tab('2026-07-31', 4.3)];

  it('termin 15.07: wymagalność w lipcu, kurs z 30.06', () => {
    const w = wybierzKursRekompensaty(tabele, '2026-07-15');
    expect(w).toMatchObject({ found: true });
    if (w.found) expect(w.rate.mid).toBe(4.27);
  });

  it('termin 30.06: wymagalne od 1.07, więc miesiącem wymagalności jest lipiec i kurs z 30.06', () => {
    const w = wybierzKursRekompensaty(tabele, '2026-06-30');
    expect(w.found && w.rate.mid).toBe(4.27);
  });

  it('termin 29.06: wymagalność w czerwcu, kurs z ostatniego dnia roboczego maja (tu brak tabeli: odmowa)', () => {
    expect(wybierzKursRekompensaty(tabele, '2026-06-29')).toMatchObject({ found: false });
  });

  it('ostatni dzień miesiąca bez tabeli: bierze ostatnią tabelę miesiąca, jeśli luka mieści się w weekendzie i świętach', () => {
    const w = wybierzKursRekompensaty([tab('2026-05-29', 4.2)], '2026-06-10');
    expect(w.found && w.rate.mid).toBe(4.2);
  });

  it('nie podstawia kursu spoza miesiąca ani zbyt starego zapasu', () => {
    expect(wybierzKursRekompensaty([tab('2026-05-10', 4.2)], '2026-06-10')).toMatchObject({ found: false, reason: 'stale_buffer' });
    expect(wybierzKursRekompensaty([tab('2026-07-02', 4.2)], '2026-07-15')).toMatchObject({ found: false });
  });

  it('inna waluta nie liczy się jako euro', () => {
    expect(wybierzKursRekompensaty([{ ...tab('2026-06-30', 4), currency: 'USD' }], '2026-07-15')).toMatchObject({ found: false });
  });
});

describe('obliczRekompensate', () => {
  const tabele = [tab('2026-06-30', 4.27, '126/A/NBP/2026')];

  it.each([
    [5_000, 40, 170.8],
    [5_000.01, 70, 298.9],
    [49_999.99, 70, 298.9],
    [50_000, 100, 427],
  ])('świadczenie %s zł: %s euro = %s zł', (kwota, eur, pln) => {
    const w = obliczRekompensate({ kwotaSwiadczenia: kwota, terminZaplaty: '2026-07-15', tabeleEur: tabele });
    expect(w).toMatchObject({ ok: true, eur, pln, kurs: 4.27, numerTabeli: '126/A/NBP/2026', dataTabeli: '2026-06-30' });
  });

  it('bez kursu: odmowa z powodem, nie kwota po domyślnym kursie', () => {
    expect(obliczRekompensate({ kwotaSwiadczenia: 100, terminZaplaty: '2026-07-15', tabeleEur: [] })).toMatchObject({ ok: false, powod: 'brak_kursu' });
  });

  it('zła kwota: odmowa', () => {
    expect(obliczRekompensate({ kwotaSwiadczenia: 0, terminZaplaty: '2026-07-15', tabeleEur: tabele })).toMatchObject({ ok: false, powod: 'zle_dane' });
  });
});

describe('pobierzTabeleEurDlaRekompensaty', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('pyta NBP o cały miesiąc przed miesiącem wymagalności', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ code: 'EUR', rates: [{ no: '126/A/NBP/2026', effectiveDate: '2026-06-30', mid: 4.27 }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const t = await pobierzTabeleEurDlaRekompensaty('2026-07-15');
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain('/eur/2026-06-01/2026-06-30/');
    expect(t).toEqual([{ currency: 'EUR', mid: 4.27, tableNo: '126/A/NBP/2026', effectiveDate: '2026-06-30' }]);
  });

  it('błąd sieci rzuca (ponowienie), a 404 daje pustą listę', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
    await expect(pobierzTabeleEurDlaRekompensaty('2026-07-15')).rejects.toThrow();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    expect(await pobierzTabeleEurDlaRekompensaty('2026-07-15')).toEqual([]);
  });
});
