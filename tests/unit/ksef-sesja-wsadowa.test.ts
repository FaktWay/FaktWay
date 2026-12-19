import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KsefAuth } from '@/lib/ksef/auth';

/**
 * Krok 2.8 planu kompletnej aplikacji: sesja wsadowa KSeF (wiele faktur w jednej
 * paczce ZIP), za wyłącznikiem `ksefBatchSessionEnabled` (brak wiersza,
 * `false` albo błąd odczytu = wyłączone). R1: wysyłka masowa.
 *
 * Atrapa KSeF to globalny `fetch` (prawdziwy `ksefFetch`, prawdziwy ZIP,
 * prawdziwe szyfrowanie AES); atrapy tylko: logowanie (pamięć sesji), kolejka
 * per NIP, klucz publiczny MF (losowy klucz AES zamiast RSA) i odczyt flagi.
 * Próby na KSeF TEST nie ma: kształt odpowiedzi to dokumentacja CIRFMF z pamięci,
 * do potwierdzenia na KSeF TEST (opis PR).
 */

const KEY = randomBytes(32);
const IV = randomBytes(16);

const st = vi.hoisted(() => ({ flag: true as boolean | Error }));

vi.mock('@/lib/ksef/session-cache', () => ({
  ksefSessionCache: { getSession: async () => ({ accessToken: 'token-dostepu' }) },
}));
vi.mock('@/lib/ksef/rate-limiter', () => ({
  ksefRateLimiter: { enqueue: (_nip: string, fn: () => unknown) => fn() },
}));
vi.mock('@/lib/ksef/encryption', () => ({
  generateSessionEncryption: async () => ({
    encryptedSymmetricKey: 'klucz-rsa',
    initializationVector: IV.toString('base64'),
    symmetricKey: KEY,
    iv: IV,
  }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({
  getGlobalFlagForExecution: vi.fn(async () => {
    if (st.flag instanceof Error) throw st.flag;
    return st.flag;
  }),
}));

import {
  KsefBatchDisabledError,
  KsefBatchUploadError,
  reconcileBatchSession,
  submitInvoicesBatch,
} from '@/lib/ksef/submit-batch';

const AUTH = { type: 'token', nip: '1234567890' } as unknown as KsefAuth;
const SESSION = '20261128-SB-AAAAAAAAAA-BBBBBBBBBB-CC';
const UPLOAD_URL = 'https://magazyn.ksef.test/paczka/part1?sig=abc';

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('base64');
const xml = (n: number) => `<Faktura><P_2>FV/${n}</P_2><Opis>${'x'.repeat(n * 7)}</Opis></Faktura>`;
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `inv-${i + 1}`, xml: xml(i + 1) }));

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown; raw: Buffer | null }
let calls: Call[];
let sessionStatuses: Array<Record<string, unknown>>;
let listBody: (declared: Array<{ hash: string }>) => Record<string, unknown>;
let putStatus: number;
let batchBody: { batchFile: { fileSize: number; fileHash: string; fileParts: Array<{ ordinalNumber: number; partSize: number; partHash: string }> } } | null;
let uploaded: Array<{ ordinal: number; bytes: Buffer }>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function installFetch(partCount = 1) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body instanceof Buffer || init?.body instanceof Uint8Array ? Buffer.from(init.body as Uint8Array) : null;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method, url, headers, body, raw });

    if (url.endsWith('/sessions/batch') && method === 'POST') {
      batchBody = body;
      return json({
        referenceNumber: SESSION,
        partUploadRequests: Array.from({ length: Math.max(partCount, body.batchFile.fileParts.length) }, (_, i) => ({
          ordinalNumber: i + 1,
          method: 'PUT',
          url: UPLOAD_URL.replace('part1', `part${i + 1}`),
          headers: { 'x-ms-blob-type': 'BlockBlob' },
        })),
      }, 201);
    }
    if (url.startsWith('https://magazyn.ksef.test/') && method === 'PUT') {
      const ordinal = Number(/part(\d+)/.exec(url)?.[1]);
      uploaded.push({ ordinal, bytes: raw ?? Buffer.alloc(0) });
      return new Response(null, { status: putStatus });
    }
    if (url.endsWith(`/sessions/batch/${SESSION}/close`) && method === 'POST') return new Response(null, { status: 204 });
    if (url.endsWith(`/sessions/${SESSION}`) && method === 'GET') {
      return json(sessionStatuses.length > 1 ? sessionStatuses.shift() : sessionStatuses[0]);
    }
    if (url.includes(`/sessions/${SESSION}/invoices`) && method === 'GET') {
      return json(listBody(items(10).map((i) => ({ hash: sha(i.xml) }))));
    }
    return json({ message: `nieobsłużone ${method} ${url}` }, 500);
  }));
}

