import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { korygowana, plikFa3 } from './unit/helpers/fa3-plik';
import { getRlsTestEnvironment } from './helpers/rls-environment';

/** Z-090 na prawdziwym PostgREST: wybór faktur bez treści, zapis pod `updated_at` i powiązanie korekty po numerze KSeF. */
const pliki = vi.hoisted(() => new Map<string, string>());
vi.mock('@/lib/storage/r2', () => ({
  uploadToR2IfAbsent: vi.fn(),
  downloadFromR2: async (klucz: string) => {
    const plik = pliki.get(klucz);
    if (plik === undefined) throw new Error('plik innego testu');
    return Buffer.from(plik, 'utf8');
  },
}));

import { celeKorekt, type WierszKorekty } from '@/lib/biuro/korygowane-faktury';
import { backfillContent, saveContentFromOriginal } from '@/lib/ksef/inbox-content';

const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() && process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() && process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey) : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00900900-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FIRMA = uuid(1);
const numer = (n: number) => `5252241585-20270130-0900900000${String(n).padStart(2, '0')}-01`;
const sciezka = (n: number) => `${FIRMA}/ksef-import/${numer(n)}.xml`;
const faktura = (n: number, o: Record<string, unknown> = {}) => ({
  id: uuid(100 + n), tenant_id: FIRMA, direction: 'incoming', origin: 'ksef_inbox', internal_number: `TRESC/${n}`, invoice_kind: 'regular', invoice_type: 'VAT', issue_date: '2027-01-30',
  net_total: 1000, vat_total: 230, gross_total: 1230, currency: 'PLN', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: numer(n), seller_nip: '5252241585', buyer_nip: '1234567890',
  created_at: `2001-01-01T00:00:${String(n).padStart(2, '0')}Z`,
  xml_storage_path: sciezka(n), fa3_data: { _source: 'inbox-metadata', _pendingFullFetch: false }, ...o,
});
const czytaj = async (n: number) => {
  const { data, error } = await admin.from('invoices').select('*').eq('id', uuid(100 + n)).single();
  if (error) throw error;
  return data as Record<string, unknown> & { fa3_data: Record<string, unknown> };
};
/** Zadanie obejmuje wszystkie firmy, a baza testów jest wspólna: odczyty zawężamy do firmy tego testu. */
const tylkoFirma = {
  from: (t: string) => ({ select: (k: string) => admin.from(t).select(k).eq('tenant_id', FIRMA), update: (p: Record<string, unknown>) => admin.from(t).update(p) }),
} as unknown as SupabaseClient;
const sprzatnij = async () => {
  const { error } = await admin.from('invoices').delete().eq('tenant_id', FIRMA);
  if (error) throw error;
};

