import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';
import { KONFIGURACJA_MAGAZYNU, bladMagazynu, klientMagazynu, nowyMagazyn, type Magazyn } from '../helpers/magazyn-atrapa';

/**
 * Z-055: po resecie danych demo w magazynie zostaje tylko bieżące logo biura demo.
 * Prawdziwe są zadanie i `lib/storage`; atrapą jest magazyn S3, baza w pamięci i samo
 * przywracanie dokumentów (na prawdziwej bazie: `tests/rls-biuro-demo-reset.test.ts`).
 */
const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  magazyn: null as unknown as Magazyn,
  maMagazyn: true,
  /** Co dzieje się w trakcie przywracania danych. */
  wTrakcie: () => {},
  kroki: [] as string[],
}));
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ ...fakeSupabase(m.db), auth: { admin: { getUserById: async (id: string) => ({ data: { user: { id } }, error: null }) } } }),
}));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({ czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));
vi.mock('@/lib/jobs/enqueue', () => ({
  withJobsTransaction: (praca: (tx: unknown) => Promise<unknown>) => praca({ executeSql: async () => ({ rows: [{ wolne: true }] }) }),
}));
vi.mock('@/lib/demo/biuro/zalozenie', async (oryginal) => ({
  ...(await oryginal<object>()),
  przywrocFirmy: async () => { m.kroki.push('firmy'); },
}));
vi.mock('@/lib/demo/biuro/dokumenty', async (oryginal) => ({
  ...(await oryginal<object>()),
  zapiszDokumenty: async () => {
    m.wTrakcie();
    m.kroki.push('dokumenty');
    return { faktury: 1, koszty: 1, pytania: 2 };
  },
}));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Client: () => klientMagazynu(m.magazyn),
  getR2Config: () => {
    if (!m.maMagazyn) throw new Error('R2 env config incomplete');
    return KONFIGURACJA_MAGAZYNU;
  },
}));

import { BIURO_ID } from '@/lib/demo/biuro/dane';
import { runBiuroDemoReset } from '@/lib/jobs/runners/biuro-demo-reset';

const INNE_BIURO = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const FIRMA = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const plik = (nr: number) => `5c6d7e8f-9a0b-4c1d-8e2f-00000000000${nr}.png`;
const logo = (nr: number, biuro = BIURO_ID) => `biura/${biuro}/logo/${plik(nr)}`;
/** Pliki, których reset nigdy nie rusza: innego biura, firmy i coś innego niż logo w katalogu biura demo. */
const CUDZE = [logo(1, INNE_BIURO), `tenants/${FIRMA}/logo/${plik(1)}`, `${FIRMA}/2026/11/faktura.xml`, `biura/${BIURO_ID}/logo/umowa.pdf`, `biura/${BIURO_ID}/umowy/${plik(1)}`];

const wgraj = (...klucze: string[]) => {
  for (const klucz of klucze) m.magazyn.obiekty.set(klucz, { body: Buffer.from('plik'), lastModified: new Date() });
};
const ustawLogo = (klucz: string | null) => { m.db.tables.biura![0]!.logo_storage_key = klucz; };
const pliki = () => [...m.magazyn.obiekty.keys()].sort();
const razem = (...klucze: string[]) => [...CUDZE, ...klucze].sort();

