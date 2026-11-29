import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';
import { REJESTR_PODPISANY } from './pomocnicze';

/**
 * K4 (plan kadr i płac): zapis szkicu i zatwierdzenie rachunku na warstwie
 * `lib/kadry/rachunki.ts` z bazą w pamięci (prawdziwe są silnik K3 i reguły
 * aplikacji; wyzwalacze bazy sprawdza `tests/rls-kadry-niezmiennosc.test.ts`).
 * I-17: wyłączony obszar odmawia przed dotknięciem bazy. I-9: brak oświadczenia
 * to odmowa z wyjściem i nic nie trafia do bazy.
 */

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import {
  RachunekOdmowaError,
  utworzKorekteRachunku,
  zapiszSzkicRachunku,
  zatwierdzRachunek,
  type WejscieSzkicu,
} from '@/lib/kadry/rachunki';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OSOBA = '22222222-2222-4222-8222-222222222222';
const UMOWA = '33333333-3333-4333-8333-333333333333';
const kontekst = { tenantId: TENANT };
const ZERO = { podstawaLimituSpolecznychGr: 0, kosztyAutorskieGr: 0, podstawaZaliczkiGr: 0, przychodZwolnionyGr: 0 };

function baza(osoba: Record<string, unknown> = {}, umowa: Record<string, unknown> = {}): MemoryDb {
  return memoryDb({
    kadry_osoby: [{ id: OSOBA, tenant_id: TENANT, inny_tytul: 'brak', uczen_student: false, emeryt_rencista: false, ...osoba }],
    kadry_umowy: [{ id: UMOWA, tenant_id: TENANT, osoba_id: OSOBA, typ: 'zlecenie', prawa_autorskie: null, ...umowa }],
    kadry_rachunki: [],
  });
}

const szkic = (n: Partial<WejscieSzkicu> = {}): WejscieSzkicu => ({
  umowaId: UMOWA,
  dataWyplaty: '2026-06-10',
  dataPostawieniaDoDyspozycji: null,
  przychodGr: 500_000,
  naRzeczWlasnegoPracodawcy: false,
  chorobowe: true,
  ulgaDlaMlodych: false,
  podstawaInnegoTytuluGr: null,
  minuty: null,
  dotychczasPrzed: ZERO,
  ...n,
});

const klient = (db: MemoryDb) => fakeSupabase(db) as never;

async function odmowa(p: Promise<unknown>): Promise<RachunekOdmowaError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RachunekOdmowaError) return e;
    throw e;
  }
  throw new Error('oczekiwano odmowy');
}

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('szkic rachunku', () => {
  it('liczy silnikiem K3 i zapisuje szkic z wynikiem i wejściem', async () => {
    const db = baza();
    const w = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    expect(w.rachunek.nettoGr).toBeGreaterThan(0);
    const wiersz = db.tables.kadry_rachunki[0];
    expect(wiersz).toMatchObject({ id: w.rachunekId, tenant_id: TENANT, osoba_id: OSOBA, umowa_id: UMOWA, status: 'szkic', rok: 2026, data_przychodu: '2026-06-10' });
    expect((wiersz.wynik as { nettoGr: number }).nettoGr).toBe(w.rachunek.nettoGr);
  });

  it.each([false, new Error('baza')])('I-17: wyłączony obszar (%s) odmawia przed dotknięciem bazy', async (wartosc) => {
    wlaczone.wartosc = wartosc;
    const db = baza();
    const e = await odmowa(zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY));
    expect(e.kod).toBe('kadry_wylaczone');
    expect(db.touched).toEqual([]);
  });

  it('I-9: brak oświadczeń osoby to odmowa z wyjściem, nic nie trafia do bazy', async () => {
    const db = baza({ inny_tytul: null, uczen_student: null, emeryt_rencista: null });
    const e = await odmowa(zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY));
    expect(e.kod).toBe('brak_tytulu');
    expect(e.komunikat).toMatch(/Rachunek/);
    expect(e.operator.length).toBeGreaterThan(10);
    expect(db.tables.kadry_rachunki).toEqual([]);
  });

  it('sprzeczne oświadczenia (uczeń i emeryt) to odmowa, nie wybór tytułu', async () => {
    const db = baza({ uczen_student: true, emeryt_rencista: true });
    const e = await odmowa(zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY));
    expect(e.kod).toBe('sprzeczne_oswiadczenia');
    expect(db.tables.kadry_rachunki).toEqual([]);
  });

  it('dzieło bez oznaczenia praw autorskich: brak rodzaju kosztów', async () => {
    const db = baza({}, { typ: 'dzielo', prawa_autorskie: null });
    const e = await odmowa(zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY));
    expect(e.kod).toBe('brak_rodzaju_kosztow');
  });

  it('produkcyjny rejestr bez podpisu księgowej nie liczy (niesprawdzone)', async () => {
    const e = await odmowa(zapiszSzkicRachunku(klient(baza()), kontekst, szkic()));
    expect(e.kod).toBe('niesprawdzone');
  });

  it('umowa z innej firmy: nie znaleziono, bez zapisu', async () => {
    const db = baza();
    const e = await odmowa(zapiszSzkicRachunku(klient(db), { tenantId: '99999999-9999-4999-8999-999999999999' }, szkic(), REJESTR_PODPISANY));
    expect(e.kod).toBe('nie_znaleziono');
    expect(db.tables.kadry_rachunki).toEqual([]);
  });

  it('przeliczenie istniejącego szkicu nadpisuje szkic, nie dodaje drugiego', async () => {
    const db = baza();
    const pierwszy = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    const drugi = await zapiszSzkicRachunku(klient(db), kontekst, szkic({ przychodGr: 600_000, rachunekId: pierwszy.rachunekId }), REJESTR_PODPISANY);
    expect(drugi.rachunekId).toBe(pierwszy.rachunekId);
    expect(db.tables.kadry_rachunki).toHaveLength(1);
    expect((db.tables.kadry_rachunki[0].wynik as { przychodGr: number }).przychodGr).toBe(600_000);
  });
});