describe.skipIf(!hasDatabase)('Z-090: treść z oryginału KSeF na bazie', () => {
  beforeAll(async () => {
    await sprzatnij();
    const { error } = await admin.from('tenants').upsert([{ id: FIRMA, nip: '1234567890', name: 'Treść z KSeF' }], { onConflict: 'id' });
    if (error) throw error;
    for (const wiersz of [
      faktura(1), faktura(2), faktura(8),
      faktura(3, { direction: 'outgoing', origin: 'ksef_import', invoice_type: 'KOR', fa3_data: { parsed: { invoiceTypeCode: 'KOR', lines: [{ vatRate: '23' }] }, annotations: { cashMethod: 2 } } }),
      faktura(4, { direction: 'outgoing', origin: 'ksef_import' }), faktura(5, { ksef_environment: 'production' }),
      faktura(6, { direction: 'outgoing', origin: 'ksef_import', ksef_number: numer(6).replace('-090090000006-', '-090090-000006-') }),
    ]) {
      const { error: blad } = await admin.from('invoices').insert(wiersz);
      if (blad) throw new Error(`${wiersz.internal_number}: ${blad.message}`);
    }
    for (const n of [1, 4, 5, 6]) pliki.set(sciezka(n), plikFa3({ dostawa: '<P_6>2027-01-29</P_6>', metodaKasowa: 1 }));
    pliki.set(sciezka(2), 'uszkodzony');
    pliki.set(sciezka(3), plikFa3({ rodzaj: 'KOR', korygowane: korygowana('2027-01-30', 'TRESC/6', numer(6)) }));
  }, 60_000);
  afterAll(async () => {
    await sprzatnij();
    const { error } = await admin.from('tenants').delete().eq('id', FIRMA);
    if (error) throw error;
  });

  it('uzupełnia tylko faktury bez treści, a drugi przebieg nie zapisuje niczego', async () => {
    const przed = await Promise.all([1, 4, 5, 6].map(czytaj));
    await backfillContent(tylkoFirma, 'test');
    const pierwsza = await czytaj(1);
    expect(pierwsza.fa3_data).toMatchObject({ _source: 'inbox-metadata', _pendingFullFetch: false, _ksefContent: 'ok', inboxContent: { saleDates: { day: '2027-01-29' }, annotations: { cashMethod: 1 }, invoiceTypeCode: 'VAT' } });
    expect({ ...pierwsza, fa3_data: null, updated_at: null }).toEqual({ ...przed[0], fa3_data: null, updated_at: null });
    expect((await czytaj(2)).fa3_data).toEqual({ _source: 'inbox-metadata', _pendingFullFetch: false, _ksefContent: 'unreadable' });
    expect((await czytaj(3)).fa3_data).toMatchObject({ parsed: { lines: [{ vatRate: '23' }], correctedInvoices: [{ number: 'TRESC/6', ksefNumber: numer(6) }] }, annotations: { cashMethod: 2 } });
    expect(await Promise.all([4, 5, 6].map(czytaj))).toEqual(przed.slice(1));

    // Pliku faktury 8 nie ma: próba jest zapisana, a kolejka (`order` po ścieżce JSON) stawia ją za fakturami bez prób.
    expect((await czytaj(8)).fa3_data).toMatchObject({ _source: 'inbox-metadata', _ksefContentTry: { count: 1 } });

    const poPierwszym = await Promise.all([1, 2, 3].map(czytaj));
    await backfillContent(tylkoFirma, 'test');
    expect(await Promise.all([1, 2, 3].map(czytaj))).toEqual(poPierwszym);
  }, 30_000);

  it('zmiana faktury między odczytem a zapisem zostaje, a treść czeka na następny przebieg', async () => {
    const { error } = await admin.from('invoices').insert(faktura(7));
    if (error) throw error;
    // Prawdziwy klient, w którym tuż przed zapisem treści ktoś inny zapisuje znacznik kosztu.
    let raz = true;
    const wyscig = {
      from: (t: string) => {
        const q = admin.from(t);
        return { select: (k: string) => q.select(k), update: (p: Record<string, unknown>) => {
          const zapis = q.update(p);
          if (!raz) return zapis;
          raz = false;
          const maybeSingle = zapis.maybeSingle.bind(zapis);
          return Object.assign(zapis, { maybeSingle: async () => { await admin.from('invoices').update({ fa3_data: { nowsze: true } }).eq('id', uuid(107)); return maybeSingle(); } });
        } };
      },
    } as unknown as SupabaseClient;
    const dane = { tenantId: FIRMA, invoiceId: uuid(107), bytes: Buffer.from(plikFa3(), 'utf8') };
    await saveContentFromOriginal(wyscig, dane);
    expect((await czytaj(7)).fa3_data).toEqual({ nowsze: true });
    await saveContentFromOriginal(admin, dane);
    expect((await czytaj(7)).fa3_data).toMatchObject({ nowsze: true, _ksefContent: 'ok', inboxContent: { invoiceTypeCode: 'VAT' } });
  });

  it('korekta z listą z pliku znajduje fakturę firmy w obu zapisach numeru, a innego kierunku i środowiska nie', async () => {
    const korekta = (direction: 'outgoing' | 'incoming', ...n: number[]): WierszKorekty => ({
      id: uuid(103), direction, ksef_number: numer(3), invoice_kind: 'regular', invoice_type: 'KOR', file_type: 'KOR', metadata_type: null, parent_invoice_id: null, corrected: n.map((x) => ({ ksefNumber: numer(x) })),
    });
    const cele = async (k: WierszKorekty) => (await celeKorekt(admin, { tenantId: FIRMA, environment: 'test' }, [k])).get(k.id);
    expect(await cele(korekta('outgoing', 4, 6))).toEqual({ numery: [numer(4), numer(6).replace('-090090000006-', '-090090-000006-')], niepelne: false });
    expect(await cele(korekta('incoming', 6, 5, 1))).toEqual({ numery: [numer(1)], niepelne: true });
  });
});
