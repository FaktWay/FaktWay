import { readFileSync } from 'node:fs';

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb, type Row } from '../helpers/fake-supabase-memory';

/**
 * Z-059: co dzieje się z biurem rachunkowym po usunięciu konta. Obie drogi
 * (żądanie własne i panel operatora) idą prawdziwym kodem; atrapy to baza,
 * GoTrue, magazyn plików i sprawdzenie operatora. Kaskady i `SET NULL` na
 * prawdziwej bazie sprawdza `tests/rls-biuro-usuniecie-konta.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  klient: vi.fn(),
  deleteUser: vi.fn(),
  rpc: vi.fn(),
  magazyn: vi.fn(),
  strona: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createAdminClient: mocks.klient, createClient: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.klient }));
vi.mock('@/lib/auth/admin-guard', () => ({
  requireAdmin: async () => ({ userId: 'operator', email: 'operator@example.test' }),
}));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Client: () => ({ send: mocks.magazyn }),
  getR2Config: () => ({ bucketName: 'testowy' }),
}));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: mocks.strona }));
vi.mock('@/components/auth/turnstile-widget', () => ({ TurnstileWidget: () => null }));
vi.mock('@/app/(dashboard)/settings/account/actions', () => ({
  requestGdprDeletionAction: vi.fn(),
  cancelOwnGdprDeletionAction: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import AccountSettingsPage from '@/app/(dashboard)/settings/account/page';
import { deleteUserGdprAction } from '@/app/admin/users/actions';
import { skutkiDlaBiur } from '@/lib/gdpr/account-deletion-steps';
import { executeGdprRequest } from '@/lib/gdpr/deletion';

const id = (n: number) => `00059059-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OSOBA = id(1);
const KTOS = id(2);
const BIURO = id(10);
const INNE = id(11);
const FIRMA = id(20);
const KATALOG = `biura/${BIURO}/logo/`;
const LOGO = `${KATALOG}5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png`;
/** Plik sprzed zmiany logo: baza już na niego nie wskazuje. */
const DAWNE_LOGO = `${KATALOG}6c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.jpg`;
const CUDZE_LOGO = `biura/${INNE}/logo/7c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png`;

let db: MemoryDb;
let pliki: string[];
let bladMagazynu: Error | null;
/** Wołane przy każdym usunięciu pliku; tu test zmienia skład biura w trakcie. */
let przyPliku: () => void;
/** Kolejność skutków, których nie da się cofnąć. */
let skutki: string[];

const pracownik = (n: number, biuro: string, osoba: string, rola: 'wlasciciel' | 'pracownik'): Row => ({
  id: id(n), biuro_id: biuro, user_id: osoba, rola, created_at: '2026-12-01T10:00:00Z',
});
const biura = () => db.tables.biura!.map((b) => b.id);
const sklad = (biuro = BIURO) =>
  db.tables.biuro_pracownicy!.filter((p) => p.biuro_id === biuro).map((p) => [p.user_id, p.rola]);
