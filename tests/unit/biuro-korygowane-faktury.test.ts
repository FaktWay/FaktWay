import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import { celeKorekt, MAKS_NUMEROW, type WierszKorekty } from '@/lib/biuro/korygowane-faktury';
import { parseFa3Xml } from '@/lib/import/fa3-parser';
import { buildImportedInvoiceRow, importedInvoiceContent } from '@/lib/import/imported-invoice-row';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';
import { korygowana, plikFa3 } from './helpers/fa3-plik';

/** Z-090: którą fakturę firmy poprawia korekta z KSeF. Dane zmyślone. */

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

  it('dwie kopie numeru, z których jedna to korekta: faktura nieznana, w każdej kolejności', async () => {
    const kopie = [wBazie(1), wBazie(1, { id: 'kopia', invoice_type: 'KOR' })];
    for (const baza of [kopie, [...kopie].reverse()]) expect(await cele(korekta(po(1)), baza)).toEqual({ numery: [], niepelne: true });
  });

  it('korekta zbiorcza ponad limit: szukamy tylu numerów, ile wynosi limit, a reszta jest nieznana', async () => {
    const lista = Array.from({ length: MAKS_NUMEROW + 1 }, (_, i) => 2000 + i);
    const wynik = await cele(korekta(po(...lista)), lista.map((n) => wBazie(n)));
    expect(wynik?.numery).toHaveLength(MAKS_NUMEROW);
    expect(wynik?.niepelne).toBe(true);
  });

  it('faktura bez numeru KSeF, wpis nieczytelny i brak listy to faktura nieznana, a nie brak faktury', async () => {
    expect(await cele(korekta([...po(1), { number: 'S/2', withoutKsefNumber: true }]), [wBazie(1)])).toEqual({ numery: [nr(1)], niepelne: true });
    for (const lista of [[{}], [], null, 'tekst']) expect(await cele(korekta(lista), [wBazie(1)])).toEqual({ numery: [], niepelne: true });
  });
});
