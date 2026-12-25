import type { SupabaseClient } from '@supabase/supabase-js';
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { KsiegaTelefonuOdpowiedz } from '@/lib/api/mobile/kontrakt-ksiegi';
import { brakiOkresuFaktury, odczytajOdpowiedzOkres, type OdpowiedzOkres } from '@/lib/ksiegowosc/pytania';

/**
 * Z-074: pytania programu w kontrakcie telefonu. Prawdziwe: `ledgerForMobile`,
 * `answerFromMobile`, zapis i zasady pytań (`okresyFaktur`, `pytania.ts`); atrapy:
 * odczyt księgi z jedną fakturą kwartalną, wyłącznik i funkcja bazy 00260 (jej zasady
 * sprawdza tests/rls-odpowiedzi-ksiegowe). Kwoty po odpowiedzi: `ksiegowosc-okres-uslugi`.
 * Bramkę tokenu trasy sprawdza `mobile-api-ksiegowosc-zapisy.test.ts`.
 */

const m = vi.hoisted(() => ({ biuro: false, wlaczona: true, kpir: true, forma: 'ryczalt', wywolania: [] as unknown[], odczyt: null as null | ((rok: number) => Promise<Record<string, unknown>>) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro }));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({ czyKsiegowoscWlaczona: async () => ({ wlaczony: m.wlaczona }), statusObszaru: () => ({ wlaczony: m.kpir }) }));

vi.mock('@/lib/ksiegowosc/ewidencja-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajEwidencje: async (_c: unknown, t: string, rok: number, opcje: object) => (m.wywolania.push(['ewidencja', t, rok, opcje]), m.odczyt!(rok)),
}));
vi.mock('@/lib/ksiegowosc/kpir-dane', async (orig) => ({
  ...(await orig<object>()),
  czytajKpir: async (_c: unknown, t: string, rok: number, opcje: object) => (m.wywolania.push(['kpir', t, rok, opcje]), m.odczyt!(rok)),
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<object>()),
  czytajWersjeProfilu: async () => [{ id: 'p1', validFrom: '2026-01-01', forma: m.forma, stawkaDomyslna: m.forma === 'ryczalt' ? 1200 : null, zusEtap: 'pelny', zusOd: null, chorobowe: false, nrsZus: null, najem: false }],
}));

import { okresyFaktur, zakresFaktur } from '@/lib/ksiegowosc/pytania-dane';
import { KOMUNIKAT_SRODOWISKO } from '@/lib/ksiegowosc/ewidencja-dane';
import { answerFromMobile } from '@/lib/api/mobile/ksiegowosc-zapisy';
import { ledgerForMobile } from '@/lib/api/mobile/ksiegowosc-ksiegi';

const FIRMA = 'aaaaaaaa-0000-4000-8000-000000000001';
const FAKTURA = 'ffffffff-0000-4000-8000-000000000001';
const SZABLON = 'ffffffff-0000-4000-8000-0000000000b1';
type Wiersz = Record<string, unknown>;

const FV = { numer: 'FV/10/2026', dataWystawienia: '2026-10-28', dataSprzedazy: '2026-10-28' };
let zapisane: Map<string, OdpowiedzOkres>;
const rpc = vi.fn(async (_nazwa: string, p: Wiersz) => {
  const o = odczytajOdpowiedzOkres(String(p.p_dotyczy), p.p_odpowiedz);
  if (!o.ok) throw new Error(o.komunikat);
  zapisane.set(`${String(p.p_dotyczy)}:${String(p.p_dotyczy_id)}`, o.odpowiedz);
  return { data: { status: 'saved' } as { status: string; code?: string }, error: null as null | { message: string } };
});
m.odczyt = async (rok) => {
  const dokument = { ...FV, id: FAKTURA, rodzaj: 'faktura' as const, najem: false, szablon: SZABLON, okresCykliczny: '2026-Q4', okresZPliku: null };
  const { okresy, pytania } = await okresyFaktur(FIRMA, { rok, przeczytane: zakresFaktur(rok), uslugiZaOkres: false }, [dokument], [], zapisane, new Set());
  const braki = (brakiOkresuFaktury({ ...FV, okres: okresy.get(FAKTURA) ?? null }, FV.dataWystawienia) ?? []).map((b) => ({ ...b, dokument: FV.numer }));
  return { ok: true, faktury: [], ewidencja: { rok, wiersze: [], braki, pominiete: [], ryczaltWRoku: true }, kpir: { rok, wiersze: [], braki, pominiete: [] }, wpisy: [], spisy: [], wersje: [], pytania };
};

const dzwoniacy = (rola = 'owner') => ({ headers: {}, org: { tenantId: FIRMA, role: rola }, db: { rpc } as unknown as SupabaseClient, user: { id: 'u1' } }) as unknown as MobileCaller;
const ksiega = async (miesiac: string) =>
  (await (await ledgerForMobile(dzwoniacy(), new Request(`https://x.test/api/mobile/v1/ksiegowosc/ewidencja?miesiac=${miesiac}`))).json()) as KsiegaTelefonuOdpowiedz;