describe('zatwierdzenie rachunku', () => {
  it('zatwierdza szkic, a drugie zatwierdzenie tego samego jest bezpieczne (ponowienie)', async () => {
    const db = baza();
    const { rachunekId } = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    const a = await zatwierdzRachunek(klient(db), kontekst, rachunekId, REJESTR_PODPISANY);
    expect(a.juzZatwierdzony).toBe(false);
    expect(db.tables.kadry_rachunki[0].status).toBe('zatwierdzony');
    const b = await zatwierdzRachunek(klient(db), kontekst, rachunekId, REJESTR_PODPISANY);
    expect(b.juzZatwierdzony).toBe(true);
    expect(db.tables.kadry_rachunki).toHaveLength(1);
  });

  it('szkic nieaktualny (zmiana rejestru po zapisie) nie zostaje zatwierdzony', async () => {
    const db = baza();
    const { rachunekId } = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    (db.tables.kadry_rachunki[0].wynik as { nettoGr: number }).nettoGr += 1;
    const e = await odmowa(zatwierdzRachunek(klient(db), kontekst, rachunekId, REJESTR_PODPISANY));
    expect(e.kod).toBe('szkic_nieaktualny');
    expect(db.tables.kadry_rachunki[0].status).toBe('szkic');
  });

  it('I-17: wyłączony obszar nie zatwierdza', async () => {
    const db = baza();
    const { rachunekId } = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    wlaczone.wartosc = false;
    const e = await odmowa(zatwierdzRachunek(klient(db), kontekst, rachunekId, REJESTR_PODPISANY));
    expect(e.kod).toBe('kadry_wylaczone');
    expect(db.tables.kadry_rachunki[0].status).toBe('szkic');
  });

  it('sumy narastające: drugi rachunek liczy się z dotychczasowymi zatwierdzonymi, szkice nie wchodzą', async () => {
    const db = baza();
    const a = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    // Szkic nie wchodzi do sum.
    const bezA = await zapiszSzkicRachunku(klient(db), kontekst, szkic({ dataWyplaty: '2026-07-10' }), REJESTR_PODPISANY);
    expect((db.tables.kadry_rachunki.find((r) => r.id === bezA.rachunekId)!.wejscie as { dotychczas: typeof ZERO }).dotychczas).toEqual(ZERO);
    await zatwierdzRachunek(klient(db), kontekst, a.rachunekId, REJESTR_PODPISANY);
    const po = await zapiszSzkicRachunku(klient(db), kontekst, szkic({ dataWyplaty: '2026-07-10', rachunekId: bezA.rachunekId }), REJESTR_PODPISANY);
    const dotychczas = (db.tables.kadry_rachunki.find((r) => r.id === po.rachunekId)!.wejscie as { dotychczas: typeof ZERO }).dotychczas;
    expect(dotychczas.podstawaZaliczkiGr).toBe(a.rachunek.podstawaZaliczkiGr);
    expect(dotychczas.podstawaLimituSpolecznychGr).toBe(a.rachunek.podstawaSpolecznaGr);
  });

  it('rachunek z datą wcześniejszą niż zatwierdzony: odmowa z wyjściem (kolejność dat)', async () => {
    const db = baza();
    const a = await zapiszSzkicRachunku(klient(db), kontekst, szkic({ dataWyplaty: '2026-07-10' }), REJESTR_PODPISANY);
    await zatwierdzRachunek(klient(db), kontekst, a.rachunekId, REJESTR_PODPISANY);
    const e = await odmowa(zapiszSzkicRachunku(klient(db), kontekst, szkic({ dataWyplaty: '2026-06-10' }), REJESTR_PODPISANY));
    expect(e.kod).toBe('wczesniejsza_data');
    expect(db.tables.kadry_rachunki).toHaveLength(1);
  });
});