const accepted = (i: number, hash: string) => ({
  ordinalNumber: i, referenceNumber: `ref-${i}`, invoiceHash: hash, ksefNumber: `1234567890-20261128-AAAAAAAAAA-0${i}`,
  invoiceNumber: `FV/${i}`, acquisitionDate: '2026-11-28T10:00:00Z', status: { code: 200, description: 'Sukces' },
});

function decryptParts(parts: Array<{ ordinal: number; bytes: Buffer }>): Buffer {
  return Buffer.concat(
    [...parts].sort((a, b) => a.ordinal - b.ordinal).map((p) => {
      const d = createDecipheriv('aes-256-cbc', KEY, IV);
      return Buffer.concat([d.update(p.bytes), d.final()]);
    }),
  );
}

const opts = { pollIntervalMs: 0, maxPolls: 3 };
const batchPosts = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/sessions/batch'));

beforeEach(() => {
  st.flag = true;
  calls = [];
  uploaded = [];
  batchBody = null;
  putStatus = 201;
  sessionStatuses = [{ status: { code: 200, description: 'Przetwarzanie zakończone' }, invoiceCount: 3, successfulInvoiceCount: 3, failedInvoiceCount: 0 }];
  listBody = (declared) => ({ invoices: declared.slice(0, 3).map((d, i) => accepted(i + 1, d.hash)) });
  installFetch();
});
afterEach(() => vi.unstubAllGlobals());

describe('wyłącznik ksefBatchSessionEnabled', () => {
  it('wyłączony: odmowa bez jednego żądania do KSeF', async () => {
    st.flag = false;
    await expect(submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts)).rejects.toBeInstanceOf(KsefBatchDisabledError);
    expect(calls).toHaveLength(0);
  });

  it('błąd odczytu flagi to odmowa, nie zgoda', async () => {
    st.flag = new Error('baza');
    await expect(submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts)).rejects.toBeInstanceOf(KsefBatchDisabledError);
    expect(calls).toHaveLength(0);
  });
});

