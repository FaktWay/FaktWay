import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BRAK_POTWIERDZEN, ocenJpk } from '@/lib/biuro/ocena-jpk';
import type { DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import { sentryPrivacyOptions } from '@/lib/observability/scrub';
import { ActionAuthError } from '@/lib/supabase/auth-context';
import { UPLOAD_BODY_LIMIT_BYTES } from '@/lib/upload-limit';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-032: wgranie pliku JPK_V7M. Prawdziwe: trasa, bramka wgrań, dostęp do klienta
 * biura, odczyt pliku, odczyt faktur i porównanie. Atrapy: sesja, baza w pamięci,
 * magazyn plików i Sentry. Kogo oddaje `moi_klienci_biura`, sprawdza na bazie
 * `tests/rls-biuro-miesiac-klienta.test.ts`.
 */

const m = vi.hoisted(() => ({
  baza: null as unknown,
  flaga: true,
  przerwa: false,
  sesja: vi.fn(),
  naglowki: [] as (string | undefined)[],
  sentry: vi.fn(),
  magazyn: vi.fn(),
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [], get: () => ({ value: '00000000-0000-4000-8000-0000000000ff' }), set: () => {} }) }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: (_url: string, _klucz: string, opcje: { global?: { headers?: Record<string, string> } }) => {
    m.naglowki.push(opcje.global?.headers?.['x-active-org']);
    return m.baza;
  },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: m.sentry, captureMessage: m.sentry, addBreadcrumb: m.sentry }));
vi.mock('@aws-sdk/client-s3', async (orig) => ({ ...(await orig<object>()), S3Client: class { send = m.magazyn; } }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => m.flaga }));
vi.mock('@/lib/feature-flags/maintenance', () => ({ isMaintenanceMode: async () => m.przerwa }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({ ...(await orig<object>()), requireVerifiedUser: m.sesja }));

const { POST } = await import('@/app/api/uploads/jpk-v7m/route');

const T = '00000000-0000-4000-8000-000000000001';
const INNA = '00000000-0000-4000-8000-000000000002';
/** Zmyślony plik za listopad 2026 firmy z NIP 1234567890; pierwszy wiersz sprzedaży to faktura niżej. */
const PLIK = readFileSync(path.join(process.cwd(), 'tests/fixtures/jpk-v7m-import/bez-prefiksu.xml'), 'utf8');
/** Ten sam plik z inną deklaracją kodowania i bez komentarza przed korzeniem, który ma polskie litery w UTF-8. */
const zDeklaracja = (kodowanie: string) => `<?xml version="1.0" encoding="${kodowanie}"?>\n${PLIK.slice(PLIK.indexOf('<JPK '))}`;
const NUMER = '1234567890-20261101-0100001AF601-B1';
const faktura: Row = {
  id: '00000000-0000-4000-8000-000000000010', tenant_id: T, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: NUMER,
  internal_number: 'FV/001/11/2026', issue_date: '2026-11-02', sale_date: '2026-11-01', net_total: '1300.10', vat_total: '238.02', currency: 'PLN', origin: 'app',
  invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: [], buyer_nip: '5252241585', buyer_data: { name: 'Klient Testowy' }, seller_nip: '1234567890',
  seller_data: null, fa3_data: null, parent_invoice_id: null,
};

interface Ustawienia { klienci?: string[]; biura?: string[]; faktury?: Row[]; nip?: string; bladFaktur?: string; bladDostepu?: boolean; bladZapisu?: { code?: string; message: string }; rodzaj?: string }
const zapisy = vi.fn();
const odczyty: string[] = [];
function ustawBaze({ klienci = [T], biura = ['biuro-1'], faktury = [faktura], nip = '1234567890', bladFaktur, bladDostepu, bladZapisu, rodzaj = 'spolka' }: Ustawienia = {}) {
  const pamiec = memoryClient({ tenants: [{ id: T, nip }], biuro_klienci: [{ tenant_id: T, rodzaj }], invoices: faktury });
  m.baza = {
    auth: { getUser: async () => ({ data: { user: { id: `u-${osoba}` } }, error: null }) },
    rpc: (nazwa: string, argumenty?: unknown) => {
      if (nazwa === 'moje_biura') return Promise.resolve({ data: biura, error: null });
      if (nazwa === 'moi_klienci_biura') {
        return { eq: async () => (bladDostepu ? { data: null, error: { message: 'awaria' } } : { data: klienci.map((tenant_id) => ({ tenant_id, biuro_id: 'biuro-1', rodzaj: 'spolka' })), error: null }) };
      }
      zapisy(nazwa, argumenty);
      // Ten sam warunek co więz `biuro_kontrole_jpk_liczby_check` (00274): suma, która się nie zgadza, to błąd bazy.
      const a = argumenty as Record<string, number>;
      const suma = a.p_zgodnych! + a.p_bledow! + a.p_niezgodnych_kwot! + a.p_do_sprawdzenia! + a.p_informacji!;
      return Promise.resolve({ data: null, error: bladZapisu ?? (suma === a.p_faktur ? null : { code: '23514', message: 'liczby_check' }) });
    },
    from: (tabela: string) => {
      odczyty.push(tabela);
      const q = pamiec.from(tabela) as unknown as Record<string, unknown>;
      q.returns = () => q;
      // Wzorca LIKE po miesiącu numeru atrapa nie zna; ten filtr sprawdza `biuro-kontrola-jpk-dane.test.ts`, a zakupów tu nie ma.
      q.like = () => q;
      const or = q.or as (warunek: string) => unknown;
      // To samo w kontroli środowiska KSeF: atrapa oddaje więcej wierszy, a dokładny warunek (`nalezy`) i tak liczy kod.
      q.or = (warunek: string) => (warunek.includes('.like.') ? q : or(warunek));
      for (const zapis of ['insert', 'update', 'upsert', 'delete']) q[zapis] = (dane: unknown) => { zapisy(tabela, zapis, dane); return q; };
      if (tabela === 'invoices' && bladFaktur) q.then = (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: bladFaktur } }).then(ok);
      return q;
    },
  };
}