describe('korekta zatwierdzonego rachunku (I-6)', () => {
  it('tworzy nowy szkic z odwołaniem, pierwotny zostaje nietknięty, a po zatwierdzeniu korekty sumy liczą korektę zamiast pierwotnego', async () => {
    const db = baza();
    const a = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    await zatwierdzRachunek(klient(db), kontekst, a.rachunekId, REJESTR_PODPISANY);
    const pierwotny = JSON.stringify(db.tables.kadry_rachunki[0]);
    const k = await utworzKorekteRachunku(klient(db), kontekst, a.rachunekId, szkic({ przychodGr: 450_000 }), REJESTR_PODPISANY);
    expect(JSON.stringify(db.tables.kadry_rachunki[0])).toBe(pierwotny);
    const wiersz = db.tables.kadry_rachunki.find((r) => r.id === k.rachunekId)!;
    expect(wiersz).toMatchObject({ status: 'szkic', koryguje_id: a.rachunekId });
    // Korekta liczy się bez pierwotnego rachunku w sumach narastających.
    expect((wiersz.wejscie as { dotychczas: typeof ZERO }).dotychczas).toEqual(ZERO);
    await zatwierdzRachunek(klient(db), kontekst, k.rachunekId, REJESTR_PODPISANY);
    const nastepny = await zapiszSzkicRachunku(klient(db), kontekst, szkic({ dataWyplaty: '2026-08-10' }), REJESTR_PODPISANY);
    const d = (db.tables.kadry_rachunki.find((r) => r.id === nastepny.rachunekId)!.wejscie as { dotychczas: typeof ZERO }).dotychczas;
    expect(d.podstawaZaliczkiGr).toBe(k.rachunek.podstawaZaliczkiGr);
  });

  it('nie koryguje szkicu ani rachunku, po którym zatwierdzono późniejszy', async () => {
    const db = baza();
    const a = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    const naSzkic = await odmowa(utworzKorekteRachunku(klient(db), kontekst, a.rachunekId, szkic(), REJESTR_PODPISANY));
    expect(naSzkic.kod).toBe('korygowac_mozna_zatwierdzony');
    await zatwierdzRachunek(klient(db), kontekst, a.rachunekId, REJESTR_PODPISANY);
    const b = await zapiszSzkicRachunku(klient(db), kontekst, szkic({ dataWyplaty: '2026-07-10' }), REJESTR_PODPISANY);
    await zatwierdzRachunek(klient(db), kontekst, b.rachunekId, REJESTR_PODPISANY);
    const e = await odmowa(utworzKorekteRachunku(klient(db), kontekst, a.rachunekId, szkic(), REJESTR_PODPISANY));
    expect(e.kod).toBe('pozniejsze_rachunki');
    expect(e.komunikat).toMatch(/późniejsz/);
  });

  it('szkic korekty nie przenosi się do innego roku: przeliczenie i zatwierdzenie odmawiają (zmiana_roku_korekty)', async () => {
    const db = baza();
    const a = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    await zatwierdzRachunek(klient(db), kontekst, a.rachunekId, REJESTR_PODPISANY);
    const k = await utworzKorekteRachunku(klient(db), kontekst, a.rachunekId, szkic({ przychodGr: 450_000 }), REJESTR_PODPISANY);
    const przed = JSON.stringify(db.tables.kadry_rachunki.find((r) => r.id === k.rachunekId));
    const e = await odmowa(zapiszSzkicRachunku(klient(db), kontekst, szkic({ rachunekId: k.rachunekId, dataWyplaty: '2027-02-10' }), REJESTR_PODPISANY));
    expect(e.kod).toBe('zmiana_roku_korekty');
    expect(JSON.stringify(db.tables.kadry_rachunki.find((r) => r.id === k.rachunekId))).toBe(przed);
    // Szkic korekty podmieniony poza programem (inny rok w wejściu) nie przejdzie zatwierdzenia.
    const wiersz = db.tables.kadry_rachunki.find((r) => r.id === k.rachunekId)!;
    wiersz.wejscie = { ...(wiersz.wejscie as Record<string, unknown>), dataWyplaty: '2027-02-10' };
    const z = await odmowa(zatwierdzRachunek(klient(db), kontekst, k.rachunekId, REJESTR_PODPISANY));
    expect(z.kod).toBe('zmiana_roku_korekty');
    expect(wiersz.status).toBe('szkic');
  });

  it('korekta musi dotyczyć tej samej umowy co poprawiany rachunek (zla_umowa)', async () => {
    const db = baza();
    const a = await zapiszSzkicRachunku(klient(db), kontekst, szkic(), REJESTR_PODPISANY);
    await zatwierdzRachunek(klient(db), kontekst, a.rachunekId, REJESTR_PODPISANY);
    const e = await odmowa(
      utworzKorekteRachunku(klient(db), kontekst, a.rachunekId, szkic({ umowaId: '44444444-4444-4444-8444-444444444444' }), REJESTR_PODPISANY),
    );
    expect(e.kod).toBe('zla_umowa');
    expect(db.tables.kadry_rachunki).toHaveLength(1);
  });
});
