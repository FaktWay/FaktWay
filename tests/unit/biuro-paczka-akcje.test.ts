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
vi.mock('@/lib/jobs/biuro-month-package', () => ({ wyslijZadaniePaczki: h.kolejka }));
vi.mock('@/lib/storage/r2', () => ({ getSignedOfficePackageUrl: h.podpis }));

import { linkPaczkiAction, podsumujPaczkeAction, ponowPaczkeAction, stanPaczkiAction, zlecPaczkeAction } from '@/app/actions/biuro-paczka';
import { NIEZNANY, type StanNaLiscie } from '@/lib/biuro/stan-miesiaca';
import { ActionAuthError } from '@/lib/supabase/auth-context';

const uuid = (n: number) => `00298181-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PACZKA = uuid(500);
const MIESIAC = '2026-11';
const [BIURO, DRUGIE] = [uuid(801), uuid(802)] as const;
const wiersz = (n: number, rodzaj = 'dzialalnosc') => ({ tenant_id: uuid(n), nazwa: `Firma ${n}`, nip: '1234567890', rodzaj, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null });
const etapy = { dokumenty: 'zrobione', pytania: 'zrobione', przeglad: 'zrobione', kwoty: 'otwarte' } as const;
const zatwierdzona: StanNaLiscie = { ...NIEZNANY, stan: 'do_wyslania', zatwierdzony: true, komplet: false, etapy: { ...etapy, zatwierdzenie: 'zrobione' } };
const zPytaniem: StanNaLiscie = { ...NIEZNANY, stan: 'czeka', pytania: 1, komplet: false, etapy: { ...etapy, zatwierdzenie: 'otwarte' } };

let db: HistoryDb;
/** Odpowiedzi kolejnych funkcji bazy; brak wpisu to błąd testu. */
let rpc: Record<string, { data: unknown; error: { message: string } | null }>;
const wywolania = (fn: string) => db.log.filter((w) => w.table === `rpc:${fn}`).map((w) => w.payload);
const paczka = (zmiany: Record<string, unknown> = {}) => ({
  id: PACZKA, miesiac: '2026-11-01', stan: 'czeka', wygasa_o: null, pliki: [], blad: null, utworzono_o: new Date().toISOString(), ...zmiany,
});
const klienci = (...stany: string[]) => stany.map((stan, i) => ({ id: `k${i}`, paczka_id: PACZKA, stan }));
const zaGodzin = (n: number) => new Date(Date.now() + n * 3600 * 1000).toISOString();

const WYBOR = { miesiac: MIESIAC, firmy: [uuid(1), uuid(2), uuid(3)] };
async function skrot(): Promise<string> {
  const wynik = await podsumujPaczkeAction(WYBOR);
  if (!wynik.success || !('podsumowanie' in wynik)) throw new Error('bez podsumowania');
  return wynik.podsumowanie.skrot;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = historyDb({ biuro_paczki: [], biuro_paczki_klienci: [], biura: [{ id: BIURO, nazwa: 'Biuro A' }, { id: DRUGIE, nazwa: 'Biuro B' }] });
  rpc = {
    biuro_zlec_paczke: { data: [{ paczka_id: PACZKA, nowa: true, za_miesiac: '2026-11-01' }], error: null },
    moi_klienci_biura: { data: [1, 2, 3, 4].map((n) => ({ tenant_id: uuid(n), biuro_id: BIURO })), error: null },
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

  it('klienci dwóch biur: najpierw wybór biura, potem tylko jego klienci, także przy zleceniu', async () => {
    rpc.moi_klienci_biura = { data: [1, 2, 3].map((n) => ({ tenant_id: uuid(n), biuro_id: n === 3 ? DRUGIE : BIURO })), error: null };
    const zObca = await podsumujPaczkeAction({ ...WYBOR, firmy: [...WYBOR.firmy, uuid(99)], biuro: DRUGIE });
    expect(zObca).toMatchObject({ podsumowanie: { wchodza: ['Firma 3'], bezDostepu: 1 } });
    expect(await podsumujPaczkeAction(WYBOR)).toEqual({ success: true, biura: [{ id: BIURO, nazwa: 'Biuro A' }, { id: DRUGIE, nazwa: 'Biuro B' }] });
    const wynik = await podsumujPaczkeAction({ ...WYBOR, biuro: DRUGIE });
    if (!wynik.success || !('podsumowanie' in wynik)) throw new Error('bez podsumowania');
    expect(wynik.podsumowanie).toMatchObject({ wchodza: ['Firma 3'], pominieci: [], bezDostepu: 0 });
    await zlecPaczkeAction({ ...WYBOR, biuro: DRUGIE, skrot: wynik.podsumowanie.skrot });
    expect(wywolania('biuro_zlec_paczke')).toEqual([{ p_miesiac: '2026-11-01', p_klienci: [{ tenant_id: uuid(3), powod: null }] }]);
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
    expect(wynik).toEqual({ success: true, stan: { trwa: { id: PACZKA, miesiac: MIESIAC, gotowych: 0, wszystkich: 2, utknela: false }, blad: null, gotowe: [] } });
    expect(wywolania('biuro_zlec_paczke')).toEqual([{
      p_miesiac: '2026-11-01',
      p_klienci: [{ tenant_id: uuid(1), powod: null }, { tenant_id: uuid(2), powod: 'Brakuje: odpowiedzi na 1 pytanie.' }, { tenant_id: uuid(3), powod: null }],
    }]);
    expect(h.kolejka).toHaveBeenCalledTimes(1);
    expect(h.kolejka).toHaveBeenCalledWith(PACZKA);
  });

  it('miesiąc, który trwa: odmowa, zanim serwer ułoży listę', async () => {
    const trwajacy = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Warsaw' }).slice(0, 7);
    expect(await zlecPaczkeAction({ ...WYBOR, miesiac: trwajacy, skrot: 'a'.repeat(64) })).toMatchObject({ success: false, error: expect.stringContaining('po zakończeniu miesiąca') });
    expect(h.lista).not.toHaveBeenCalled();
  });

  it('lista zmieniona po otwarciu okna: niczego nie zleca i oddaje nową', async () => {
    const stary = await skrot();
    h.stany.mockResolvedValue({ [uuid(1)]: zatwierdzona, [uuid(2)]: zatwierdzona, [uuid(3)]: zatwierdzona });
    const wynik = await zlecPaczkeAction({ ...WYBOR, skrot: stary });
    expect(wynik).toMatchObject({ success: false, podsumowanie: { wchodza: ['Firma 1', 'Firma 2', 'Firma 3'] } });
    expect(wywolania('biuro_zlec_paczke')).toEqual([]);
    expect(h.kolejka).not.toHaveBeenCalled();
  });

  it('poprzednia paczka jeszcze powstaje: ekran dostaje jej stan i zdanie, bez drugiego zadania', async () => {
    rpc.biuro_zlec_paczke = { data: [{ paczka_id: PACZKA, nowa: false, za_miesiac: '2026-10-01' }], error: null };
    db.tables.biuro_paczki = [paczka({ stan: 'trwa', miesiac: '2026-10-01' })];
    db.tables.biuro_paczki_klienci = klienci('gotowy', 'czeka');
    const wynik = await zlecPaczkeAction({ ...WYBOR, skrot: await skrot() });
    expect(wynik).toMatchObject({ success: true, stan: { trwa: { miesiac: '2026-10', gotowych: 1 } }, juzTrwa: expect.stringContaining('październik 2026') });
    expect(h.kolejka).not.toHaveBeenCalled();
  });

  it.each([['po 6 minutach czekania', 6, 'czeka', 1], ['po minucie', 1, 'czeka', 0], ['gdy zadanie już pracuje, choć nikt nie jest gotowy', 6, 'trwa', 0]])('zadanie, które zginęło: ponowienie %s', async (_opis, minut, stan, ile) => {
    db.tables.biuro_paczki = [paczka({ stan, utworzono_o: new Date(Date.now() - minut * 60_000).toISOString() })];
    db.tables.biuro_paczki_klienci = klienci('czeka', 'czeka');
    expect(await ponowPaczkeAction()).toMatchObject({ success: true, stan: { trwa: { utknela: ile === 1 } } });
    expect(h.kolejka).toHaveBeenCalledTimes(ile);
  });

  it('kolejka odmówiła: zlecenie jest zamknięte, żeby nie blokowało następnego', async () => {
    h.kolejka.mockRejectedValue(new Error('ECONNREFUSED'));
    expect((await zlecPaczkeAction({ ...WYBOR, skrot: await skrot() })).success).toBe(false);
    expect(wywolania('biuro_zamknij_paczke')).toEqual([{ p_paczka: PACZKA }]);
    // Baza też nie odpowiada: ślad zostaje w logu, a zlecenie da się ruszyć przez `ponowPaczkeAction`.
    rpc.biuro_zamknij_paczke = { data: null, error: { message: 'timeout przy zamykaniu' } };
    await zlecPaczkeAction({ ...WYBOR, skrot: await skrot() });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('zamknięcie zlecenia'), 'timeout przy zamykaniu');
  });

  it('odmowa bazy ma zdanie dla człowieka, a błąd techniczny ogólne', async () => {
    const s = await skrot();
    rpc.biuro_zlec_paczke = { data: null, error: { message: 'month_not_approved' } };
    expect(await zlecPaczkeAction({ ...WYBOR, skrot: s })).toEqual({ success: false, error: expect.stringContaining('Odśwież stronę'), koniec: true });
    rpc.biuro_zlec_paczke = { data: null, error: { message: 'canceling statement due to timeout' } };
    expect(await zlecPaczkeAction({ ...WYBOR, skrot: s })).toEqual({ success: false, error: expect.not.stringContaining('canceling') });
  });
});

describe('stan i pobranie', () => {
  const gotowa = (n: number, zmiany: Record<string, unknown> = {}) => paczka({ id: uuid(n), stan: 'gotowa', wygasa_o: zaGodzin(5), pliki: [{ nr: 1, rozmiar: 7 }], ...zmiany });
  it.each<[string, Record<string, unknown>[], string[], Record<string, unknown>]>([
    ['bez zlecenia', [], [], { trwa: null, blad: null, gotowe: [] }],
    ['w trakcie, bez pominiętych w liczniku', [paczka({ stan: 'trwa' })], ['gotowy', 'blad', 'czeka', 'pominiety'], { trwa: { gotowych: 2, wszystkich: 3 } }],
    ['gotowa', [paczka({ stan: 'gotowa', wygasa_o: zaGodzin(5), pliki: [{ nr: 1, rozmiar: 7 }] })], ['gotowy', 'blad'], { trwa: null, gotowe: [{ gotowych: 1, wszystkich: 2, pliki: [{ nr: 1, rozmiar: 7 }] }] }],
    ['po 24 godzinach', [gotowa(499, { wygasa_o: zaGodzin(-1) })], [], { gotowe: [] }],
    ['nieudana, z powodami klientów', [paczka({ stan: 'blad', blad: 'Zleć ją ponownie.', wygasa_o: zaGodzin(-1) })], ['blad', 'blad'], { blad: { powod: 'Zleć ją ponownie.', powody: [{ powod: 'Za dużo dokumentów.', ile: 2 }] }, gotowe: [] }],
    ['nieudana dawno', [paczka({ stan: 'blad', blad: 'x', wygasa_o: zaGodzin(-30) })], [], { blad: null }],
    ['nowe zlecenie nie chowa gotowych, a z tego samego miesiąca stoi najnowsza', [
      paczka({ stan: 'trwa', miesiac: '2026-09-01' }), gotowa(498, { utworzono_o: zaGodzin(-2) }), gotowa(497, { utworzono_o: zaGodzin(-3) }), gotowa(496, { miesiac: '2026-10-01', utworzono_o: zaGodzin(-4) }),
    ], ['czeka'], { trwa: { miesiac: '2026-09' }, gotowe: [{ id: uuid(498), miesiac: '2026-11' }, { id: uuid(496), miesiac: '2026-10' }] }],
  ])('%s', async (_opis, paczki, stany, oczekiwany) => {
    db.tables.biuro_paczki = paczki;
    db.tables.biuro_paczki_klienci = klienci(...stany).map((k) => ({ ...k, powod: k.stan === 'blad' ? 'Za dużo dokumentów.' : null }));
    expect(await stanPaczkiAction()).toMatchObject({ success: true, stan: oczekiwany });
  });

  it('osoba spoza biura i sesja bez drugiego kroku dostają odmowę w każdej akcji; awaria nie jest odmową', async () => {
    const s = await skrot();
    const akcje = [() => podsumujPaczkeAction(WYBOR), () => zlecPaczkeAction({ ...WYBOR, skrot: s }), stanPaczkiAction, ponowPaczkeAction, () => linkPaczkiAction({ id: PACZKA, nr: 1 })];
    h.biuro.mockResolvedValue(false);
    for (const akcja of akcje) expect(await akcja()).toMatchObject({ success: false, koniec: true });
    h.biuro.mockResolvedValue(true);
    h.sesja.mockRejectedValue(new ActionAuthError('Podaj kod.'));
    for (const akcja of akcje) expect(await akcja()).toEqual({ success: false, error: 'Podaj kod.', koniec: true });
    h.sesja.mockResolvedValue({ supabase: h.db });
    db.failures.add('biuro_paczki:select');
    expect(await stanPaczkiAction()).toEqual({ success: false, error: expect.stringContaining('Spróbujemy jeszcze raz') });
    expect([h.kolejka, h.podpis].map((f) => f.mock.calls.length)).toEqual([0, 0]);
    expect(wywolania('biuro_zlec_paczke')).toEqual([]);
  });

  it('link tylko do klucza, który oddała baza; odmowy mają zdanie i nie podpisują niczego', async () => {
    expect(await linkPaczkiAction({ id: PACZKA, nr: 1 })).toEqual({ success: true, url: 'https://magazyn.test/plik' });
    expect(h.podpis).toHaveBeenCalledWith('biura/x/paczki/y/z.zip', PACZKA, 300);
    h.podpis.mockClear();
    for (const [kod, zdanie] of [['package_expired', '24 godziny'], ['package_access_lost', 'Przygotuj nową, bez niej'], ['insufficient_role', 'Przygotuj nową']] as const) {
      rpc.biuro_pobierz_paczke = { data: null, error: { message: kod } };
      expect(await linkPaczkiAction({ id: PACZKA, nr: 1 })).toEqual({ success: false, error: expect.stringContaining(zdanie), koniec: true });
    }
    expect(h.podpis).not.toHaveBeenCalled();
  });
});
