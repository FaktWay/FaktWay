import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Krok 2.3, PR3b: dowody wywozu i terminy przy fakturze, przypomnienia, stawka krajowa przy braku dowodów
 * (RP-EX-01, art. 41 ust. 6 do 9a ustawy o VAT, Dz.U. 2026 poz. 1446). Decyzję liczy `rozliczEksport`
 * (PR1); tu: ocena wiersza faktury, etapy przypomnień, treści dla klienta, wyłącznik i runner.
 */

const flaga = vi.hoisted(() => ({ wartosc: true as boolean | 'blad' }));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlagForExecution: vi.fn(async () => {
    if (flaga.wartosc === 'blad') throw new Error('baza niedostępna');
    return flaga.wartosc;
  }),
}));
const publikacje = vi.hoisted(() => ({ lista: [] as Array<Record<string, unknown>> }));
vi.mock('@/lib/app-notifications/publish', () => ({
  publishAppNotification: vi.fn(async (wpis: Record<string, unknown>) => {
    publikacje.lista.push(wpis);
  }),
}));

import {
  etapPrzypomnienia,
  ocenWierszEksportu,
  trescPrzypomnieniaEksportu,
  walidujDowodyEksportu,
  RODZAJE_DOWODOW_EKSPORTU,
} from '@/lib/invoices/eksport-dowody-faktury';
import { czyDowodyEksportuWlaczone } from '@/lib/invoices/eksport-dowody-baza';
import { przypomnijOEksporcie } from '@/lib/jobs/runners/eksport-dowody-przypomnienia';

const wiersz = (nad: Partial<{ dataDostawy: string; rozliczenie: 'miesieczne' | 'kwartalne'; dataDowodow: string | null }> = {}) => ({
  dataDostawy: '2026-12-10',
  rozliczenie: 'miesieczne' as const,
  dataDowodow: null,
  ...nad,
});

describe('ocena wiersza faktury eksportowej', () => {
  it('brak dowodów po obu terminach to stawka krajowa, nie 0 %', () => {
    const w = ocenWierszEksportu(wiersz(), '2027-02-10');
    expect(w.stan).toBe('stawka_krajowa');
    expect(w.stawka).toBe('krajowa');
  });
  it('dowody w terminie to 0 %', () => {
    const w = ocenWierszEksportu(wiersz({ dataDowodow: '2027-01-20' }), '2027-01-21');
    expect(w.stawka).toBe('0');
  });
  it('stare zasady nie są rozstrzygane (stawka null)', () => {
    expect(ocenWierszEksportu(wiersz({ dataDostawy: '2026-09-10' }), '2026-12-01').stawka).toBeNull();
  });
});

