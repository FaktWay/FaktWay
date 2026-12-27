import { beforeEach, describe, expect, it, vi } from 'vitest';

import { historyClient, historyDb, type HistoryDb } from './helpers/historia-ksef-baza';

/**
 * Akcje paczki miesiąca biura (Z-181): kto wejdzie, zlecenie, stan i link. Atrapą są baza (bez RLS), stany klientów,
 * kolejka i podpis linku; odmowy bazy na prawdziwym PostgREST sprawdza `tests/rls-biuro-paczka.test.ts`.
 */

const h = vi.hoisted(() => ({ db: null as unknown, sesja: vi.fn(), biuro: vi.fn(), lista: vi.fn(), stany: vi.fn(), kolejka: vi.fn(), podpis: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/auth-context', () => ({ ActionAuthError: class extends Error {}, requireVerifiedUser: h.sesja }));
vi.mock('@/lib/biuro/dostep', () => ({ maDostepDoBiura: h.biuro }));
vi.mock('@/lib/biuro/stan-miesiaca-odczyt', () => ({ czytajStanMiesiaca: h.lista }));
vi.mock('@/lib/biuro/stany-klientow', () => ({ czytajStanyKlientow: h.stany }));
vi.mock('@/lib/jobs/enqueue', () => ({ sendJobEvent: h.kolejka }));
vi.mock('@/lib/storage/r2', () => ({ getSignedOfficePackageUrl: h.podpis }));

import { linkPaczkiAction, podsumujPaczkeAction, stanPaczkiAction, zlecPaczkeAction } from '@/app/actions/biuro-paczka';
import { NIEZNANY, type StanNaLiscie } from '@/lib/biuro/stan-miesiaca';

const uuid = (n: number) => `00298181-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PACZKA = uuid(500);
const MIESIAC = '2026-11';
const wiersz = (n: number, rodzaj = 'dzialalnosc') => ({ tenant_id: uuid(n), nazwa: `Firma ${n}`, nip: '1234567890', rodzaj, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null });
const etapy = { dokumenty: 'zrobione', pytania: 'zrobione', przeglad: 'zrobione', kwoty: 'otwarte' } as const;
const zatwierdzona: StanNaLiscie = { ...NIEZNANY, stan: 'do_wyslania', zatwierdzony: true, komplet: false, etapy: { ...etapy, zatwierdzenie: 'zrobione' } };
const zPytaniem: StanNaLiscie = { ...NIEZNANY, stan: 'czeka', pytania: 1, komplet: false, etapy: { ...etapy, zatwierdzenie: 'otwarte' } };

let db: HistoryDb;
/** Odpowiedzi kolejnych funkcji bazy; brak wpisu to błąd testu. */
let rpc: Record<string, { data: unknown; error: { message: string } | null }>;
const wywolania = (fn: string) => db.log.filter((w) => w.table === `rpc:${fn}`).map((w) => w.payload);
const paczka = (zmiany: Record<string, unknown> = {}) => ({
  id: PACZKA, miesiac: '2026-11-01', stan: 'czeka', wygasa_o: null, pliki: [], blad: null, utworzono_o: '2026-12-27T08:00:00Z', ...zmiany,
});
const klienci = (...stany: string[]) => stany.map((stan, i) => ({ id: `k${i}`, paczka_id: PACZKA, stan }));
const zaGodzin = (n: number) => new Date(Date.now() + n * 3600 * 1000).toISOString();

const WYBOR = { miesiac: MIESIAC, firmy: [uuid(1), uuid(2), uuid(3)] };
async function skrot(): Promise<string> {
  const wynik = await podsumujPaczkeAction(WYBOR);
  if (!wynik.success) throw new Error(wynik.error);
  return wynik.podsumowanie.skrot;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = historyDb({ biuro_paczki: [], biuro_paczki_klienci: [] });
  rpc = {
    biuro_zlec_paczke: { data: [{ paczka_id: PACZKA, nowa: true, za_miesiac: '2026-11-01' }], error: null },
    biuro_zamknij_paczke: { data: null, error: null },
    biuro_pobierz_paczke: { data: [{ klucz: 'biura/x/paczki/y/z.zip', nazwa: 'z.zip' }], error: null },
  };
  db.rpc = (fn) => rpc[fn]!;
  h.db = historyClient(db);
  h.sesja.mockResolvedValue({ supabase: h.db });
  h.biuro.mockResolvedValue(true);
  h.lista.mockResolvedValue({ ok: true, wiersze: [wiersz(1), wiersz(2), wiersz(3), wiersz(4)] });
  h.stany.mockResolvedValue({ [uuid(1)]: zatwierdzona, [uuid(2)]: zPytaniem, [uuid(3)]: zatwierdzona, [uuid(4)]: zatwierdzona });
  h.podpis.mockResolvedValue('https://magazyn.test/plik');
});

describe('kto wejdzie do paczki', () => {
  it('tylko firmy z ekranu, pominięci z powodem z listy, a firmy bez dostępu są policzone', async () => {
    const wynik = await podsumujPaczkeAction({ ...WYBOR, firmy: [...WYBOR.firmy, uuid(99)] });
    expect(wynik).toEqual({
      success: true,
      podsumowanie: { skrot: expect.stringMatching(/^[0-9a-f]{64}$/), wchodza: ['Firma 1', 'Firma 3'], pominieci: [{ powod: 'Brakuje: odpowiedzi na 1 pytanie.', firmy: ['Firma 2'] }], bezDostepu: 1 },
    });
    expect(h.stany.mock.calls[0]![1]).toHaveLength(3);
  });

  it.each<[string, () => void, Record<string, unknown>]>([
    ['przyszły miesiąc', () => {}, { miesiac: '2099-01' }],
    ['pusta lista', () => {}, { firmy: [] }],
    ['zły identyfikator', () => {}, { firmy: ['x'] }],
    ['osoba spoza biura', () => h.biuro.mockResolvedValue(false), {}],
    ['nieudany odczyt listy', () => h.lista.mockResolvedValue({ ok: false, powod: 'odczyt' }), {}],
  ])('odmowa: %s', async (_opis, ustaw, zmiana) => {
    ustaw();
    expect((await podsumujPaczkeAction({ ...WYBOR, ...zmiana })).success).toBe(false);
  });
});

describe('zlecenie', () => {
  it('oddaje bazie listę z powodami i wysyła jedno zadanie', async () => {
    db.tables.biuro_paczki = [paczka()];
    db.tables.biuro_paczki_klienci = klienci('czeka', 'pominiety', 'czeka');
    const wynik = await zlecPaczkeAction({ ...WYBOR, skrot: await skrot() });
    expect(wynik).toEqual({ success: true, stan: { stan: 'trwa', id: PACZKA, miesiac: MIESIAC, gotowych: 0, wszystkich: 2 } });
    expect(wywolania('biuro_zlec_paczke')).toEqual([{
      p_miesiac: '2026-11-01',
      p_klienci: [{ tenant_id: uuid(1), powod: null }, { tenant_id: uuid(2), powod: 'Brakuje: odpowiedzi na 1 pytanie.' }, { tenant_id: uuid(3), powod: null }],
    }]);
    expect(h.kolejka).toHaveBeenCalledTimes(1);
    expect(h.kolejka.mock.calls[0]![0]).toMatchObject({ name: 'biuro/month-package.requested', data: { paczkaId: PACZKA } });
  });

  it('lista zmieniona po otwarciu okna: niczego nie zleca i oddaje nową', async () => {
    const stary = await skrot();
    h.stany.mockResolvedValue({ [uuid(1)]: zatwierdzona, [uuid(2)]: zatwierdzona, [uuid(3)]: zatwierdzona });
    const wynik = await zlecPaczkeAction({ ...WYBOR, skrot: stary });
    expect(wynik).toMatchObject({ success: false, podsumowanie: { wchodza: ['Firma 1', 'Firma 2', 'Firma 3'] } });
    expect(wywolania('biuro_zlec_paczke')).toEqual([]);
    expect(h.kolejka).not.toHaveBeenCalled();
  });

  it.each([
    ['nikt jeszcze niegotowy: zadanie idzie jeszcze raz, bo tamto mogło zginąć', ['czeka', 'czeka'], 1],
    ['w toku: bez drugiego zadania', ['gotowy', 'czeka'], 0],
  ])('zastane zlecenie (%s)', async (_opis, stany, ile) => {
    rpc.biuro_zlec_paczke = { data: [{ paczka_id: PACZKA, nowa: false, za_miesiac: '2026-10-01' }], error: null };
    db.tables.biuro_paczki = [paczka({ stan: 'trwa', miesiac: '2026-10-01' })];
    db.tables.biuro_paczki_klienci = klienci(...stany);
    const wynik = await zlecPaczkeAction({ ...WYBOR, skrot: await skrot() });
    expect(wynik).toMatchObject({ success: true, stan: { stan: 'trwa', miesiac: '2026-10' }, uwaga: expect.stringContaining('październik 2026') });
    expect(h.kolejka).toHaveBeenCalledTimes(ile);
  });

  it('kolejka odmówiła: zlecenie jest zamknięte, żeby nie blokowało następnego', async () => {
    h.kolejka.mockRejectedValue(new Error('ECONNREFUSED'));
    expect((await zlecPaczkeAction({ ...WYBOR, skrot: await skrot() })).success).toBe(false);
    expect(wywolania('biuro_zamknij_paczke')).toEqual([{ p_paczka: PACZKA }]);
  });

  it('odmowa bazy ma zdanie dla człowieka, a błąd techniczny ogólne', async () => {
    const s = await skrot();
    rpc.biuro_zlec_paczke = { data: null, error: { message: 'many_offices' } };
    expect(await zlecPaczkeAction({ ...WYBOR, skrot: s })).toEqual({ success: false, error: expect.stringContaining('dwóch biur') });
    rpc.biuro_zlec_paczke = { data: null, error: { message: 'canceling statement due to timeout' } };
    expect(await zlecPaczkeAction({ ...WYBOR, skrot: s })).toEqual({ success: false, error: expect.not.stringContaining('canceling') });
  });
});

describe('stan i pobranie', () => {
  it.each<[string, Record<string, unknown> | null, string[], Record<string, unknown>]>([
    ['bez zlecenia', null, [], { stan: 'brak' }],
    ['w trakcie, bez pominiętych w liczniku', { stan: 'trwa' }, ['gotowy', 'blad', 'czeka', 'pominiety'], { stan: 'trwa', gotowych: 2, wszystkich: 3 }],
    ['gotowa', { stan: 'gotowa', wygasa_o: zaGodzin(5), pliki: [{ nr: 1, rozmiar: 7 }] }, ['gotowy', 'blad'], { stan: 'gotowa', gotowych: 1, wszystkich: 2, pliki: [{ nr: 1, rozmiar: 7 }] }],
    ['po 24 godzinach', { stan: 'gotowa', wygasa_o: zaGodzin(-1), pliki: [{ nr: 1, rozmiar: 7 }] }, ['gotowy'], { stan: 'brak' }],
    ['nieudana', { stan: 'blad', blad: 'Zleć ją ponownie.', wygasa_o: zaGodzin(-1) }, [], { stan: 'blad', powod: 'Zleć ją ponownie.' }],
    ['nieudana dawno', { stan: 'blad', blad: 'x', wygasa_o: zaGodzin(-30) }, [], { stan: 'brak' }],
  ])('%s', async (_opis, wiersz, stany, oczekiwany) => {
    db.tables.biuro_paczki = wiersz ? [paczka({ id: uuid(499), utworzono_o: '2026-12-01T08:00:00Z', stan: 'trwa' }), paczka(wiersz)] : [];
    db.tables.biuro_paczki_klienci = klienci(...stany);
    expect(await stanPaczkiAction()).toMatchObject({ success: true, stan: oczekiwany });
  });

  it('link tylko do klucza, który oddała baza; odmowy mają zdanie i nie podpisują niczego', async () => {
    expect(await linkPaczkiAction({ id: PACZKA, nr: 1 })).toEqual({ success: true, url: 'https://magazyn.test/plik' });
    expect(h.podpis).toHaveBeenCalledWith('biura/x/paczki/y/z.zip', PACZKA, 300);
    h.podpis.mockClear();
    for (const [kod, zdanie] of [['package_expired', '24 godziny'], ['package_access_lost', 'Przygotuj nową, bez niej'], ['insufficient_role', 'Przygotuj nową']] as const) {
      rpc.biuro_pobierz_paczke = { data: null, error: { message: kod } };
      expect(await linkPaczkiAction({ id: PACZKA, nr: 1 })).toEqual({ success: false, error: expect.stringContaining(zdanie) });
    }
    expect(h.podpis).not.toHaveBeenCalled();
  });
});