const wpisyOBiurze = () => (db.tables.audit_logs ?? []).filter((w) => w.action === 'biuro.deleted');

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  pliki = [LOGO, DAWNE_LOGO, CUDZE_LOGO];
  bladMagazynu = null;
  przyPliku = () => {};
  skutki = [];
  db = memoryDb({
    gdpr_deletion_requests: [{ id: 'zadanie', user_id: OSOBA, status: 'pending', scheduled_for: '2026-12-01T00:00:00Z' }],
    memberships: [],
    support_conversations: [],
    tenants: [{ id: FIRMA, nip: '1234567890' }],
    audit_logs: [],
    biura: [
      { id: BIURO, nazwa: 'Biuro Próbne', logo_storage_key: LOGO, demo: false },
      { id: INNE, nazwa: 'Inne Biuro', logo_storage_key: CUDZE_LOGO, demo: false },
    ],
    biuro_pracownicy: [pracownik(31, BIURO, OSOBA, 'wlasciciel'), pracownik(39, INNE, KTOS, 'wlasciciel')],
  });
  mocks.rpc.mockImplementation(async (fn: string) => {
    if (fn === 'anonymize_user_audit_logs') skutki.push('dziennik');
    return { data: fn === 'gdpr_user_deletion_blockers' ? [] : null, error: null };
  });
  // Kaskada z 00243: usunięcie konta zabiera wiersze tej osoby w biurach.
  mocks.deleteUser.mockImplementation(async (osoba: string) => {
    skutki.push('konto');
    db.tables.biuro_pracownicy = db.tables.biuro_pracownicy!.filter((p) => p.user_id !== osoba);
    return { error: null };
  });
  mocks.magazyn.mockImplementation(async ({ constructor, input }: { constructor: { name: string }; input: { Prefix?: string; Key?: string; ContinuationToken?: string } }) => {
    if (bladMagazynu) throw bladMagazynu;
    if (constructor.name === 'ListObjectsV2Command') {
      // Strony po jednym kluczu, jak magazyn z długą listą; kursorem jest ostatni klucz.
      const zostalo = pliki.filter((k) => k.startsWith(input.Prefix!) && k > (input.ContinuationToken ?? '')).sort();
      return { Contents: zostalo.slice(0, 1).map((Key) => ({ Key })), IsTruncated: zostalo.length > 1, NextContinuationToken: zostalo[0] };
    }
    expect(constructor.name).toBe('DeleteObjectCommand');
    skutki.push('plik');
    przyPliku();
    pliki = pliki.filter((k) => k !== input.Key);
    return {};
  });
  mocks.klient.mockImplementation(() => ({
    from: (tabela: string) => {
      const q = fakeSupabase(db).from(tabela);
      const usun = q.delete;
      return Object.assign(q, {
        delete: () => {
          if (tabela === 'biura') skutki.push('biuro');
          return usun();
        },
      });
    },
    rpc: mocks.rpc,
    auth: { admin: { deleteUser: mocks.deleteUser } },
  }));
});

const DROGI: [string, () => Promise<boolean>][] = [
  ['żądanie własne', async () => (await executeGdprRequest('zadanie')).ok],
  ['panel operatora', async () => (await deleteUserGdprAction(OSOBA, 'DELETE')).success],
];