describe('etapy przypomnień', () => {
  it('daleko od terminu brak przypomnienia', () => {
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz(), '2026-12-11'), '2026-12-11')).toBeNull();
  });
  it('tydzień przed terminem: czeka-7, dzień przed: czeka-1 (kolejny dzień nie dubluje klucza etapu)', () => {
    const termin = ocenWierszEksportu(wiersz(), '2026-12-11').terminDowodow as string;
    const dzien = (n: number) => new Date(Date.parse(`${termin}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz(), dzien(7)), dzien(7))?.etap).toBe('czeka-7');
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz(), dzien(5)), dzien(5))?.etap).toBe('czeka-7');
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz(), dzien(1)), dzien(1))?.etap).toBe('czeka-1');
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz(), dzien(0)), dzien(0))?.etap).toBe('czeka-1');
  });
  it('po pierwszym terminie: przesunięcie na następny okres (ust. 7), potem stawka krajowa (ust. 7a)', () => {
    const w1 = ocenWierszEksportu(wiersz(), '2027-01-27');
    expect(w1.stan).toBe('przesuniete_na_nastepny_okres');
    expect(etapPrzypomnienia(w1, '2027-01-27')?.etap).toBe('przesuniete');
    const w2 = ocenWierszEksportu(wiersz(), '2027-02-10');
    expect(etapPrzypomnienia(w2, '2027-02-10')?.etap).toBe('krajowa');
  });
  it('dowody otrzymane i stare zasady: bez przypomnień', () => {
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz({ dataDowodow: '2027-01-20' }), '2027-02-10'), '2027-02-10')).toBeNull();
    expect(etapPrzypomnienia(ocenWierszEksportu(wiersz({ dataDostawy: '2026-09-10' }), '2026-12-01'), '2026-12-01')).toBeNull();
  });
});

describe('treści dla klienta', () => {
  it('nazywa dokument, mówi co zrobić i prowadzi do faktury', () => {
    const w = ocenWierszEksportu(wiersz(), '2027-02-10');
    const e = etapPrzypomnienia(w, '2027-02-10');
    expect(e).not.toBeNull();
    const t = trescPrzypomnieniaEksportu({ etap: e!.etap, numerFaktury: 'FV/12/2026', invoiceId: 'abc-1', terminDowodow: e!.terminDowodow });
    expect(t.tytul).toContain('FV/12/2026');
    expect(t.tresc).toMatch(/stawk\w+ krajow/i);
    expect(t.tresc).toMatch(/dowod/i);
    expect(t.adres).toBe('/invoices/abc-1');
    expect(`${t.tytul}${t.tresc}`).not.toMatch(/—|–/);
  });
});

describe('walidacja zapisu dowodów', () => {
  const baza = { dataDostawy: '2026-12-10', dzis: '2027-01-15' };
  it('przyjmuje znany rodzaj i datę w oknie dostawa..dziś', () => {
    expect(walidujDowodyEksportu({ ...baza, rodzaj: 'dokument_celny', dataDowodow: '2027-01-12' })).toEqual({ ok: true });
  });
  it('odmawia nieznanego rodzaju, daty sprzed dostawy i z przyszłości, pary niepełnej', () => {
    expect(walidujDowodyEksportu({ ...baza, rodzaj: 'inny' as never, dataDowodow: '2027-01-12' }).ok).toBe(false);
    expect(walidujDowodyEksportu({ ...baza, rodzaj: 'dokument_celny', dataDowodow: '2026-12-01' }).ok).toBe(false);
    expect(walidujDowodyEksportu({ ...baza, rodzaj: 'dokument_celny', dataDowodow: '2027-02-01' }).ok).toBe(false);
    expect(walidujDowodyEksportu({ ...baza, rodzaj: 'dokument_celny', dataDowodow: null }).ok).toBe(false);
    expect(Object.keys(RODZAJE_DOWODOW_EKSPORTU)).toEqual([
      'dokument_celny',
      'dokument_przewoznika',
      'potwierdzenie_operatora_pocztowego',
      'dokument_celny_panstwa_trzeciego',
    ]);
  });
  it('odmowa niesie komunikat z nazwą dokumentu i tym, co zrobić', () => {
    const w = walidujDowodyEksportu({ ...baza, rodzaj: 'dokument_celny', dataDowodow: '2026-12-01' });
    expect(w.ok === false && w.komunikat).toMatch(/dostaw/i);
  });
});

describe('wyłącznik eksportDowodyEnabled', () => {
  beforeEach(() => {
    flaga.wartosc = true;
  });
  it('włączony tylko przy true, błąd odczytu rzuca (zapis pyta rozstrzygająco)', async () => {
    expect(await czyDowodyEksportuWlaczone()).toBe(true);
    flaga.wartosc = false;
    expect(await czyDowodyEksportuWlaczone()).toBe(false);
    flaga.wartosc = 'blad';
    await expect(czyDowodyEksportuWlaczone()).rejects.toThrow();
  });
});

function atrapaBazy(wiersze: unknown[], blad: string | null = null) {
  const odpowiedz = { data: blad ? null : wiersze, error: blad ? { message: blad } : null };
  const lancuch: Record<string, unknown> = {};
  lancuch.select = () => lancuch;
  lancuch.is = () => lancuch;
  lancuch.then = (ok: (v: unknown) => unknown) => Promise.resolve(odpowiedz).then(ok);
  return { from: vi.fn(() => lancuch) } as never;
}

const wierszBazy = (nad: Record<string, unknown> = {}) => ({
  id: 'p1',
  tenant_id: 't1',
  invoice_id: 'f1',
  delivery_date: '2026-12-10',
  vat_settlement: 'miesieczne',
  invoices: { number: 'FV/12/2026' },
  ...nad,
});

describe('runner przypomnień', () => {
  beforeEach(() => {
    flaga.wartosc = true;
    publikacje.lista.length = 0;
  });
  it('wyłącznik wyłączony: nic nie czyta i nie publikuje', async () => {
    flaga.wartosc = false;
    const db = atrapaBazy([wierszBazy()]);
    expect(await przypomnijOEksporcie(db, '2027-02-10')).toEqual({ sprawdzone: 0, wyslane: 0, wylaczone: true });
    expect(publikacje.lista).toHaveLength(0);
  });
  it('publikuje wpis w dzwonku z kluczem etapu (ponowienie nie dubluje dzięki UNIQUE kind+objectKey)', async () => {
    const db = atrapaBazy([wierszBazy()]);
    const w = await przypomnijOEksporcie(db, '2027-02-10');
    expect(w).toMatchObject({ sprawdzone: 1, wyslane: 1 });
    expect(publikacje.lista[0]).toMatchObject({ tenantId: 't1', kind: 'tax_deadline', objectKey: 'eksport-dowody:f1:krajowa' });
    const drugi = await przypomnijOEksporcie(db, '2027-02-10');
    expect(publikacje.lista[1]?.objectKey).toBe(publikacje.lista[0]?.objectKey);
    expect(drugi.wyslane).toBe(1);
  });
  it('błąd odczytu rzuca (pg-boss ponowi), nie udaje braku faktur', async () => {
    await expect(przypomnijOEksporcie(atrapaBazy([], 'timeout'), '2027-02-10')).rejects.toThrow(/timeout/);
  });
  it('zły wiersz (data nie do odczytu) nie zatrzymuje pozostałych, a zadanie kończy się błędem po przejściu całości', async () => {
    const db = atrapaBazy([wierszBazy({ id: 'p0', invoice_id: 'f0', delivery_date: 'zla' }), wierszBazy()]);
    await expect(przypomnijOEksporcie(db, '2027-02-10')).rejects.toThrow(/1/);
    expect(publikacje.lista.map((p) => p.objectKey)).toEqual(['eksport-dowody:f1:krajowa']);
  });
});