const ORIGIN = 'https://faktway.test';
interface Zadanie { tenantId?: string; miesiac?: string; dlugosc?: number; zapisz?: string }
/** Żądanie jak z przeglądarki; `czytane` mówi, czy ktoś sięgnął po ciało. */
async function zadanie(tresc: string | Uint8Array<ArrayBuffer>, { tenantId = T, miesiac = '2026-11', dlugosc, zapisz }: Zadanie = {}) {
  const form = new FormData();
  form.set('plik', new File([tresc], 'jpk.xml', { type: 'text/xml' }));
  if (zapisz !== undefined) form.set('zapisz', zapisz);
  const zakodowane = new Request(ORIGIN, { method: 'POST', body: form });
  const bajty = new Uint8Array(await zakodowane.arrayBuffer());
  const stan = { czytane: false };
  const body = new ReadableStream<Uint8Array>({
    pull(c) { stan.czytane = true; c.enqueue(bajty); c.close(); },
  }, { highWaterMark: 0 });
  const req = new Request(`${ORIGIN}/api/uploads/jpk-v7m?tenantId=${tenantId}&miesiac=${miesiac}`, {
    method: 'POST', body, duplex: 'half',
    headers: { origin: ORIGIN, host: 'faktway.test', 'content-type': zakodowane.headers.get('content-type')!, 'content-length': String(dlugosc ?? bajty.byteLength) },
  } as RequestInit);
  return { req, stan };
}
async function wyslij(tresc: string | Uint8Array<ArrayBuffer>, o: Zadanie = {}) {
  const { req, stan } = await zadanie(tresc, o);
  const res = await POST(req);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return { status: res.status, czytane: stan.czytane, body: (await res.json()) as { success: boolean; error?: string; dopasowanie?: DopasowanieJpk; odcisk?: string; zapisano?: boolean } };
}

