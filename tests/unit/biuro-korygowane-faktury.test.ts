import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { celeKorekt, type WierszKorekty } from '@/lib/biuro/korygowane-faktury';
import { porownajZJpk } from '@/lib/biuro/kontrola-jpk';
import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { buildImportedInvoiceRow, importedInvoiceContent } from '@/lib/import/imported-invoice-row';
import type { PlikJpkV7m, WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { saveContentFromOriginal } from '@/lib/ksef/inbox-content';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';
import { korygowana, plikFa3, type PlikFa3 } from './helpers/fa3-plik';

/** Z-090: którą fakturę firmy poprawia korekta z KSeF i co z tego ma porównanie z JPK_V7M (Z-088). Dane zmyślone. */
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const nr = (n: number, dzien = '20270130') => `5252241585-${dzien}-010000${String(n).padStart(6, '0')}-AB`;
const zKreska = (numer: string) => numer.replace(/-([0-9A-F]{6})([0-9A-F]{6})-/, '-$1-$2-');

describe('lista poprawianych faktur z pliku', () => {
  const lista = (korygowane: string) => parseFa3Xml(plikFa3({ rodzaj: 'KOR', korygowane })).correctedInvoices;

  it('kilka faktur, z numerem KSeF i bez niego', () => {
    expect(lista(korygowana('2026-12-10', ' S/1 ', nr(1)) + korygowana('2025-12-11', 'S/2', null))).toEqual([
      { number: 'S/1', issueDate: '2026-12-10', ksefNumber: nr(1) }, { number: 'S/2', issueDate: '2025-12-11', withoutKsefNumber: true },
    ]);
  });

  it('czego nie da się odczytać, tego nie ma na liście pól, ale wpis zostaje; bez wpisów nie ma listy', () => {
    expect(lista(korygowana('2026-02-30', '000123', nr(1)))).toEqual([{ number: '000123', ksefNumber: nr(1) }]);
    expect(lista('<DaneFaKorygowanej/>' + korygowana('2026-12-10', 'S/2', null))).toEqual([{}, { number: 'S/2', issueDate: '2026-12-10', withoutKsefNumber: true }]);
    expect(lista(korygowana('2026-12-10', 'S/3', nr(1)).replace('</Dane', '<NrKSeFN>1</NrKSeFN></Dane'))).toEqual([{ number: 'S/3', issueDate: '2026-12-10' }]);
    expect(lista('')).toBeUndefined();
  });

  it('korekta sprzedaży z historii KSeF ma listę w zapisanym wierszu, a powiązania i rodzaj bez zmian', () => {
    const inv = parseFa3Xml(plikFa3({ rodzaj: 'KOR', korygowane: korygowana('2026-12-10', 'S/1', nr(1)) }));
    const { content, amounts } = importedInvoiceContent(inv);
    const wiersz = buildImportedInvoiceRow(inv, {
      tenantId: T, direction: 'outgoing', origin: 'ksef_import', ksefStatus: 'accepted', ksefEnvironment: 'test', ksefAcceptedAt: null, ksefNumber: nr(9), notes: null, provenance: {},
    }, content, amounts);
    expect(wiersz).toMatchObject({ invoice_type: 'KOR', invoice_kind: 'regular', fa3_data: { parsed: { correctedInvoices: [{ number: 'S/1', issueDate: '2026-12-10', ksefNumber: nr(1) }] } } });
    expect(wiersz).not.toHaveProperty('parent_invoice_id');
  });
});

describe('celeKorekt: faktura firmy po numerze KSeF', () => {
  const wBazie = (n: number, o: Row = {}): Row => ({
    id: `id-${n}`, tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: nr(n), invoice_kind: 'regular', invoice_type: 'VAT', fa3_data: {}, ...o,
  });
  const korekta = (corrected: unknown, o: Partial<WierszKorekty> = {}): WierszKorekty => ({
    id: 'kor', direction: 'outgoing', ksef_number: nr(999), invoice_kind: 'regular', invoice_type: 'KOR', file_type: 'KOR', metadata_type: null, parent_invoice_id: null, corrected, ...o,
  });
  const cele = async (k: WierszKorekty, invoices: Row[]) =>
    (await celeKorekt(memoryClient({ invoices }) as unknown as SupabaseClient, { tenantId: T, environment: 'test' }, [k])).get('kor');
  const po = (...n: number[]) => n.map((x) => ({ number: `S/${x}`, ksefNumber: nr(x) }));

  it('kilka faktur, także w drugim zapisie numeru i ponad jedną paczkę', async () => {
    const duzo = Array.from({ length: 120 }, (_, i) => i + 1);
    const baza = duzo.map((n) => wBazie(n, n % 2 ? {} : { ksef_number: zKreska(nr(n)) }));
    expect(await cele(korekta(po(...duzo)), baza)).toEqual({ numery: baza.map((f) => f.ksef_number), niepelne: false });
  });

  it.each<[string, Row]>([
    ['inne środowisko', { ksef_environment: 'production' }], ['inny kierunek', { direction: 'incoming' }], ['inna firma', { tenant_id: 'inna' }],
    ['faktura nieprzyjęta', { ksef_status: 'rejected' }], ['poprawiana faktura sama jest korektą', { invoice_type: 'KOR' }],
  ])('nie dopasowuje: %s', async (_opis, pola) => {
    expect(await cele(korekta(po(1, 2)), [wBazie(1, pola), wBazie(2)])).toEqual({ numery: [nr(2)], niepelne: true });
  });

  it('faktura bez numeru KSeF, wpis nieczytelny i brak listy to faktura nieznana, a nie brak faktury', async () => {
    expect(await cele(korekta([...po(1), { number: 'S/2', withoutKsefNumber: true }]), [wBazie(1)])).toEqual({ numery: [nr(1)], niepelne: true });
    for (const lista of [[{}], [], null, 'tekst']) expect(await cele(korekta(lista), [wBazie(1)])).toEqual({ numery: [], niepelne: true });
  });
});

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
  async function wynik(invoices: Row[], pliki: Record<string, PlikFa3>) {
    const client = klient(invoices);
    for (const [invoiceId, p] of Object.entries(pliki)) await saveContentFromOriginal(client, { tenantId: T, invoiceId, bytes: Buffer.from(plikFa3(p), 'utf8') });
    const porownanie = porownajZJpk(await czytajFakturyFirmy(client, T, '2027-01', PLIK, '2027-02-20'), PLIK);
    if (!porownanie.ok) throw new Error(porownanie.komunikat);
    const ocena = ocenJpk(porownanie.dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, wyjatki: [] });
    return ocena.faktury.find((f) => f.numerKsef === nr(1))!;
  }
  const zwykla: PlikFa3 = { dostawa: '<P_6>2027-01-29</P_6>' };

  it('zakup ze skrzynki bez treści ma „do sprawdzenia” z powodem, a z treścią dostaje wynik z listy', async () => {
    const przed = await wynik([zeSkrzynki(1)], {});
    expect(przed).toMatchObject({ wynik: 'do_sprawdzenia', powody: ['program nie zna treści tej faktury (dnia dostawy, stawek, metody kasowej)'] });
    expect(await wynik([zeSkrzynki(1)], { 'id-1': zwykla })).toMatchObject({ wynik: 'zgodne', powody: [] });
  });

  it.each<[string, PlikFa3, RegExp]>([
    ['metoda kasowa', { ...zwykla, metodaKasowa: 1 }, /metodą kasową/],
    ['okres zamiast dnia', { dostawa: '<OkresFa><P_6_Od>2027-01-01</P_6_Od><P_6_Do>2027-01-31</P_6_Do></OkresFa>' }, /jednego dnia dostawy/],
    ['pozycje z różnymi dniami', { pozycje: [{ stawka: '23', dzien: '2027-01-28' }, { stawka: '23', dzien: '2027-01-29' }] }, /jednego dnia dostawy/],
    ['stawka spoza listy', { ...zwykla, pozycje: [{ stawka: 'zw' }] }, /stawkę inną/],
    ['dostawa po miesiącu numeru KSeF', { dostawa: '<P_6>2027-02-03</P_6>' }, /po miesiącu numeru KSeF/],
  ])('treść spoza listy: %s', async (_opis, tresc, powod) => {
    const w = await wynik([zeSkrzynki(1)], { 'id-1': tresc });
    expect(w.wynik).toBe('do_sprawdzenia');
    expect(w.powody.join('; ')).toMatch(powod);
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