describe('walidacja przed pierwszym żądaniem', () => {
  it.each([
    ['pusta paczka', [] as Array<{ id: string; xml: string }>],
    ['ponad 100 faktur (jedna strona listy sesji)', items(101)],
    ['pusty XML', [{ id: 'a', xml: '  ' }]],
    ['ten sam identyfikator dwa razy', [{ id: 'a', xml: xml(1) }, { id: 'a', xml: xml(2) }]],
    ['ten sam plik dwa razy (skrót to klucz dopasowania wyniku)', [{ id: 'a', xml: xml(1) }, { id: 'b', xml: xml(1) }]],
  ])('%s: odmowa, KSeF nietknięty', async (_nazwa, wejscie) => {
    await expect(submitInvoicesBatch(wejscie, AUTH, 'test', undefined, undefined, opts)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe('wysyłka paczki', () => {
  it('jedna sesja wsadowa: otwarcie, wgranie zaszyfrowanej części, zamknięcie, wynik na fakturę', async () => {
    const hooks = { onSessionOpened: vi.fn(async () => undefined), onBatchClosed: vi.fn(async () => undefined) };
    const result = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, hooks, opts);

    expect(result.sessionReferenceNumber).toBe(SESSION);
    expect(result.outcomes.map((o) => [o.id, o.state])).toEqual([['inv-1', 'accepted'], ['inv-2', 'accepted'], ['inv-3', 'accepted']]);
    expect(result.outcomes[0]).toMatchObject({ ksefNumber: '1234567890-20261128-AAAAAAAAAA-01', invoiceReferenceNumber: 'ref-1' });

    // Dokładnie jedno otwarcie, jedno zamknięcie, jedno wgranie.
    expect(batchPosts()).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith('/close'))).toHaveLength(1);
    expect(uploaded).toHaveLength(1);

    // Otwarcie: formularz FA(3), klucz sesji i opis pliku zgodny z wgranymi bajtami.
    expect(batchBody).toMatchObject({ formCode: { systemCode: 'FA (3)', schemaVersion: '1-0E', value: 'FA' } });
    const open = batchPosts()[0].body as { encryption: { encryptedSymmetricKey: string } };
    expect(open.encryption.encryptedSymmetricKey).toBe('klucz-rsa');
    const [part] = batchBody!.batchFile.fileParts;
    expect(part.partSize).toBe(uploaded[0].bytes.length);
    expect(part.partHash).toBe(sha(uploaded[0].bytes));

    // Skrót i rozmiar całego pliku to ZIP sprzed szyfrowania; w środku trzy faktury.
    const zip = decryptParts(uploaded);
    expect(zip.subarray(0, 4).toString('hex')).toBe('504b0304');
    expect(batchBody!.batchFile.fileSize).toBe(zip.length);
    expect(batchBody!.batchFile.fileHash).toBe(sha(zip));
    for (const i of items(3)) expect(zip.includes(Buffer.from(i.xml))).toBe(true);

    // Kolejność hooków: zamiar przed plikiem, zamknięcie po wgraniu.
    expect(hooks.onSessionOpened).toHaveBeenCalledWith({ sessionReferenceNumber: SESSION });
    expect(hooks.onBatchClosed).toHaveBeenCalledWith({ sessionReferenceNumber: SESSION });
  });

  it('wgranie części nie niesie tokena dostępu (adres z podpisem idzie bez Bearer)', async () => {
    await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts);
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(Object.keys(put.headers).map((h) => h.toLowerCase())).not.toContain('authorization');
    expect(put.headers['x-ms-blob-type']).toBe('BlockBlob');
  });

  it('duża paczka dzieli się na części, każda zaszyfrowana osobno, złożenie daje ten sam ZIP', async () => {
    installFetch(2);
    listBody = (declared) => ({ invoices: declared.slice(0, 5).map((d, i) => accepted(i + 1, d.hash)) });
    sessionStatuses = [{ status: { code: 200, description: 'ok' } }];
    await submitInvoicesBatch(items(5), AUTH, 'test', undefined, undefined, { ...opts, partSizeBytes: 300 });

    const parts = batchBody!.batchFile.fileParts;
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((p) => p.ordinalNumber)).toEqual(parts.map((_, i) => i + 1));
    expect(uploaded).toHaveLength(parts.length);
    for (const p of parts) {
      const got = uploaded.find((u) => u.ordinal === p.ordinalNumber)!;
      expect(got.bytes.length).toBe(p.partSize);
      expect(sha(got.bytes)).toBe(p.partHash);
    }
    expect(sha(decryptParts(uploaded))).toBe(batchBody!.batchFile.fileHash);
  });

  it('odrzucona faktura nie psuje pozostałych; duplikat 440 niesie numer oryginału', async () => {
    listBody = (declared) => ({
      invoices: [
        accepted(1, declared[0].hash),
        { ordinalNumber: 2, referenceNumber: 'ref-2', invoiceHash: declared[1].hash, status: { code: 440, description: 'Duplikat faktury', extensions: { originalKsefNumber: '1234567890-20261101-ZZZZZZZZZZ-01' } } },
        { ordinalNumber: 3, referenceNumber: 'ref-3', invoiceHash: declared[2].hash, status: { code: 450, description: 'Błąd weryfikacji', details: ['coś'] } },
      ],
    });
    const { outcomes } = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts);
    expect(outcomes[0].state).toBe('accepted');
    expect(outcomes[1]).toMatchObject({ state: 'rejected', code: 440, isDuplicate: true, originalKsefNumber: '1234567890-20261101-ZZZZZZZZZZ-01' });
    expect(outcomes[2]).toMatchObject({ state: 'rejected', code: 450, isDuplicate: false });
    expect(JSON.stringify(outcomes[2])).not.toContain('Błąd weryfikacji');
  });

  it('wynik wciąż w toku po limicie odpytań: „w toku” z numerem sesji i bez drugiej paczki', async () => {
    sessionStatuses = [{ status: { code: 170, description: 'Sesja zamknięta, przetwarzanie' } }];
    listBody = (declared) => ({
      invoices: declared.slice(0, 3).map((d, i) => ({ ordinalNumber: i + 1, referenceNumber: `ref-${i + 1}`, invoiceHash: d.hash, status: { code: 150, description: 'w toku' } })),
    });
    const result = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts);
    expect(result.sessionReferenceNumber).toBe(SESSION);
    expect(result.outcomes.every((o) => o.state === 'processing')).toBe(true);
    expect(batchPosts()).toHaveLength(1);
  });

  it('faktury, których KSeF nie wymienił na liście, to „nieznane”, nie „odrzucone” (nie wysyłamy drugi raz)', async () => {
    listBody = (declared) => ({ invoices: [accepted(1, declared[0].hash)] });
    const { outcomes } = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts);
    expect(outcomes.map((o) => o.state)).toEqual(['accepted', 'unknown', 'unknown']);
  });

  it('odrzucenie całej sesji (kod 4xx, pusta lista): każda faktura dostaje kod sesji', async () => {
    sessionStatuses = [{ status: { code: 445, description: 'Błąd weryfikacji, brak poprawnych faktur' } }];
    listBody = () => ({ invoices: [] });
    const { outcomes } = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts);
    expect(outcomes.every((o) => o.state === 'session-rejected' && o.code === 445)).toBe(true);
  });

  it('zaakceptowana bez numeru KSeF to „nieznane”', async () => {
    listBody = (declared) => ({ invoices: declared.slice(0, 3).map((d, i) => ({ ...accepted(i + 1, d.hash), ksefNumber: null })) });
    const { outcomes } = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts);
    expect(outcomes.every((o) => o.state === 'unknown')).toBe(true);
  });
});