const konsola = (['log', 'info', 'warn', 'error', 'debug'] as const);
let osoba = 0;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  osoba += 1;
  // Limit wgrań liczy pamięć procesu, więc każdy test ma inną osobę.
  m.sesja.mockReset().mockImplementation(async () => ({ supabase: m.baza, user: { id: `u-${osoba}`, email: null } }));
  for (const a of [m.sentry, m.magazyn, zapisy]) a.mockReset();
  m.flaga = true;
  m.przerwa = false;
  m.naglowki = [];
  odczyty.length = 0;
  for (const k of konsola) vi.spyOn(console, k).mockImplementation(() => {});
  ustawBaze();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('plik poprawny', () => {
  it('zwraca dopasowanie, z którego ekran liczy ocenę; firma jest z adresu, nie z ciasteczka', async () => {
    const { status, body } = await wyslij(PLIK);
    expect(status).toBe(200);
    const d = body.dopasowanie!;
    expect(d).toMatchObject({ miesiac: '2026-11', rodzaj: 'spolka' });
    expect(d.faktury).toHaveLength(1);
    expect(d.faktury[0]).toMatchObject({ faktura: { numerKsef: NUMER, nettoGr: 130_010, vatGr: 23_802 }, wiersze: [{ rejestr: 'sprzedaz', lp: 1, nettoGr: 130_010, vatGr: 23_802 }] });
    expect(ocenJpk(d, BRAK_POTWIERDZEN).liczby.razem).toBe(1);
    expect(m.naglowki).toEqual(expect.arrayContaining([T]));
  });

  it('plik w Windows-1250 z deklaracją czyta polskie litery w numerze dokumentu', async () => {
    const zrodlo = zDeklaracja('windows-1250').replace('KOR/002/11/2026', 'KOR/ŁÓDŹ/2');
    const zamiana: Record<string, number> = { Ł: 0xa3, Ó: 0xd3, Ź: 0x8f };
    const bajty = Uint8Array.from([...zrodlo].map((z) => zamiana[z] ?? z.charCodeAt(0)));
    const { status, body } = await wyslij(bajty);
    expect(status).toBe(200);
    expect(body.dopasowanie!.bezNumeru.map((w) => w.numerDokumentu)).toContain('KOR/ŁÓDŹ/2');
  });

  it('deklaracja kodowania wygrywa, także gdy bajty przypadkiem są poprawnym UTF-8', async () => {
    // C5 81 to „Ł” w UTF-8, a w ISO 8859-2 „Ĺ” i znak sterujący.
    const [przed, po] = zDeklaracja('ISO-8859-2').split('KOR/002/11/2026');
    const { body } = await wyslij(new Uint8Array(Buffer.concat([Buffer.from(`${przed}KOR/`), Buffer.from([0xc5, 0x81]), Buffer.from(`/2${po}`)])));
    expect(body.dopasowanie!.bezNumeru.map((w) => w.numerDokumentu)).toContain('KOR/Ĺ\x81/2');
  });
});

describe('dostęp: odmowa przed odczytem treści', () => {
  it.each<[string, () => void, number, string]>([
    ['bez sesji', () => m.sesja.mockRejectedValue(new ActionAuthError('Niezalogowany')), 401, 'Zaloguj się ponownie'],
    ['bez drugiego składnika', () => m.sesja.mockRejectedValue(new ActionAuthError('Wymagana weryfikacja dwuetapowa')), 403, 'weryfikacja dwuetapowa'],
    ['pracownik innego biura', () => ustawBaze({ klienci: [INNA] }), 403, 'Nie masz dostępu do tej firmy'],
    ['pracownik biura bez membership w firmie', () => ustawBaze({ klienci: [] }), 403, 'Nie masz dostępu do tej firmy'],
    ['klient, czyli osoba spoza biura', () => ustawBaze({ biura: [], klienci: [] }), 403, 'Panel biura jest niedostępny'],
    ['wyłączona flaga', () => { m.flaga = false; }, 403, 'Panel biura jest niedostępny'],
    ['awaria sprawdzenia dostępu', () => ustawBaze({ bladDostepu: true }), 503, 'Spróbuj ponownie'],
    ['przerwa techniczna', () => { m.przerwa = true; }, 503, 'przerwa techniczna'],
  ])('%s', async (_opis, ustaw, status, komunikat) => {
    ustaw();
    const w = await wyslij(PLIK);
    expect(w).toMatchObject({ status, czytane: false, body: { success: false } });
    expect(w.body.error).toContain(komunikat);
    expect(odczyty).toEqual([]);
  });

  it.each([['firma, która nie jest identyfikatorem', { tenantId: 'x' }, 403], ['przyszły miesiąc', { miesiac: '2027-01' }, 400], ['zły miesiąc', { miesiac: 'maj' }, 400]])('%s w adresie', async (_opis, o, status) => {
    expect(await wyslij(PLIK, o)).toMatchObject({ status, czytane: false });
  });
});

