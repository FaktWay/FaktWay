import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { KsiegaTelefonuOdpowiedz } from '@/lib/api/mobile/kontrakt-ksiegi';
import { fakePostgrest } from '../helpers/fake-postgrest';

/**
 * Z-074, cała droga: brak i pytanie w księdze telefonu, odpowiedź, kwota w miesiącu
 * końca okresu i zmiana odpowiedzi. Prawdziwe: `ledgerForMobile`, `answerFromMobile`,
 * zapis, odczyt i silnik ewidencji; atrapy: baza w pamięci (z filtrami), wyłącznik
 * i funkcja bazy 00260 (jej zasady sprawdza tests/rls-odpowiedzi-ksiegowe).
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => false }));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({ czyKsiegowoscWlaczona: async () => ({ wlaczony: true }), statusObszaru: () => ({ wlaczony: true }) }));

import { answerFromMobile } from '@/lib/api/mobile/ksiegowosc-zapisy';
import { ledgerForMobile } from '@/lib/api/mobile/ksiegowosc-ksiegi';

const FIRMA = 'aaaaaaaa-0000-4000-8000-000000000001';
const FAKTURA = 'ffffffff-0000-4000-8000-000000000001';
const SZABLON = 'ffffffff-0000-4000-8000-0000000000b1';
type Wiersz = Record<string, unknown>;

let tabele: Record<string, Wiersz[]>;
const rpc = vi.fn(async (_nazwa: string, p: Wiersz) => {
  const wiersz = { id: `o-${String(p.p_dotyczy_id)}`, tenant_id: p.p_firma, rodzaj: p.p_rodzaj, dotyczy: p.p_dotyczy, dotyczy_id: p.p_dotyczy_id, odpowiedz: p.p_odpowiedz };
  tabele.odpowiedzi_ksiegowe = [...tabele.odpowiedzi_ksiegowe!.filter((w) => w.id !== wiersz.id), wiersz];
  return { data: { status: 'saved' }, error: null as null | { message: string } };
});

const faktura = (z: Wiersz = {}): Wiersz => ({
  id: FAKTURA, tenant_id: FIRMA, direction: 'outgoing', ksef_status: 'accepted', ksef_environment: process.env.KSEF_ENV, internal_number: 'FV/10/2026', ksef_number: 'ksef-1',
  issue_date: '2026-10-28', sale_date: '2026-10-28', net_total: 8_000, invoice_kind: 'regular', invoice_type: 'VAT', advance_invoice_ids: null, parent_invoice_id: null, correction_cause: null,
  currency: 'PLN', buyer_data: { nip: '1234567890' }, origin: null, fa3_data: {}, recurring_invoice_id: SZABLON, recurring_period: '2026-Q4', ...z,
});

function dzwoniacy(rola = 'owner'): MobileCaller {
  const baza = fakePostgrest(tabele as never) as unknown as { from(t: string): { or(f: string): unknown; lte?: unknown } };
  const db = {
    rpc,
    from(t: string) {
      const q = baza.from(t);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      return q;
    },
  } as unknown as SupabaseClient;
  return { headers: {}, org: { tenantId: FIRMA, role: rola }, db, user: { id: 'u1' } } as unknown as MobileCaller;
}
const ksiega = async (miesiac: string) =>
  (await (await ledgerForMobile(dzwoniacy(), new Request(`https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=${miesiac}`))).json()) as KsiegaTelefonuOdpowiedz;
const PYTANIE = { miesiac: '2026-10', rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: FAKTURA, odpowiedz: { okres: 'inny', od: '2026-10-01', do: '2026-11-30' } as Record<string, string> };
const odpowiedz = (body: unknown, rola?: string) =>
  answerFromMobile(dzwoniacy(rola), new Request('https://x.test/api/mobile/v1/ksiegowosc/odpowiedzi', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-14T09:00:00Z') });
  rpc.mockClear();
  tabele = {
    invoices: [faktura()],
    odpowiedzi_ksiegowe: [],
    tax_profiles: [{ id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null, najem: false, zus_inne_osoby: 'nie', zus_wylaczenie_ulg: null }],
  };
});
afterEach(() => void vi.useRealTimers());

describe('pytanie w księdze i odpowiedź z telefonu', () => {
  it('księga bez odpowiedzi ma zdanie o braku i pytanie z polami; po odpowiedzi jest kwota w miesiącu końca okresu', async () => {
    const przed = await ksiega('2026-10');
    expect(przed).toMatchObject({ sumy: null, braki: [expect.stringContaining('Faktura FV/10/2026 jest fakturą cykliczną, a nie wiadomo, za jaki okres')] });
    expect(przed.pytania).toMatchObject([{ dotyczyId: FAKTURA, odpowiedz: null }]);

    const r = await odpowiedz(PYTANIE);
    expect([r.status, await r.json()]).toEqual([201, { zapisano: true }]);
    expect(rpc).toHaveBeenCalledWith('odpowiedz_ksiegowa_zapisz', { p_firma: FIRMA, p_rodzaj: 'okres_uslugi', p_dotyczy: 'faktura', p_dotyczy_id: FAKTURA, p_odpowiedz: PYTANIE.odpowiedz });
    expect(await ksiega('2026-10')).toMatchObject({ braki: [], wiersze: [] });
    const listopad = await ksiega('2026-11');
    expect(listopad.sumy?.at(-1)).toEqual({ podpis: 'Razem', kwotaGr: 8_000_00 });
    // Zmiana: pytanie zostaje z zapisaną odpowiedzią, więc aplikacja umie ją pokazać i poprawić.
    expect(listopad.pytania).toMatchObject([{ odpowiedz: PYTANIE.odpowiedz, odpowiedzTekst: 'Za okres od 01.10.2026 do 30.11.2026' }]);
    expect((await odpowiedz({ ...PYTANIE, miesiac: '2026-11', odpowiedz: { okres: 'wystawienia' } })).status).toBe(201);
    expect((await ksiega('2026-10')).sumy?.at(-1)?.kwotaGr).toBe(8_000_00);
  });

  it('Z-132: jedno pytanie o noclegi, odpowiedź „tak” i kwoty w miesiącach sprzedaży; zapis tylko z listy i tylko dla swojej firmy', async () => {
    const nocleg = (nr: number, dzien: string) => faktura({ id: `ffffffff-0000-4000-8000-0000000001${nr}`, internal_number: `N/${nr}`, ksef_number: `ksef-${nr}`, issue_date: dzien, sale_date: dzien, recurring_invoice_id: null, recurring_period: null });
    tabele.invoices = [nocleg(10, '2026-10-05'), nocleg(11, '2026-10-20'), nocleg(12, '2026-11-03')];
    Object.assign(tabele.tax_profiles![0]!, { najem: true, stawka_domyslna: 850 });
    const pytanie = { miesiac: '2026-10', rodzaj: 'noclegi', dotyczy: 'firma', dotyczyId: FIRMA, odpowiedz: { doby: 'tak' } as Record<string, string> };
    expect((await ksiega('2026-10')).pytania).toMatchObject([{ rodzaj: 'noclegi', dotyczy: 'firma', dotyczyId: FIRMA, odpowiedz: null }]);

    for (const zla of [{ odpowiedz: { doby: 'moze' } }, { odpowiedz: { okres: 'nie' } }, { dotyczy: 'faktura' }, { dotyczyId: FAKTURA }, { rodzaj: 'okres_uslugi', odpowiedz: { okres: 'nie' } }]) {
      expect((await odpowiedz({ ...pytanie, ...zla })).status, JSON.stringify(zla)).toBe(422);
    }
    expect(rpc).not.toHaveBeenCalled();

    expect((await odpowiedz(pytanie)).status).toBe(201);
    expect(rpc).toHaveBeenCalledWith('odpowiedz_ksiegowa_zapisz', { p_firma: FIRMA, p_rodzaj: 'noclegi', p_dotyczy: 'firma', p_dotyczy_id: FIRMA, p_odpowiedz: { doby: 'tak' } });
    // Kwot najmu klient nie widzi (Z-018), więc zamiast sumy są zdania o zasłoniętych wierszach, już bez pytania o okres.
    const po = await ksiega('2026-10');
    expect(po.braki.join()).not.toContain('nie wiadomo, za jaki okres');
    expect(po.pytania).toMatchObject([{ rodzaj: 'noclegi', odpowiedz: { doby: 'tak' }, odpowiedzTekst: 'Tak, tylko pobyty na doby' }]);

    // „Nie” zostawia pytania przy fakturach, a to o noclegi stoi za nimi.
    expect((await odpowiedz({ ...pytanie, odpowiedz: { doby: 'nie' } })).status).toBe(201);
    expect((await ksiega('2026-10')).pytania!.map((x) => x.rodzaj)).toEqual(['okres_uslugi', 'okres_uslugi', 'okres_uslugi', 'noclegi']);
  });
});