describe.each(DROGI)('usunięcie konta a biuro: %s', (_droga, usunKonto) => {
  it.each(['wlasciciel', 'pracownik'] as const)('jedyna osoba w biurze (%s): biuro znika razem z plikami logo, cudze zostaje', async (rola) => {
    db.tables.biuro_pracownicy![0]!.rola = rola;

    expect(await usunKonto()).toBe(true);

    expect(biura()).toEqual([INNE]);
    expect(sklad(INNE)).toEqual([[KTOS, 'wlasciciel']]);
    expect(pliki).toEqual([CUDZE_LOGO]);
    // Plik przed wierszem: po samym wierszu nikt nie wiedziałby, co skasować przy ponowieniu.
    expect(skutki).toEqual(['plik', 'plik', 'biuro', 'dziennik', 'konto']);
    expect(wpisyOBiurze()).toEqual([
      expect.objectContaining({ tenant_id: null, user_id: null, entity_type: 'biuro', entity_id: BIURO }),
    ]);
    expect(JSON.stringify(wpisyOBiurze())).not.toMatch(/Próbne|00059059-0000-4000-8000-000000000001/);
  });

  it.each([
    ['ostatni właściciel z innym pracownikiem: biuro działa bez właściciela', 'wlasciciel', 'pracownik'],
    ['jeden z dwóch właścicieli: zostaje drugi', 'wlasciciel', 'wlasciciel'],
    ['zwykły pracownik: właściciel zostaje', 'pracownik', 'wlasciciel'],
  ] as const)('%s', async (_opis, moja, drugiej) => {
    db.tables.biuro_pracownicy![0]!.rola = moja;
    db.tables.biuro_pracownicy!.push(pracownik(32, BIURO, KTOS, drugiej));

    expect(await usunKonto()).toBe(true);

    expect(biura()).toEqual([BIURO, INNE]);
    expect(sklad()).toEqual([[KTOS, drugiej]]);
    expect(pliki).toEqual([LOGO, DAWNE_LOGO, CUDZE_LOGO]);
    expect(skutki).toEqual(['dziennik', 'konto']);
    expect(wpisyOBiurze()).toEqual([]);
  });

  it('dwa biura jednej osoby: znika tylko to, w którym nie zostaje nikt', async () => {
    db.tables.biuro_pracownicy!.push(pracownik(33, INNE, OSOBA, 'pracownik'));
    expect(await usunKonto()).toBe(true);
    expect(biura()).toEqual([INNE]);
    expect(sklad(INNE)).toEqual([[KTOS, 'wlasciciel']]);
  });

  it('ktoś dołączył, gdy magazyn kasował pliki: biuro zostaje razem z nową osobą', async () => {
    przyPliku = () => {
      if (sklad().length === 1) db.tables.biuro_pracownicy!.push(pracownik(34, BIURO, KTOS, 'wlasciciel'));
    };
    expect(await usunKonto()).toBe(true);
    expect(biura()).toEqual([BIURO, INNE]);
    expect(sklad()).toEqual([[KTOS, 'wlasciciel']]);
    expect(wpisyOBiurze()).toEqual([]);
  });

  it('w katalogu biura kasuje tylko pliki logo', async () => {
    const obcy = `${KATALOG}umowa.pdf`;
    pliki.push(obcy);
    expect(await usunKonto()).toBe(true);
    expect(pliki).toEqual([CUDZE_LOGO, obcy]);
  });

  it('osoba spoza biura: żadnego skutku dla biur i magazynu', async () => {
    db.tables.biuro_pracownicy!.shift();
    expect(await usunKonto()).toBe(true);
    expect(biura()).toEqual([BIURO, INNE]);
    expect(mocks.magazyn).not.toHaveBeenCalled();
  });

  it.each([
    ['odczyt składu biura', () => { db.failures['biuro_pracownicy:select'] = { code: '08006', message: 'awaria' }; }],
    ['usunięcie pliku logo', () => { bladMagazynu = new Error('magazyn nie odpowiada'); }],
    ['usunięcie biura', () => { db.failures['biura:delete'] = { code: '08006', message: 'awaria' }; }],
  ])('błąd (%s) zatrzymuje usunięcie, zanim zniknie konto, a po naprawie droga działa', async (_opis, zepsuj) => {
    zepsuj();

    expect(await usunKonto()).toBe(false);

    expect(biura()).toEqual([BIURO, INNE]);
    expect(sklad()).toEqual([[OSOBA, 'wlasciciel']]);
    expect(skutki).not.toContain('dziennik');
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(wpisyOBiurze()).toEqual([]);

    db.failures = {};
    bladMagazynu = null;
    // Nieudane żądanie własne nie wraca samo: osoba składa nowe.
    Object.assign(db.tables.gdpr_deletion_requests![0]!, { status: 'pending' });
    expect(await usunKonto()).toBe(true);
    expect(biura()).toEqual([INNE]);
    expect(pliki).toEqual([CUDZE_LOGO]);
  });
});