describe('odmowy mają osobne komunikaty', () => {
  it('plik ponad limit: bez odczytu treści', async () => {
    const w = await wyslij('x', { dlugosc: UPLOAD_BODY_LIMIT_BYTES + 1 });
    expect(w).toMatchObject({ status: 413, czytane: false });
    expect(w.body.error).toContain('najwyżej 10 MB');
  });

  it.each<[string, string | Uint8Array<ArrayBuffer>, Ustawienia, Zadanie, string]>([
    ['nie-XML', 'Lp;Numer\n1;FV/1', {}, {}, 'Tego pliku nie da się odczytać jako XML'],
    ['bajty, które nie są tekstem', Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00]), {}, {}, 'Nie da się odczytać znaków w tym pliku'],
    ['zły NIP', PLIK, { nip: '5252241585' }, {}, 'To plik firmy z NIP 1234567890, a wybrana firma ma NIP 5252241585'],
    ['zły miesiąc', PLIK, {}, { miesiac: '2026-10' }, 'To plik za listopad 2026, a wybrany miesiąc to październik 2026'],
  ])('%s', async (_opis, tresc, baza, adres, komunikat) => {
    ustawBaze(baza);
    const w = await wyslij(tresc, adres);
    expect(w.status).toBe(422);
    expect(w.body.error).toContain(komunikat);
    // Zły plik nie uruchamia odczytu faktur.
    expect(odczyty).not.toContain('invoices');
  });

  it('faktura bez środowiska KSeF: komunikat z wyjściem, a nie lista różnic', async () => {
    ustawBaze({ faktury: [{ ...faktura, ksef_environment: null }] });
    const w = await wyslij(PLIK);
    expect(w.status).toBe(409);
    expect(w.body.error).toContain('Napisz do nas przez Pomoc');
  });
});

describe('treść pliku zostaje w pamięci', () => {
  const wszystko = () => JSON.stringify([...konsola.flatMap((k) => vi.mocked(console[k]).mock.calls), ...m.sentry.mock.calls.map((c) => [String(c[0]), (c[0] as Error)?.stack, c[1]])]);

  it('poprawny plik: bez zapisu do bazy, magazynu, logu i Sentry', async () => {
    await wyslij(PLIK);
    for (const atrapa of [zapisy, m.magazyn, m.sentry, ...konsola.map((k) => vi.mocked(console[k]))]) expect(atrapa).not.toHaveBeenCalled();
  });

  it('błąd bazy, który cytuje numer z pliku: komunikat bez niego, w Sentry sam rodzaj błędu', async () => {
    ustawBaze({ bladFaktur: `failed to parse filter (in.(${NUMER}))` });
    const w = await wyslij(PLIK);
    expect(w.status).toBe(500);
    expect(w.body.error).toBe('Nie udało się porównać pliku z fakturami z KSeF. Spróbuj ponownie za chwilę.');
    expect(m.sentry).toHaveBeenCalledTimes(1);
    expect(wszystko()).not.toContain(NUMER);
    expect(zapisy).not.toHaveBeenCalled();
    expect(m.magazyn).not.toHaveBeenCalled();
  });

  it('ślad zapytania do bazy w Sentry nie ma numerów z pliku: filtr z adresu usuwa ustawienie wspólne', () => {
    const url = `https://db.test/rest/v1/invoices?ksef_number=in.(${NUMER})`;
    const slad = sentryPrivacyOptions.beforeBreadcrumb({ category: 'http', type: 'http', data: { url, method: 'GET', 'http.query': `?ksef_number=in.(${NUMER})` } });
    expect(JSON.stringify(slad)).not.toContain(NUMER.slice(11));
    expect(JSON.stringify(slad)).toContain('/rest/v1/invoices');
  });

  it('odmowa odczytu nie zostawia treści w logu', async () => {
    await wyslij('Lp;Numer\n1;TAJNY/1');
    expect(wszystko()).not.toContain('TAJNY');
    expect(m.sentry).not.toHaveBeenCalled();
  });
});