beforeEach(() => {
  Object.assign(m, {
    db: memoryDb({ biura: [{ id: BIURO_ID, demo: true, nazwa: 'Biuro testowe', logo_storage_key: logo(3) }] }),
    magazyn: nowyMagazyn(), maMagazyn: true, wTrakcie: () => {}, kroki: [],
  });
  wgraj(...CUDZE, logo(1), logo(2), logo(3));
  vi.stubEnv('KSEF_ENV', 'test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  };
});

describe('reset danych demo sprząta dawne logo', () => {
  it('zostaje tylko bieżący plik, a pliki innych biur i firm są nietknięte', async () => {
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem(logo(3)));
    // Drugi przebieg (ponowienie zadania) niczego więcej nie usuwa.
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem(logo(3)));
  });

  it('biuro bez logo: znikają wszystkie dawne pliki', async () => {
    ustawLogo(null);
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem());
  });

  it('logo wgrane w trakcie resetu zostaje, a poprzednie znika', async () => {
    m.wTrakcie = () => { wgraj(logo(4)); ustawLogo(logo(4)); };
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem(logo(4)));
  });

  it('plik wysłany w trakcie resetu, którego baza jeszcze nie wskazuje, zostaje', async () => {
    m.wTrakcie = () => wgraj(logo(4));
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem(logo(3), logo(4)));
  });

  it('plik wysłany tuż przed resetem zostaje, gdy baza wskaże go dopiero w trakcie sprzątania', async () => {
    wgraj(logo(4));
    m.magazyn.przed = (polecenie) => { if (polecenie === 'DELETE') ustawLogo(logo(4)); };
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem(logo(4)));
  });

  it.each<[string, () => void]>([
    ['lista plików nie odpowiada', () => { m.magazyn.awarie.set('LIST', bladMagazynu()); }],
    ['usunięcie pliku się nie udaje', () => { m.magazyn.awarie.set('DELETE', bladMagazynu()); }],
    ['środowisko nie ma magazynu', () => { m.maMagazyn = false; }],
  ])('%s: dane wracają, a pliki sprząta następny reset', async (_opis, zepsuj) => {
    zepsuj();
    await expect(runBiuroDemoReset({ miesiac: '2026-11' })).resolves.toMatchObject({ faktury: 1, pytania: 2 });
    expect(m.kroki).toEqual(['firmy', 'dokumenty']);
    expect(pliki()).toEqual(razem(logo(1), logo(2), logo(3)));

    m.magazyn.awarie.clear();
    m.maMagazyn = true;
    await runBiuroDemoReset({ miesiac: '2026-11' });
    expect(pliki()).toEqual(razem(logo(3)));
  });

  it('milczy tylko usuwanie: reset kończy się w 5 sekund wynikiem, a nie błędem, i nie próbuje kolejnych plików', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.magazyn.przed = (polecenie) => (polecenie === 'DELETE' ? new Promise<void>(() => {}) : undefined);
      let wynik: unknown = 'trwa';
      void runBiuroDemoReset({ miesiac: '2026-11' }).then((w) => { wynik = w; }, (e: unknown) => { wynik = e; });
      await vi.advanceTimersByTimeAsync(5_200);
      expect(wynik).toMatchObject({ faktury: 1, pytania: 2 });
      expect(m.magazyn.wywolania.filter((w) => w.startsWith('DELETE'))).toHaveLength(1);
      expect(pliki()).toEqual(razem(logo(1), logo(2), logo(3)));
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);

  it('milczy cały magazyn: przywracanie czeka najwyżej 5 sekund', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      m.magazyn.przed = () => new Promise<void>(() => {});
      const reset = runBiuroDemoReset({ miesiac: '2026-11' });
      await vi.advanceTimersByTimeAsync(5_100);
      expect(m.kroki).toEqual(['firmy', 'dokumenty']);
      await expect(reset).resolves.toMatchObject({ faktury: 1 });
    } finally {
      vi.useRealTimers();
    }
  }, 2_000);

  it('nieudane przywracanie danych i odmowa nie ruszają plików', async () => {
    m.wTrakcie = () => { throw new Error('przerwane w teście'); };
    await expect(runBiuroDemoReset({ miesiac: '2026-11' })).rejects.toThrow('przerwane w teście');
    m.db.tables.biura![0]!.demo = false;
    await expect(runBiuroDemoReset({ miesiac: '2026-11' })).rejects.toThrow('znacznika demo');
    expect(pliki()).toEqual(razem(logo(1), logo(2), logo(3)));
  });
});