describe('skład biura ponad limit 1000 wierszy odpowiedzi', () => {
  it('jedyny drugi właściciel na ostatniej stronie jest widoczny', async () => {
    const osoby = Array.from({ length: 1200 }, (_, i) => pracownik(1000 + i, BIURO, id(5000 + i), i === 1199 ? 'wlasciciel' : 'pracownik'));
    const wiersze = [db.tables.biuro_pracownicy![0]!, ...osoby];
    /** Jak PostgREST: filtr, `id` rosnąco i ucięcie do limitu, najwyżej 1000. */
    const baza = {
      from: () => {
        let wynik = wiersze;
        const q = {
          select: () => q,
          eq: (k: string, v: string) => { wynik = wynik.filter((w) => w[k] === v); return q; },
          gt: (k: string, v: string) => { wynik = wynik.filter((w) => String(w[k]) > v); return q; },
          order: () => { wynik = [...wynik].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1)); return q; },
          limit: async (ile: number) => ({ data: wynik.slice(0, Math.min(ile, 1000)), error: null }),
        };
        return q;
      },
    } as unknown as Parameters<typeof skutkiDlaBiur>[0];

    expect(await skutkiDlaBiur(baza, OSOBA)).toEqual([]);
    osoby[1199]!.rola = 'pracownik';
    expect(await skutkiDlaBiur(baza, OSOBA)).toEqual([{ biuroId: BIURO, skutek: 'bez_wlasciciela' }]);
  });
});

describe('zapowiedź przed potwierdzeniem usunięcia konta', () => {
  const ZNIKNIE = /Jesteś jedyną osobą w biurze „Biuro Próbne”[^.]*zniknie/;
  const BEZ_WLASCICIELA = /Jesteś ostatnim właścicielem biura „Biuro Próbne”[^.]*bez właściciela/;

  async function ekran(): Promise<string> {
    mocks.strona.mockResolvedValue({ supabase: mocks.klient(), user: { id: OSOBA }, tenantId: FIRMA, role: 'owner' });
    return renderToStaticMarkup(await AccountSettingsPage());
  }

  beforeEach(() => {
    db.tables.gdpr_deletion_requests = [];
  });

  it('jedyna osoba czyta, że biuro zniknie, a firmy klientów zostaną', async () => {
    const html = await ekran();
    expect(html).toMatch(ZNIKNIE);
    expect(html).toContain('firmy klientów i ich dane zostaną');
    expect(html).not.toMatch(BEZ_WLASCICIELA);
  });

  it('ostatni właściciel czyta, że biuro zostanie bez właściciela', async () => {
    db.tables.biuro_pracownicy!.push(pracownik(32, BIURO, KTOS, 'pracownik'));
    const html = await ekran();
    expect(html).toMatch(BEZ_WLASCICIELA);
    expect(html).not.toMatch(ZNIKNIE);
  });

  it('artykuł pomocy mówi o biurze to samo co ekran (Z-114)', async () => {
    const artykul = readFileSync('content/help/rodo-i-usuwanie-konta.mdx', 'utf8');
    const jedyna = await ekran();
    for (const zdanie of ['biuro zniknie razem z nazwą, logo i powiązaniami z firmami', 'firmy klientów i ich dane zostaną']) {
      expect(jedyna).toContain(zdanie);
      expect(artykul).toContain(zdanie);
    }
    db.tables.biuro_pracownicy!.push(pracownik(32, BIURO, KTOS, 'pracownik'));
    const ostatniWlasciciel = await ekran();
    for (const zdanie of ['będzie działać dalej', 'bez właściciela, dopóki pomoc techniczna nie wyznaczy następcy']) {
      expect(ostatniWlasciciel).toContain(zdanie);
      expect(artykul).toContain(zdanie);
    }
  });

  it.each([
    ['jeden z dwóch właścicieli', () => db.tables.biuro_pracownicy!.push(pracownik(32, BIURO, KTOS, 'wlasciciel'))],
    ['osoba spoza biura', () => db.tables.biuro_pracownicy!.shift()],
  ])('%s: ani słowa o biurze', async (_opis, ustaw) => {
    ustaw();
    expect(await ekran()).not.toMatch(/biur[aoz]|biurze/i);
  });

  it('awaria odczytu nie zabiera ekranu: jest eksport, przycisk i zdanie, co zrobić', async () => {
    db.failures['biuro_pracownicy:select'] = { code: '08006', message: 'awaria' };
    const html = await ekran();
    expect(html).toContain('Usuń moje konto');
    expect(html).toContain('/api/gdpr/export');
    expect(html).toContain('Nie udało się sprawdzić, czy usunięcie konta zmieni coś w Twoim biurze rachunkowym');
  });
});