describe('zapis wyniku (Z-037)', () => {
  const PELNE = { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] as string[] };
  // Faktura z treścią: polskie firmy, stawka 23 % i dzień dostawy, więc po potwierdzeniach dostaje ocenę.
  const pelna: Row = {
    ...faktura, seller_data: { address: { countryCode: 'PL' } }, buyer_data: { name: 'Klient Testowy', address: { countryCode: 'PL' } },
    fa3_data: { lines: [{ vatRate: '23' }] },
  };
  const brakujaca: Row = { ...pelna, id: '00000000-0000-4000-8000-000000000011', ksef_number: '1234567890-20261103-0100001AF602-B2', internal_number: 'FV/002/11/2026', buyer_nip: '9480000096' };
  const ODCISK = '0'.repeat(64);
  const zapisz = (o: object = PELNE) => JSON.stringify({ odcisk: ODCISK, ...o });
  /** Jak ekran: najpierw porównanie, potem zapis z odciskiem tego, co biuro widziało. */
  const zapiszWynik = async (o: object = PELNE, adres: Zadanie = {}) => {
    const { body } = await wyslij(PLIK, adres);
    return wyslij(PLIK, { ...adres, zapisz: zapisz({ ...o, odcisk: body.odcisk ?? ODCISK }) });
  };

  it('zapisuje raz liczby policzone na serwerze, skrót pliku i liczbę faktur miesiąca, a oddaje to samo dopasowanie', async () => {
    ustawBaze({ faktury: [pelna, brakujaca] });
    const { status, body } = await zapiszWynik();
    expect(status).toBe(200);
    const { liczby } = ocenJpk(body.dopasowanie!, PELNE);
    expect(liczby).toMatchObject({ razem: 2, brakWPliku: 1 });
    expect(zapisy).toHaveBeenCalledExactlyOnceWith('biuro_zapisz_kontrole_jpk', {
      p_tenant: T, p_miesiac: '2026-11-01', p_tryb: 'ocena', p_faktur: 2, p_zgodnych: liczby.zgodne, p_bledow: 1, p_niezgodnych_kwot: liczby.niezgodneKwoty,
      p_do_sprawdzenia: liczby.doSprawdzenia, p_informacji: 0, p_wierszy_do_sprawdzenia: liczby.wierszeDoSprawdzenia, p_faktur_miesiaca: 2,
      p_plik_sha256: createHash('sha256').update(PLIK).digest('hex'),
    });
  });

  it('odpowiedzi biura zmieniają zapis: bez potwierdzeń i przy wyjątku nie ma błędu, tylko „do sprawdzenia”', async () => {
    for (const odpowiedzi of [BRAK_POTWIERDZEN, { ...PELNE, wyjatki: [String(brakujaca.ksef_number)] }]) {
      zapisy.mockReset();
      ustawBaze({ faktury: [brakujaca] });
      expect((await zapiszWynik(odpowiedzi)).status).toBe(200);
      expect(zapisy.mock.calls[0]![1]).toMatchObject({ p_faktur: 1, p_bledow: 0, p_do_sprawdzenia: 1 });
    }
  });

  it('potwierdzenie o korektach dochodzi do zapisu: korekta, której nie ma w pliku, to błąd dopiero po nim (Z-092)', async () => {
    const poprawiana: Row = { ...pelna, ksef_number: '1234567890-20261010-0100001AF605-B5', issue_date: '2026-10-10', sale_date: '2026-10-10', net_total: '1000.00', vat_total: '230.00', buyer_nip: '9480000096' };
    const korekta: Row = {
      ...pelna, id: '00000000-0000-4000-8000-000000000014', ksef_number: '1234567890-20261120-0100001AF606-B6', internal_number: 'KOR/001/11/2026', issue_date: '2026-11-20', sale_date: null,
      net_total: '-500.00', vat_total: '-115.00', buyer_nip: '9480000096', invoice_kind: 'correction', invoice_type: 'KOR', correction_type: 'amount_change', parent_invoice_id: poprawiana.id,
      fa3_data: { lines: [{ name: 'Opust', vatRate: '23', netAmount: -500, vatAmount: -115 }] },
    };
    for (const [korekty, liczby] of [[false, { p_bledow: 0, p_do_sprawdzenia: 1 }], [true, { p_bledow: 1, p_do_sprawdzenia: 0 }]] as const) {
      zapisy.mockReset();
      ustawBaze({ faktury: [poprawiana, korekta] });
      expect((await zapiszWynik({ ...PELNE, korekty })).status).toBe(200);
      expect(zapisy.mock.calls[0]![1]).toMatchObject({ p_faktur: 1, p_faktur_miesiaca: 1, ...liczby });
    }
  });

  // Ogólne potwierdzenie objęłoby fakturę, której biuro nie widziało.
  it.each<[string, Row[]]>([['doszła faktura', [pelna, brakujaca]], ['zmieniła się kwota', [{ ...pelna, net_total: '1300.11' }]]])('%s między porównaniem a zapisem: nic się nie zapisuje, aż biuro zobaczy nową listę', async (_opis, faktury) => {
    ustawBaze({ faktury: [pelna] });
    const { body: przed } = await wyslij(PLIK);
    ustawBaze({ faktury });
    const { status, body } = await wyslij(PLIK, { zapisz: zapisz({ ...PELNE, odcisk: przed.odcisk }) });
    expect([status, body.zapisano]).toEqual([200, false]);
    expect(body.dopasowanie!.faktury).toHaveLength(faktury.length);
    expect(zapisy).not.toHaveBeenCalled();
    expect((await wyslij(PLIK, { zapisz: zapisz({ ...PELNE, odcisk: body.odcisk }) })).body.zapisano).toBe(true);
    expect(zapisy).toHaveBeenCalledTimes(1);
  });

  it('liczby dopisane w żądaniu nie mają wpływu na zapis', async () => {
    ustawBaze({ faktury: [pelna, brakujaca] });
    await zapiszWynik();
    const uczciwy = zapisy.mock.calls[0];
    zapisy.mockReset();
    await zapiszWynik({ ...PELNE, liczby: { razem: 2, zgodne: 2, brakWPliku: 0 }, p_bledow: 0, p_zgodnych: 2, fakturMiesiaca: 0 });
    expect(zapisy.mock.calls).toEqual([uczciwy]);
  });

  it('w zapisie nie ma numeru faktury, NIP-u kontrahenta ani treści pliku', async () => {
    ustawBaze({ faktury: [pelna, brakujaca] });
    await zapiszWynik();
    const { p_tenant: _firma, p_miesiac: _miesiac, p_tryb, p_plik_sha256, ...liczby } = zapisy.mock.calls[0]![1] as Record<string, unknown>;
    expect(p_tryb).toBe('ocena');
    expect(p_plik_sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const wartosc of Object.values(liczby)) expect(Number.isInteger(wartosc)).toBe(true);
    expect(JSON.stringify(zapisy.mock.calls)).not.toMatch(/FV\/|5252241585|9480000096|Klient Testowy|JPK_V7M \(|20261101/);
    for (const atrapa of [m.magazyn, m.sentry, ...konsola.map((k) => vi.mocked(console[k]))]) expect(atrapa).not.toHaveBeenCalled();
  });

  it('działalność zapisuje samo dopasowanie: zgodne to faktury z tą samą kwotą', async () => {
    ustawBaze({ faktury: [pelna, brakujaca], rodzaj: 'dzialalnosc' });
    const { body } = await zapiszWynik(BRAK_POTWIERDZEN);
    const { liczby } = ocenJpk(body.dopasowanie!);
    expect(zapisy.mock.calls[0]![1]).toMatchObject({ p_tryb: 'dopasowanie', p_faktur: 2, p_zgodnych: liczby.tejSamejKwoty, p_bledow: 0, p_do_sprawdzenia: liczby.doSprawdzenia });
    expect(liczby.tejSamejKwoty).toBe(1);
  });

  describe.each(['spolka', 'dzialalnosc'])('liczby sumują się do liczby faktur, %s', (rodzaj) => {
    // Zgodna, brak w pliku, inna kwota (wiersz z pliku ma 238,02 zł VAT), nieznana treść i zakup spoza pliku.
    const inna: Row = { ...pelna, vat_total: '1.00' };
    const nieznana: Row = { ...brakujaca, id: '00000000-0000-4000-8000-000000000012', ksef_number: '1234567890-20261104-0100001AF603-B3', fa3_data: null };
    const zakup: Row = {
      ...pelna, id: '00000000-0000-4000-8000-000000000013', direction: 'incoming', ksef_number: '9480000096-20261105-0100001AF604-B4', seller_nip: '9480000096', buyer_nip: '1234567890',
    };
    it.each<[string, typeof PELNE]>([
      ['bez potwierdzeń', { ...PELNE, spolka: false, sprzedaz: false, zakupy: false, korekty: false }], ['z potwierdzeniami', PELNE], ['z wyjątkiem', { ...PELNE, wyjatki: [NUMER] }],
    ])('%s', async (_opis, odpowiedzi) => {
      for (const pierwsza of [pelna, inna]) {
        zapisy.mockReset();
        ustawBaze({ faktury: [pierwsza, brakujaca, nieznana, zakup], rodzaj });
        expect((await zapiszWynik(odpowiedzi)).status).toBe(200);
        expect(zapisy.mock.calls[0]![1]).toMatchObject({ p_faktur: 4, p_tryb: rodzaj === 'spolka' ? 'ocena' : 'dopasowanie' });
      }
    });
  });

  it.each<[string, string]>([['nie JSON', 'x'], ['brak odpowiedzi', '{}'], ['zły typ', zapisz({ ...PELNE, spolka: 'tak' })], ['brak odpowiedzi o korektach', zapisz({ ...PELNE, korekty: undefined })], ['puste pole', ''], ['brak odcisku', JSON.stringify(PELNE)]])('%s w polu odpowiedzi: odmowa bez zapisu i bez odczytu faktur', async (_opis, pole) => {
    expect(await wyslij(PLIK, { zapisz: pole })).toMatchObject({ status: 400, body: { success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' } });
    expect(zapisy).not.toHaveBeenCalled();
    expect(odczyty).not.toContain('invoices');
  });

  it('plik za inny miesiąc nie zostawia zapisu', async () => {
    expect((await zapiszWynik(PELNE, { miesiac: '2026-10' })).status).toBe(422);
    expect(zapisy).not.toHaveBeenCalled();
  });

  it('odmowa bazy i awaria zapisu mają własne komunikaty; do Sentry idzie sam etap', async () => {
    ustawBaze({ bladZapisu: { code: '42501', message: 'insufficient_role' } });
    expect(await zapiszWynik()).toMatchObject({ status: 403, body: { error: 'Nie masz już dostępu do tej firmy. Odśwież stronę.' } });
    expect(m.sentry).not.toHaveBeenCalled();
    ustawBaze({ bladZapisu: { code: '08006', message: `awaria ${NUMER}` } });
    expect(await zapiszWynik()).toMatchObject({ status: 500, body: { error: 'Nie udało się zapisać wyniku. Spróbuj ponownie za chwilę.' } });
    expect(String(m.sentry.mock.calls[0]![0])).toBe('Error: Kontrola JPK, zapis wyniku: Error');
    // Awaria przed zapisem mówi o porównaniu, nie o zapisie.
    ustawBaze({ bladFaktur: 'awaria' });
    expect(await zapiszWynik()).toMatchObject({ status: 500, body: { error: 'Nie udało się porównać pliku z fakturami z KSeF. Spróbuj ponownie za chwilę.' } });
    expect(zapisy).toHaveBeenCalledTimes(2);
  });
});
