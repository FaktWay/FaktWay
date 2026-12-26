import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { porownajZJpk } from '@/lib/biuro/kontrola-jpk';
import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import type { PlikJpkV7m, WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { saveContentFromOriginal } from '@/lib/ksef/inbox-content';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';
import { korygowana, plikFa3, wierszKorekty, type PlikFa3 } from './helpers/fa3-plik';

/** Z-090: zakup ze skrzynki KSeF w porównaniu z JPK_V7M (Z-088) przed zapisem treści z oryginału i po nim. Dane zmyślone. */
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const nr = (n: number, dzien = '20270130') => `5252241585-${dzien}-010000${String(n).padStart(6, '0')}-AB`;

describe('porównanie z JPK_V7M po uzupełnieniu treści', () => {
  beforeEach(() => { vi.stubEnv('KSEF_ENV', 'test'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  const zeSkrzynki = (n: number, o: Row = {}): Row => ({
    id: `id-${n}`, tenant_id: T, direction: 'incoming', origin: 'ksef_inbox', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: nr(n), internal_number: `Z/${n}`,
    invoice_kind: 'regular', invoice_type: 'VAT', issue_date: '2027-01-30', sale_date: null, net_total: 1000, vat_total: 230, gross_total: 1230, currency: 'PLN', parent_invoice_id: null,
    advance_invoice_ids: null, seller_nip: '5252241585', buyer_nip: '1234567890', seller_data: null, buyer_data: null, updated_at: 'a',
    fa3_data: { _source: 'inbox-metadata', invoiceType: 'Vat', seller: { nip: '5252241585', name: 'Dostawca testowy' } }, ...o,
  });
  const korektaDo = (n: number) => zeSkrzynki(n, { issue_date: '2027-02-05', ksef_number: nr(n, '20270205'), fa3_data: { _source: 'inbox-metadata', invoiceType: 'Kor', seller: { nip: '5252241585', name: 'Dostawca testowy' } } });
  const wPliku = (n: number): WierszZakupuJpkV7m => ({
    lp: n, numerDokumentu: `Z/${n}`, nipKontrahenta: '5252241585', numerKontrahenta: '5252241585', krajKontrahenta: null, dataWystawienia: '2027-01-30',
    oznaczenie: { rodzaj: 'numer', numer: nr(n) }, nettoGr: 100_000, vatGr: 23_000, marzaBruttoGr: 0, typDokumentu: null, dataWplywu: null,
  });
  const PLIK: PlikJpkV7m = { naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: '1234567890', rok: 2027, miesiac: 1, cel: 'zlozenie' }, sprzedaz: [], zakupy: [wPliku(1)] };

  /** Klient bazy w pamięci; `like`, `returns` i zakresy dat z `or` przepuszczają wszystko, bo wiersze są dobrane do testu. Kontrola środowiska KSeF działa. */
  function klient(invoices: Row[]) {
    const baza = memoryClient({ invoices, tenants: [{ id: T, nip: '1234567890' }], biuro_klienci: [{ tenant_id: T, rodzaj: 'spolka' }] });
    return { from: (t: string) => { const q = baza.from(t) as ReturnType<typeof baza.from> & { returns: () => unknown }; const { or } = q; q.or = (e: string) => (e.startsWith('ksef_environment.') ? or(e) : q); q.like = () => q; q.returns = () => q; return q; } } as unknown as SupabaseClient;
  }
  async function wynik(invoices: Row[], pliki: Record<string, PlikFa3>, numer = nr(1), zakupy = PLIK.zakupy) {
    const plik = { ...PLIK, zakupy };
    const client = klient(invoices);
    for (const [invoiceId, p] of Object.entries(pliki)) await saveContentFromOriginal(client, { tenantId: T, invoiceId, bytes: Buffer.from(plikFa3(p), 'utf8') });
    const porownanie = porownajZJpk(await czytajFakturyFirmy(client, T, '2027-01', plik, '2027-02-20'), plik);
    if (!porownanie.ok) throw new Error(porownanie.komunikat);
    const ocena = ocenJpk(porownanie.dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] });
    return ocena.faktury.find((f) => f.numerKsef === numer)!;
  }
  const DNI_STYCZNIA = [{ stawka: '23', dzien: '2027-01-05' }, { stawka: '23', dzien: '2027-01-12' }, { stawka: '23', dzien: '2027-01-26' }];
  const zwykla: PlikFa3 = { dostawa: '<P_6>2027-01-29</P_6>' };

  it('zakup ze skrzynki bez treści ma „do sprawdzenia” z powodem, a z treścią dostaje wynik z listy', async () => {
    const przed = await wynik([zeSkrzynki(1)], {});
    expect(przed).toMatchObject({ wynik: 'do_sprawdzenia', powody: ['program nie zna treści tej faktury (dnia dostawy, stawek, metody kasowej)'] });
    expect(await wynik([zeSkrzynki(1)], { 'id-1': zwykla })).toMatchObject({ wynik: 'zgodne', powody: [] });
  });

  it.each<[string, PlikFa3, RegExp]>([
    ['metoda kasowa', { ...zwykla, metodaKasowa: 1 }, /metodą kasową/],
    ['okres zamiast dnia', { dostawa: '<OkresFa><P_6_Od>2027-01-01</P_6_Od><P_6_Do>2027-01-31</P_6_Do></OkresFa>' }, /jednego dnia dostawy/],
    // Dni z jednego miesiąca są od Z-158 jasne (test niżej).
    ['pozycje z dniami z dwóch miesięcy', { pozycje: [{ stawka: '23', dzien: '2027-01-28' }, { stawka: '23', dzien: '2027-02-03' }] }, /jednego dnia dostawy/],
    ['dni pozycji z jednego miesiąca, a w nagłówku dzień z innego', { dostawa: '<P_6>2027-02-01</P_6>', pozycje: DNI_STYCZNIA }, /jednego dnia dostawy/],
    ['stawka spoza listy', { ...zwykla, pozycje: [{ stawka: 'zw' }] }, /stawkę inną/],
    ['dostawa po miesiącu numeru KSeF', { dostawa: '<P_6>2027-02-03</P_6>' }, /po miesiącu numeru KSeF/],
  ])('treść spoza listy: %s', async (_opis, tresc, powod) => {
    const w = await wynik([zeSkrzynki(1)], { 'id-1': tresc });
    expect(w.wynik).toBe('do_sprawdzenia');
    expect(w.powody.join('; ')).toMatch(powod);
  });

  it('Z-158: zakup zbiorczy z dostawami 5.01, 12.01 i 26.01.2027 r. jest zgodny, a metoda kasowa dalej go zatrzymuje', async () => {
    expect(await wynik([zeSkrzynki(1)], { 'id-1': { pozycje: DNI_STYCZNIA } })).toMatchObject({ wynik: 'zgodne', powody: [] });
    expect(await wynik([zeSkrzynki(1)], { 'id-1': { pozycje: DNI_STYCZNIA, dostawa: '<P_6>2027-01-29</P_6>' } })).toMatchObject({ wynik: 'zgodne', powody: [] });
    const kasowa = await wynik([zeSkrzynki(1)], { 'id-1': { pozycje: DNI_STYCZNIA, metodaKasowa: 1 } });
    expect(kasowa.powody).toEqual([expect.stringMatching(/metodą kasową/)]);
  });

  /** Z-092: od pliku korekty z KSeF do wyniku, razem z zakupem na 1 500 i 345 zł odliczonym w styczniu. */
  it.each<[string, string, string, RegExp | null]>([
    ['stan przed i po', wierszKorekty('Towar 1', '1500.00', { przed: true }) + wierszKorekty('Towar 1', '1000.00'), 'zgodne', null],
    ['same różnice', wierszKorekty('Towar 1', '-500.00'), 'zgodne', null],
    ['zmiana stawki', wierszKorekty('Towar 1', '1500.00', { przed: true }) + wierszKorekty('Towar 1', '1000.00', { stawka: '8' }), 'do_sprawdzenia', /zmienia stawkę/],
    ['opust za okres', wierszKorekty('Rabat', '-500.00'), 'do_sprawdzenia', /wszystkich dostaw z okresu/],
    ['bez pozycji', '', 'do_sprawdzenia', /treści tej korekty/],
  ])('korekta zakupu ze skrzynki: %s', async (opis, wiersze, oczekiwany, powod) => {
    const zakup = zeSkrzynki(1, { issue_date: '2027-01-08', ksef_number: nr(1, '20270108'), net_total: 1500, vat_total: 345 });
    const kor = zeSkrzynki(3, { issue_date: '2027-01-20', ksef_number: nr(3, '20270120'), net_total: -500, vat_total: -115, fa3_data: korektaDo(3).fa3_data });
    const pliki: Record<string, PlikFa3> = {
      'id-1': { wystawiona: '2027-01-08', kwoty: ['1500.00', '345.00'] },
      'id-3': { rodzaj: 'KOR', numer: 'Z/3', wystawiona: '2027-01-20', kwoty: ['-500.00', '-115.00'], wiersze, korygowane: korygowana('2027-01-08', 'Z/1', nr(1, '20270108')) + (opis === 'opust za okres' ? '<OkresFaKorygowanej>IV kwartał 2026</OkresFaKorygowanej>' : '') },
    };
    const wierszZakupu = { ...wPliku(1), oznaczenie: { rodzaj: 'numer' as const, numer: nr(1, '20270108') }, nettoGr: 150_000, vatGr: 34_500 };
    const wierszKor = { ...wPliku(3), oznaczenie: { rodzaj: 'numer' as const, numer: nr(3, '20270120') }, nettoGr: -50_000, vatGr: -11_500 };
    const w = await wynik([zakup, kor], pliki, nr(3, '20270120'), [wierszZakupu, wierszKor]);
    expect(w.wynik).toBe(oczekiwany);
    if (powod) expect(w.powody.join('; ')).toMatch(powod);
    const brak = await wynik([{ ...zakup }, { ...kor }], pliki, nr(3, '20270120'), [wierszZakupu]);
    expect(brak).toMatchObject(powod ? { wynik: 'do_sprawdzenia' } : { wynik: 'blad', tytul: 'błąd: brak w pliku' });
  });

  it('korekta kontrahenta do innej znanej faktury nie dotyczy tej, a do nieznanej, do tej i do obu tak', async () => {
    const faktury = () => [zeSkrzynki(1), zeSkrzynki(2, { issue_date: '2026-12-10', ksef_number: nr(2, '20261210') }), korektaDo(3)];
    const kor = (...wpisy: string[]) => ({ 'id-1': zwykla, 'id-3': { rodzaj: 'KOR', korygowane: wpisy.join('') } });
    const inna = korygowana('2026-12-10', 'Z/2', nr(2, '20261210'));
    const ta = korygowana('2027-01-30', 'Z/1', nr(1));
    expect(await wynik(faktury(), { 'id-1': zwykla })).toMatchObject({ wynik: 'do_sprawdzenia', powody: [expect.stringContaining('nie wie, której faktury dotyczy')] });
    expect(await wynik(faktury(), kor(inna))).toMatchObject({ wynik: 'zgodne' });
    expect(await wynik(faktury(), kor(inna, ta))).toMatchObject({ wynik: 'do_sprawdzenia', powody: [expect.stringContaining('ta faktura ma korektę')] });
    for (const nieznana of [korygowana('2025-12-10', 'Z/9', null), korygowana('2026-12-10', 'Z/9', nr(9, '20261210'))]) {
      expect(await wynik(faktury(), kor(inna, nieznana))).toMatchObject({ wynik: 'do_sprawdzenia', powody: [expect.stringContaining('nie wie, której faktury dotyczy')] });
    }
  });
});
