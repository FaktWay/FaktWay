import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Plan zero D2 (C-12, C-20): faktura przyjęta przez KSeF, której wiersz
 * `xml_documents` nie powstał (zapis fail-soft w `saveAcceptedInvoice`), ma
 * PDF z KODEM I i XML w portalu księgowej. Skrót bierzemy z próby, która
 * dostała numer KSeF (`ksef_submissions`, D5), a wiersz dowodu powstaje dopiero
 * po sprawdzeniu bajtów pliku (`recordXmlDocument`, `verifyStoredBytes`).
 */
const HASH = 'a'.repeat(64);

const mocks = vi.hoisted(() => ({
  xmlRow: null as Record<string, unknown> | null,
  subRow: null as Record<string, unknown> | null,
  subFilters: [] as Array<[string, unknown]>,
  record: vi.fn(),
  sentry: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({ captureMessage: mocks.sentry, captureException: vi.fn() }));
vi.mock('@/lib/storage/xml-documents', () => ({ recordXmlDocument: mocks.record }));

function admin() {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (k: string, v: unknown) => (table === 'ksef_submissions' && mocks.subFilters.push([k, v]), q),
        in: (k: string, v: unknown) => (mocks.subFilters.push([k, v]), q),
        not: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => ({
          data: table === 'xml_documents' ? mocks.xmlRow : mocks.subRow,
          error: null,
        }),
      };
      return q;
    },
  };
}

import { readXmlEvidenceHash } from '@/lib/storage/xml-evidence';

const row = {
  id: 'inv-1', tenant_id: 'ten-1', xml_storage_path: 'ten-1/2026/02/inv-1/att-1.xml',
  ksef_number: '1111111111-20260201-ABC123-01',
};

describe('D2: skrót XML z próby, gdy brak wiersza xml_documents', () => {
  beforeEach(() => {
    mocks.xmlRow = null;
    mocks.subRow = { request_payload_hash: HASH.toUpperCase() };
    mocks.subFilters = [];
    mocks.record.mockReset().mockResolvedValue(undefined);
    mocks.sentry.mockReset();
  });

  it('bierze skrót z próby tej ścieżki, zapisuje dowód po sprawdzeniu bajtów i alarmuje', async () => {
    expect(await readXmlEvidenceHash(admin() as never, row)).toBe(HASH);
    expect(mocks.subFilters).toContainEqual(['xml_storage_path', row.xml_storage_path]);
    expect(mocks.subFilters).toContainEqual(['tenant_id', 'ten-1']);
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'ten-1', invoiceId: 'inv-1', storagePath: row.xml_storage_path, sha256Hash: HASH, verifyStoredBytes: true,
    }));
    expect(mocks.sentry).toHaveBeenCalledTimes(1);
  });

  it('wiersz xml_documents jest: bez zapytania o próby', async () => {
    mocks.xmlRow = { sha256_hash: 'b'.repeat(64) };
    expect(await readXmlEvidenceHash(admin() as never, row)).toBe('b'.repeat(64));
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.subFilters).toEqual([]);
  });

  it('bajty w magazynie się nie zgadzają: bez skrótu (PDF bez KODU I), alarm', async () => {
    mocks.record.mockRejectedValue(new Error('konflikt'));
    expect(await readXmlEvidenceHash(admin() as never, row)).toBeNull();
    expect(mocks.sentry).toHaveBeenCalledTimes(1);
  });

  it('faktura bez numeru KSeF (szkic, offline): próby nie są dowodem', async () => {
    expect(await readXmlEvidenceHash(admin() as never, { ...row, ksef_number: null })).toBeNull();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('próba bez skrótu (historia sprzed 01.10.2026): bez skrótu, bez zapisu', async () => {
    mocks.subRow = { request_payload_hash: null };
    expect(await readXmlEvidenceHash(admin() as never, row)).toBeNull();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('ścieżka spoza firmy: bez zapytań', async () => {
    expect(await readXmlEvidenceHash(admin() as never, { ...row, xml_storage_path: 'ten-2/x.xml' })).toBeNull();
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
