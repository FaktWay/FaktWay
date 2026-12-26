import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import type { ExportExpense } from '@/lib/exports/data-fetcher';
import type { JpkInvoice } from '@/lib/exports/jpk-fa-generator';

const db = vi.hoisted(() => ({
  office: '1433' as string | null,
  owner: 'u-1' as string | null,
  email: 'wlasciciel@example.test' as string | null,
  uploads: [] as string[],
  invoiceLookupError: null as { message: string } | null,
  bladDanych: null as Error | null,
  zalatwiony: false,
  zapisy: [] as unknown[],
}));

function builder(table: string) {
  const q: Record<string, unknown> = {};
  Object.assign(q, {
    select: () => q,
    eq: () => q,
    in: () => q,
    limit: () => q,
    update: (w: unknown) => {
      db.zapisy.push(w);
      return q;
    },
    upsert: () => q,
    single: async () => ({
      data: {
        id: 'job-1',
        tenant_id: 'ten-1',
        format: 'jpk_v7m',
        period_start: '2026-08-01',
        period_end: '2026-08-31',
        include_issued: true,
        include_received: true,
        include_corrections: true,
        status: 'pending',
      },
      error: null,
    }),
    maybeSingle: async () => {
      if (table === 'tenants') return { data: { tax_office_code: db.office }, error: null };
      if (table === 'memberships') return { data: db.owner ? { user_id: db.owner } : null, error: null };
      return { data: null, error: null };
    },
    then: (ok: (v: unknown) => unknown) =>
      Promise.resolve(
        table === 'invoices'
          ? { data: [{ id: 'inv-9', ksef_number: '5252241585-20260806-0100001AF629-B0' }], error: db.invoiceLookupError }
          : { error: null },
      ).then(ok),
  });
  return q;
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: builder,
    auth: { admin: { getUserById: async () => ({ data: { user: { email: db.email } }, error: null }) } },
  }),
}));
vi.mock('@/lib/storage/r2', () => ({
  r2ObjectExists: async () => false,
  uploadToR2IfAbsent: async (_p: string, buffer: Buffer) => {
    db.uploads.push(buffer.toString('utf8'));
    return true;
  },
  uploadToR2: async (_p: string, buffer: Buffer) => {
    db.uploads.push(buffer.toString('utf8'));
  },
}));
// Ścieżka „na potem”: JPK_V7M jest wstrzymany (#66), a od 29.09 job odmawia
// wstrzymanych formatów. Tu udajemy odblokowanie, żeby sprawdzić sam plik;
// odmowę sprawdza osobny test na końcu.
const wstrzymanie = vi.hoisted(() => ({ aktywne: false }));
vi.mock('@/lib/exports/suspended-formats', async (orig) => {
  const prawdziwe = await orig<typeof import('@/lib/exports/suspended-formats')>();
  return { ...prawdziwe, isExportFormatSuspended: (f: string) => wstrzymanie.aktywne && prawdziwe.isExportFormatSuspended(f) };
});
vi.mock('@/lib/exports/data-fetcher', async (orig) => ({
  ...(await orig<typeof import('@/lib/exports/data-fetcher')>()),
  fetchInvoicesForExport: async (p: { tenantId: string; periodStart: string; periodEnd: string; okresVat?: boolean }) => {
    if (db.bladDanych) throw db.bladDanych;
    // Prawdziwe wykluczenie z parametrami, które podało zadanie (tak woła je `fetchExpensesForExport`).
    if (db.zalatwiony) {
      const { bezPojazdowZUe } = await import('@/lib/expenses/pojazd-z-ue');
      const wiersze: Record<string, unknown[]> = {
        pojazdy_z_ue: [{ expense_id: 'auto', stan: 'zalatwione' }],
        expenses: [{ id: 'auto', issue_date: '2026-08-18', document_number: 'RE-18' }],
      };
      const q = (t: string) => ({ eq: () => q(t), in: async () => ({ data: wiersze[t], error: null }) });
      await bezPojazdowZUe({ from: (t: string) => ({ select: () => q(t) }) }, p.tenantId, {
        od: p.periodStart, doDnia: p.periodEnd, koszty: [{ id: 'auto' }], vat: p.okresVat === true,
      });
    }
    return DANE;
  },
}));
const DANE = vi.hoisted(() => ({
    issuer: { nip: '5260001246', name: 'Moja Firma' },
    issuedInvoices: [
      {
        invoiceNumber: 'FS/1/08',
        currency: 'PLN',
        invoiceType: 'regular',
        issueDate: '2026-08-05',
        buyerName: 'Klient',
        buyerNip: '5252241585',
        netTotal: 1000,
        vatTotal: 230,
        grossTotal: 1230,
        ksefNumber: '5260001246-20260805-0100001AF629-AF',
        lines: [{ position: 1, name: 'Usługa', unit: 'szt.', quantity: 1, unitPriceNet: 1000, netAmount: 1000, vatRate: '23' }],
      } as JpkInvoice,
    ],
    receivedInvoices: [],
    expenses: [],
}));