describe('awarie przed ukończeniem wysyłki', () => {
  it('hook zamiaru rzuca: nic nie jest wgrane ani zamknięte', async () => {
    const hooks = { onSessionOpened: vi.fn(async () => { throw new Error('zapis zamiaru'); }) };
    await expect(submitInvoicesBatch(items(3), AUTH, 'test', undefined, hooks, opts)).rejects.toThrow('zapis zamiaru');
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(calls.some((c) => c.url.endsWith('/close'))).toBe(false);
  });

  it('wgranie części odrzucone: błąd z numerem sesji, bez zamknięcia i bez ponownego otwarcia', async () => {
    putStatus = 503;
    const err = await submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KsefBatchUploadError);
    expect((err as KsefBatchUploadError).sessionReferenceNumber).toBe(SESSION);
    expect(calls.some((c) => c.url.endsWith('/close'))).toBe(false);
    expect(batchPosts()).toHaveLength(1);
  });

  it('adres wgrania spoza HTTPS jest odrzucony przed wgraniem', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url, headers: {}, body: null, raw: null });
      if (url.endsWith('/sessions/batch')) {
        return json({ referenceNumber: SESSION, partUploadRequests: [{ ordinalNumber: 1, method: 'PUT', url: 'http://magazyn.ksef.test/p1', headers: {} }] }, 201);
      }
      return json({}, 500);
    }));
    await expect(submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts)).rejects.toBeInstanceOf(KsefBatchUploadError);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('KSeF zwraca inną liczbę adresów niż zadeklarowane części: odmowa przed wgraniem', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? 'GET', url, headers: {}, body: null, raw: null });
      if (url.endsWith('/sessions/batch')) return json({ referenceNumber: SESSION, partUploadRequests: [] }, 201);
      return json({}, 500);
    }));
    await expect(submitInvoicesBatch(items(3), AUTH, 'test', undefined, undefined, opts)).rejects.toBeInstanceOf(KsefBatchUploadError);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });
});

describe('uzgodnienie po numerze sesji (ponowienie zadania)', () => {
  it('tylko odczyty: bez otwierania, wgrywania i zamykania sesji', async () => {
    const result = await reconcileBatchSession(
      SESSION, items(3).map((i) => ({ id: i.id, hash: sha(i.xml) })), AUTH, 'test', undefined, opts,
    );
    expect(result.outcomes.map((o) => o.state)).toEqual(['accepted', 'accepted', 'accepted']);
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('nie sprawdza flagi: wyłączenie w trakcie nie zostawia wysłanych faktur bez wyniku', async () => {
    st.flag = false;
    const result = await reconcileBatchSession(
      SESSION, items(3).map((i) => ({ id: i.id, hash: sha(i.xml) })), AUTH, 'test', undefined, opts,
    );
    expect(result.outcomes).toHaveLength(3);
  });
});