const PYTANIE = { miesiac: '2026-10', rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: FAKTURA, odpowiedz: { okres: 'inny', od: '2026-10-01', do: '2026-11-30' } as Record<string, string> };
const odpowiedz = (body: unknown, rola?: string) =>
  answerFromMobile(dzwoniacy(rola), new Request('https://x.test/api/mobile/v1/ksiegowosc/odpowiedzi', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
const blad = async (r: Response) => ((await r.json()) as { error: { code: string; field?: string; message: string } }).error;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-14T09:00:00Z') });
  rpc.mockClear();
  Object.assign(m, { biuro: false, wlaczona: true, kpir: true, forma: 'ryczalt', wywolania: [] });
  zapisane = new Map();
});
afterEach(() => void vi.useRealTimers());

describe('pytanie w księdze i odpowiedź z telefonu', () => {
  it('księga bez odpowiedzi ma zdanie o braku i pytanie z polami; po odpowiedzi braku nie ma, a pytanie zostaje do zmiany', async () => {
    const przed = await ksiega('2026-10');
    expect(przed).toMatchObject({ sumy: null, braki: [expect.stringContaining('Faktura FV/10/2026 jest fakturą cykliczną, a nie wiadomo, za jaki okres')] });
    expect(przed.pytania).toEqual([
      {
        rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: FAKTURA, tytul: 'Faktura FV/10/2026 z 28.10.2026', tresc: expect.stringContaining('Za jaki okres'), odpowiedz: null, odpowiedzTekst: null,
        pola: [
          {
            klucz: 'okres', rodzaj: 'wybor', etykieta: 'Okres',
            opcje: [
              { wartosc: 'wystawienia', nazwa: 'Za miesiąc wystawienia (październik 2026)' }, { wartosc: 'poprzedni', nazwa: 'Za poprzedni miesiąc (wrzesień 2026)' },
              { wartosc: 'nastepny', nazwa: 'Za następny miesiąc (listopad 2026)' }, { wartosc: 'inny', nazwa: 'Za inny okres' }, { wartosc: 'nie', nazwa: 'To nie jest usługa za okres' },
            ],
          },
          { klucz: 'od', kluczDo: 'do', rodzaj: 'okres', etykieta: 'Okres usługi', gdy: { klucz: 'okres', wartosc: 'inny' } },
        ],
      },
    ]);

    const r = await odpowiedz(PYTANIE);
    expect([r.status, await r.json()]).toEqual([201, { zapisano: true }]);
    expect(rpc).toHaveBeenCalledWith('odpowiedz_ksiegowa_zapisz', { p_firma: FIRMA, p_rodzaj: 'okres_uslugi', p_dotyczy: 'faktura', p_dotyczy_id: FAKTURA, p_odpowiedz: PYTANIE.odpowiedz });
    expect((await ksiega('2026-10')).braki).toEqual([]);
    const listopad = await ksiega('2026-11');
    // Zmiana: pytanie zostaje z zapisaną odpowiedzią, więc aplikacja umie ją pokazać i poprawić.
    expect(listopad.pytania).toMatchObject([{ odpowiedz: PYTANIE.odpowiedz, odpowiedzTekst: 'Za okres od 01.10.2026 do 30.11.2026' }]);
    expect((await odpowiedz({ ...PYTANIE, miesiac: '2026-11', odpowiedz: { okres: 'wystawienia' } })).status).toBe(201);
    expect((await ksiega('2026-10')).pytania).toMatchObject([{ odpowiedz: { okres: 'wystawienia' } }]);
  });

  it('starsza aplikacja czyta te same pola co dotąd: braki to zdania, a lista pytań jest osobnym polem', async () => {
    const { pytania, ...dotad } = await ksiega('2026-10');
    expect(pytania).toHaveLength(1);
    expect(Object.keys(dotad).sort()).toEqual([
      'braki', 'dzis', 'formularz', 'komunikat', 'miesiac', 'miesiace', 'mozeEdytowac', 'plik', 'podpisSum', 'pominiete', 'rodzaj', 'spisy', 'sumy', 'uwaga', 'wiersze', 'wlaczona', 'wpisyReczne',
    ]);
    expect(dotad.braki.every((b) => typeof b === 'string')).toBe(true);
  });

  it('zapis przyjmuje tylko odpowiedzi z listy na pytanie z tego miesiąca', async () => {
    for (const [zmiana, pole] of [
      [{ odpowiedz: { okres: 'kiedys' } }, 'okres'],
      [{ odpowiedz: { okres: 'inny', od: '2026-10-01', do: '2027-10-01' } }, 'do'],
      [{ odpowiedz: { okres: 'inny', od: '2072-10-01', do: '2072-10-31' } }, 'do'],
      [{ dotyczyId: 'ffffffff-0000-4000-8000-000000000009' }, undefined],
      [{ dotyczy: 'szablon', dotyczyId: SZABLON, odpowiedz: { okres: 'nie' } }, undefined],
      [{ miesiac: '2026-03' }, undefined],
      [{ rodzaj: 'inne_pytanie' }, undefined],
      // Z-076: przy tej fakturze program pyta o okres, więc odpowiedź o korektę nie może się pod nią zapisać.
      [{ rodzaj: 'korekta', odpowiedz: { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' } }, undefined],
    ] as const) {
      const r = await odpowiedz({ ...PYTANIE, ...zmiana });
      expect(r.status, JSON.stringify(zmiana)).toBe(422);
      expect(await blad(r)).toMatchObject({ code: 'ledger_refused', ...(pole ? { field: pole } : {}) });
    }
    for (const zle of [{ ...PYTANIE, obce: 1 }, { ...PYTANIE, miesiac: '2026-13' }, { ...PYTANIE, odpowiedz: { okres: 1 } }]) expect((await odpowiedz(zle)).status).toBe(400);
    for (const rola of ['member', 'accountant']) expect((await odpowiedz(PYTANIE, rola)).status).toBe(403);
    m.wlaczona = false;
    expect((await odpowiedz(PYTANIE)).status).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(['ryczalt', 'skala', 'liniowy'])('%s: zapis szuka pytania tym samym odczytem i z tymi samymi opcjami co ekran, także przy fakturze z poprzedniego roku', async (forma) => {
    m.forma = forma;
    expect((await ksiega('2026-10')).pytania).toHaveLength(1);
    expect((await odpowiedz(PYTANIE)).status).toBe(201);
    // Faktura z października 2026 może mieć okres kończący się w 2027 r., więc pytanie stoi też tam.
    vi.setSystemTime(new Date('2027-02-14T09:00:00Z'));
    zapisane = new Map();
    expect((await ksiega('2027-01')).pytania).toMatchObject([{ dotyczyId: FAKTURA, odpowiedz: null }]);
    expect((await odpowiedz({ ...PYTANIE, miesiac: '2027-01' })).status).toBe(201);
    const [ekran, zapis, ekran27, zapis27] = m.wywolania;
    expect([zapis, zapis27]).toEqual([ekran, ekran27]);
    expect(ekran).toEqual([forma === 'ryczalt' ? 'ewidencja' : 'kpir', FIRMA, 2026, { wersje: expect.any(Array) }]);
  });

  it('KPiR wyłączona w kodzie: księgi nie widać i odpowiedzi nie da się zapisać; ryczałtu to nie dotyczy', async () => {
    m.kpir = false;
    expect((await odpowiedz(PYTANIE)).status).toBe(201);
    rpc.mockClear();
    m.forma = 'skala';
    expect((await ksiega('2026-10')).pytania).toEqual([]);
    expect((await blad(await odpowiedz(PYTANIE))).message).toBe('KPiR w module księgowości jest chwilowo niedostępna dla tej firmy.');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('firma z biurem: bez pytania i bez zapisu; odmowa bazy to błąd do ponowienia', async () => {
    m.biuro = true;
    expect((await ksiega('2026-10')).pytania).toEqual([]);
    expect((await blad(await odpowiedz(PYTANIE))).message).toContain('liczy biuro rachunkowe');
    expect(rpc).not.toHaveBeenCalled();
    m.biuro = false;
    rpc.mockResolvedValueOnce({ data: { status: 'refused' }, error: null });
    await expect(odpowiedz(PYTANIE)).rejects.toThrow();
    const odczyt = m.odczyt;
    m.odczyt = async () => ({ ok: false, komunikat: KOMUNIKAT_SRODOWISKO });
    expect((await blad(await odpowiedz(PYTANIE))).message).toBe(KOMUNIKAT_SRODOWISKO);
    m.odczyt = odczyt;
    // Faktura zniknęła między odczytem a zapisem: ponowienie nic nie da.
    rpc.mockResolvedValueOnce({ data: { status: 'refused', code: 'not_found' }, error: null });
    expect((await odpowiedz(PYTANIE)).status).toBe(422);
  });

  it('w przeglądarce klient widzi samo zdanie: pola odpowiedzi ma tylko strona korekty, na jedno pytanie o nią (Z-076)', () => {
    const pliki = readdirSync('app/(dashboard)', { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    expect(pliki.length).toBeGreaterThan(100);
    expect(pliki.filter((f) => /pytaniaMiesiaca|pytanieDlaTelefonu|pytanieOKorekteDlaTelefonu|zapiszOdpowiedz/.test(readFileSync(`app/(dashboard)/${f}`, 'utf8')))).toEqual(['invoices/[id]/page.tsx']);
    const wolajace = ['app', 'components'].flatMap((k) =>
      readdirSync(k, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && readFileSync(`${k}/${f}`, 'utf8').includes('odpowiedzOKorekteAction')).map((f) => `${k}/${f}`),
    );
    expect(wolajace.sort()).toEqual(['app/actions/ksiegowosc-ewidencja.ts', 'components/ksiegowosc/pytanie-o-korekte-form.tsx']);
    // Strona pokazuje tylko pytanie o korektę, a jej akcja nie przyjmuje innego rodzaju (`pytanie-o-korekte-strona`).
    expect(readFileSync('app/(dashboard)/invoices/[id]/page.tsx', 'utf8')).not.toMatch(/zapiszOdpowiedz|pytaniaMiesiaca|pytanieDlaTelefonu|okres_uslugi|noclegi/);
  });
});