import { attachKsefNumbers } from '@/lib/exports/data-fetcher';
import { validateJpkV7m } from '@/lib/exports/jpk-v7m-validator';
import { readTaxpayerEmail } from '@/lib/exports/taxpayer-email';
import { SpornaKorektaVatError } from '@/lib/exports/okres-vat';
import { PojazdZUeError, powodPojazduZUe, powodVatPojazduZUe } from '@/lib/expenses/pojazd-z-ue';
import { powodSrodkaTrwalego } from '@/lib/expenses/srodek-trwaly';
import { SrodekTrwalyError } from '@/lib/expenses/srodek-trwaly-dane';
import { Constants } from '@/types/database';
import { exportScopeFor } from '@/lib/exports/export-scope';
import { onExportsGenerateExhausted, runExportsGenerate } from '@/lib/jobs/runners/exports-generate';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * JPK_V7M(3) w jobie eksportu: urząd i e-mail podatnika trafiają do OBU
 * generowań, plik wysłany do R2 przechodzi oficjalny XSD. Eksport JPK_V7M
 * jest wstrzymany (#66) do przeglądu przez księgową — to ścieżka na potem.
 */

const ctx: JobContext = {
  attempt: 0,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  step: { run: async (_n, fn) => fn(), sleep: vi.fn(), sendEvent: vi.fn(), scheduleAfter: vi.fn() },
};

beforeEach(() => {
  db.office = '1433';
  db.owner = 'u-1';
  db.email = 'wlasciciel@example.test';
  db.uploads = [];
  db.invoiceLookupError = null;
});

describe('job eksportu JPK_V7M(3)', () => {
  it('plik wysłany do R2 przechodzi oficjalny XSD, z urzędem i e-mailem', async () => {
    await runExportsGenerate({ exportJobId: 'job-1' }, ctx);
    expect(db.uploads).toHaveLength(1);
    const xml = db.uploads[0]!;
    expect(xml).toContain('<KodUrzedu>1433</KodUrzedu>');
    expect(xml).toContain('<Email>wlasciciel@example.test</Email>');
    expect((await validateJpkV7m(xml)).errors).toEqual([]);
  });

  it('bez e-maila właściciela: koniec bez ponawiania, z komunikatem', async () => {
    db.email = null;
    const run = runExportsGenerate({ exportJobId: 'job-1' }, ctx);
    await expect(run).rejects.toMatchObject({ name: 'NonRetriableError' });
    await expect(run).rejects.toThrow(/e-mail podatnika/);
    expect(db.uploads).toEqual([]);
  });

  it('samochód z innego kraju UE czeka (Z-093): koniec bez ponawiania, a klient widzi powód', async () => {
    const powod = powodPojazduZUe({ data: '2026-08-18', dokument: 'RE-18' }, true);
    db.bladDanych = new PojazdZUeError(powod);
    try {
      const blad = await runExportsGenerate({ exportJobId: 'job-1' }, ctx).catch((e: unknown) => e as Error);
      expect(blad).toMatchObject({ name: 'NonRetriableError', message: powod });
      await onExportsGenerateExhausted(blad as Error, { exportJobId: 'job-1' });
      expect(db.zapisy.at(-1)).toMatchObject({ status: 'failed', error_message: powod });
    } finally {
      db.bladDanych = null;
    }
  });

  it('zakup powyżej 10 000 zł czeka na decyzję (Z-106): koniec bez ponawiania, a klient widzi powód', async () => {
    const powod = powodSrodkaTrwalego({ data: '2027-01-12', dokument: 'FV/12' }, true);
    db.bladDanych = new SrodekTrwalyError(powod);
    try {
      const blad = await runExportsGenerate({ exportJobId: 'job-1' }, ctx).catch((e: unknown) => e as Error);
      expect(blad).toMatchObject({ name: 'NonRetriableError', message: powod });
      await onExportsGenerateExhausted(blad as Error, { exportJobId: 'job-1' });
      expect(db.zapisy.at(-1)).toMatchObject({ status: 'failed', error_message: powod });
    } finally {
      db.bladDanych = null;
    }
  });

  it('spór o przyczynę korekty (Z-076): koniec bez ponawiania, a klient widzi powód', async () => {
    db.bladDanych = new SpornaKorektaVatError({ numer: 'KOR/5', numerKsef: null, dataWystawienia: '2026-08-12' }, { rodzaj: 'okres', przyczyna: 'Błędny NIP nabywcy', zOdpowiedzi: false });
    try {
      const blad = await runExportsGenerate({ exportJobId: 'job-1' }, ctx).catch((e: unknown) => e as Error);
      expect(blad).toMatchObject({ name: 'NonRetriableError', message: expect.stringContaining('KOR/5') });
      await onExportsGenerateExhausted(blad as Error, { exportJobId: 'job-1' });
      expect(db.zapisy.at(-1)).toMatchObject({ status: 'failed', error_message: (blad as Error).message });
    } finally {
      db.bladDanych = null;
    }
  });

  it('samochód załatwiony (Z-093): zadanie JPK_V7M dalej odmawia, a poza nim koszty ma tylko KPiR, w którym VAT nie ma', async () => {
    db.zalatwiony = true;
    try {
      await expect(runExportsGenerate({ exportJobId: 'job-1' }, ctx)).rejects.toMatchObject({
        name: 'NonRetriableError', message: powodVatPojazduZUe({ data: '2026-08-18', dokument: 'RE-18' }),
      });
      expect(db.uploads).toEqual([]);
    } finally {
      db.zalatwiony = false;
    }
    const wszystko = { includeIssued: true, includeReceived: true, includeCorrections: true };
    const zKosztami = Constants.public.Enums.export_format_enum.filter((f) => exportScopeFor(f, wszystko).includeExpenses);
    expect(zKosztami.sort()).toEqual(['jpk_v7m', 'kpir_excel']);
  });

  it('bez urzędu: koniec bez ponawiania', async () => {
    db.office = null;
    await expect(runExportsGenerate({ exportJobId: 'job-1' }, ctx)).rejects.toMatchObject({ name: 'NonRetriableError' });
  });

  it('DZIŚ (wstrzymany): zlecenie JPK_V7M kończy się bez pliku, z powodem', async () => {
    wstrzymanie.aktywne = true;
    try {
      const run = runExportsGenerate({ exportJobId: 'job-1' }, ctx);
      await expect(run).rejects.toMatchObject({ name: 'NonRetriableError' });
      await expect(run).rejects.toThrow(/JPK_V7M jest chwilowo wyłączony/);
      expect(db.uploads).toEqual([]);
    } finally {
      wstrzymanie.aktywne = false;
    }
  });
});

describe('e-mail podatnika = właściciel firmy', () => {
  it('jest właściciel — jego adres', async () => {
    await expect(readTaxpayerEmail(createAdminClient() as never, 'ten-1')).resolves.toBe('wlasciciel@example.test');
  });
  it('brak właściciela — null', async () => {
    db.owner = null;
    await expect(readTaxpayerEmail(createAdminClient() as never, 'ten-1')).resolves.toBeNull();
  });
});

describe('numer KSeF kosztu ze skrzynki (NrKSeF w wierszu zakupu)', () => {
  const koszt = (id: string): ExportExpense => ({
    id,
    issueDate: '2026-08-06',
    documentNumber: 'FZ/1',
    documentType: 'invoice',
    sellerName: 'Dostawca',
    sellerNip: '5252241585',
    sellerAddress: null,
    netAmount: 100,
    vatAmount: 23,
    grossAmount: 123,
    vatDeductibleAmount: 23,
    kpirColumn: 'col_13',
    categoryLabel: null,
  });

  it('koszt powiązany z fakturą dostaje jej numer, reszta null', async () => {
    const expenses = [koszt('exp-ksef'), koszt('exp-papier')];
    await attachKsefNumbers(createAdminClient() as never, 'ten-1', expenses, new Map([['exp-ksef', 'inv-9']]));
    expect(expenses.map((e) => e.ksefNumber)).toEqual(['5252241585-20260806-0100001AF629-B0', null]);
  });

  it('błąd odczytu numerów rzuca — to nie „brak numeru” (plik dostałby BFK)', async () => {
    db.invoiceLookupError = { message: 'timeout' };
    await expect(
      attachKsefNumbers(createAdminClient() as never, 'ten-1', [koszt('exp-ksef')], new Map([['exp-ksef', 'inv-9']])),
    ).rejects.toThrow(/timeout/);
  });
});
