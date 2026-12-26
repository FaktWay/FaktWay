import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajKontroleJpk, zapiszKontroleJpk, type BiuroKontrolaJpkRow, type KontrolaDoZapisu } from '@/lib/biuro/kontrola-jpk-zapis';

import { getRlsTestEnvironment } from './helpers/rls-environment';
import { totpCode } from './helpers/totp';

/**
 * 00274 na prawdziwej bazie (Z-037): wynik kontroli JPK zapisuje i widzi tylko biuro tej firmy.
 *
 * Firma należy do biura A. `pracownik-b` pracuje w innym biurze i ma w niej aktywne membership,
 * a `bez-dostepu` pracuje w biurze A, ale membership w tej firmie nie ma. `z-kodem` pracuje w biurze A
 * i ma włączone 2FA; pozostałe konta go nie mają.
 */
const hasDatabase = Boolean(
  process.env.RLS_TEST_SUPABASE_URL?.trim() &&
    process.env.RLS_TEST_SUPABASE_ANON_KEY?.trim() &&
    process.env.RLS_TEST_SUPABASE_SERVICE_ROLE_KEY?.trim(),
);
const environment = hasDatabase ? getRlsTestEnvironment() : null;
const opcje = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin: SupabaseClient = environment ? createClient(environment.url, environment.serviceRoleKey, opcje) : (null as unknown as SupabaseClient);

const uuid = (n: number) => `00274274-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [BIURO_A, BIURO_B, FIRMA] = [uuid(901), uuid(902), uuid(1)] as const;
const MIESIAC = '2026-11';
const PASS = 'RlsKontroleJpkPass2026Aa!';
const OSOBY = ['pracownik-a', 'bez-dostepu', 'pracownik-b', 'klient', 'z-kodem'] as const;
type Osoba = (typeof OSOBY)[number];
const id = {} as Record<Osoba, string>;
const sesje = {} as Record<Osoba | 'anon', SupabaseClient>;
/** `z-kodem` zalogowany samym hasłem (AAL1). */
let bezKodu: SupabaseClient;
const email = (o: Osoba) => `rls-kontrole-jpk-${o}@ksef-saas.test`;

async function ok<T extends { error: { message: string } | null }>(zapytanie: PromiseLike<T>): Promise<T> {
  const wynik = await zapytanie;
  if (wynik.error) throw new Error(wynik.error.message);
  return wynik;
}

async function userId(adres: string): Promise<string> {
  for (let page = 1; page < 50; page++) {
    const { data } = await ok(admin.auth.admin.listUsers({ page, perPage: 1000 }));
    const hit = data.users.find((u) => u.email?.toLowerCase() === adres);
    if (hit) return hit.id;
    if (data.users.length < 1000) break;
  }
  const { data } = await ok(admin.auth.admin.createUser({ email: adres, password: PASS, email_confirm: true }));
  return data.user!.id;
}

/** 86 z 87 zgodnych i jeden błąd. */
const kontrola = (o: Partial<KontrolaDoZapisu['ocena']['liczby']> = {}, fakturMiesiaca = 0): KontrolaDoZapisu => ({
  ocena: {
    tryb: 'ocena',
    liczby: { razem: 87, zgodne: 86, brakWPliku: 1, zlyMiesiac: 0, zaWczesnie: 0, niezgodneKwoty: 0, informacje: 0, doSprawdzenia: 0, wierszeDoSprawdzenia: 0, ...o },
  },
  fakturMiesiaca, plikSha256: 'ab'.repeat(32),
});
const zapisz = (osoba: Osoba | 'anon', k = kontrola()) => zapiszKontroleJpk(sesje[osoba], FIRMA, MIESIAC, k);
const widzi = async (osoba: Osoba) => (await ok(sesje[osoba].from('biuro_kontrole_jpk').select('*').eq('tenant_id', FIRMA))).data as BiuroKontrolaJpkRow[];
const wszystkie = async () => (await ok(admin.from('biuro_kontrole_jpk').select('*').eq('tenant_id', FIRMA))).data as BiuroKontrolaJpkRow[];
const przypisz = (biuro_id: string) => ok(admin.from('biuro_klienci').upsert([{ biuro_id, tenant_id: FIRMA, rodzaj: 'spolka' }], { onConflict: 'tenant_id' }));

/** Firma zostaje: dziennika nie da się kasować (00052), a wpis trzyma firmę. */
async function sprzatnij() {
  await ok(admin.from('invoices').delete().eq('tenant_id', FIRMA));
  await ok(admin.from('biura').delete().in('id', [BIURO_A, BIURO_B]));
  await ok(admin.from('memberships').delete().eq('organization_id', FIRMA));
}

describe.skipIf(!hasDatabase)('00274: wynik kontroli JPK', () => {
  beforeAll(async () => {
    vi.stubEnv('KSEF_ENV', 'test');
    for (const o of OSOBY) id[o] = await userId(email(o));
    await sprzatnij();
    await ok(admin.from('users').upsert(OSOBY.map((o) => ({ id: id[o], name: o })), { onConflict: 'id' }));
    await ok(admin.from('tenants').upsert([{ id: FIRMA, nip: '1234567890', name: 'Kontrole JPK' }], { onConflict: 'id' }));
    await ok(admin.from('memberships').insert((['pracownik-a', 'pracownik-b', 'klient', 'z-kodem'] as const).map((o) => ({ organization_id: FIRMA, user_id: id[o], role: o === 'klient' ? 'owner' : 'admin', status: 'active' }))));
    await ok(admin.from('biura').insert([{ id: BIURO_A, nazwa: 'Biuro testowe A' }, { id: BIURO_B, nazwa: 'Biuro testowe B' }]));
    await ok(admin.from('biuro_pracownicy').insert([
      { biuro_id: BIURO_A, user_id: id['pracownik-a'], rola: 'wlasciciel' }, { biuro_id: BIURO_A, user_id: id['bez-dostepu'], rola: 'pracownik' },
      { biuro_id: BIURO_A, user_id: id['z-kodem'], rola: 'pracownik' }, { biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'wlasciciel' },
    ]));
    const nowa = () => createClient(environment!.url, environment!.anonKey, { ...opcje, global: { headers: { 'x-active-org': FIRMA } } });
    sesje.anon = nowa();
    for (const o of OSOBY) {
      sesje[o] = nowa();
      await ok(sesje[o].auth.signInWithPassword({ email: email(o), password: PASS }));
    }
    // Czynnik z przerwanego przebiegu znika, bo jego sekretu już nie znamy.
    const { data: czynniki } = await ok(admin.auth.admin.mfa.listFactors({ userId: id['z-kodem'] }));
    for (const c of czynniki!.factors) await ok(admin.auth.admin.mfa.deleteFactor({ id: c.id, userId: id['z-kodem'] }));
    await ok(sesje['z-kodem'].auth.signInWithPassword({ email: email('z-kodem'), password: PASS }));
    const { data: totp } = await ok(sesje['z-kodem'].auth.mfa.enroll({ factorType: 'totp' }));
    await ok(sesje['z-kodem'].auth.mfa.challengeAndVerify({ factorId: totp!.id, code: totpCode((totp as unknown as { totp: { secret: string } }).totp.secret) }));
    bezKodu = nowa();
    await ok(bezKodu.auth.signInWithPassword({ email: email('z-kodem'), password: PASS }));
  }, 60_000);

  beforeEach(async () => {
    await ok(admin.from('biuro_kontrole_jpk').delete().eq('tenant_id', FIRMA));
    await przypisz(BIURO_A);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await sprzatnij();
  });

  it('wynik widzi biuro tej firmy; klient, inne biuro i pracownik bez dostępu do firmy nie', async () => {
    expect(await zapisz('pracownik-a')).toBe('zapisano');
    const [wiersz, ...reszta] = await widzi('pracownik-a');
    expect(reszta).toEqual([]);
    expect(wiersz).toEqual({
      id: expect.any(String), biuro_id: BIURO_A, tenant_id: FIRMA, miesiac: '2026-11-01', kto: id['pracownik-a'], kiedy: expect.any(String), tryb: 'ocena',
      faktur: 87, zgodnych: 86, bledow: 1, niezgodnych_kwot: 0, do_sprawdzenia: 0, informacji: 0, wierszy_do_sprawdzenia: 0, faktur_miesiaca: 0, plik_sha256: 'ab'.repeat(32),
    });
    for (const osoba of ['klient', 'pracownik-b', 'bez-dostepu'] as const) expect(await widzi(osoba), osoba).toEqual([]);
    expect((await sesje.anon.from('biuro_kontrole_jpk').select('*')).error?.code).toBe('42501');
  });

  it('zapisać może tylko biuro tej firmy i tylko funkcją', async () => {
    for (const osoba of ['klient', 'pracownik-b', 'bez-dostepu', 'anon'] as const) expect(await zapisz(osoba), osoba).toBe('brak_dostepu');
    expect(await wszystkie()).toEqual([]);

    await zapisz('pracownik-a');
    const { id: _id, ...kopia } = (await wszystkie())[0]!;
    const tabela = () => sesje['pracownik-a'].from('biuro_kontrole_jpk');
    expect((await tabela().insert(kopia)).error?.code).toBe('42501');
    expect((await tabela().update({ bledow: 0, zgodnych: 87 }).eq('tenant_id', FIRMA)).error?.code).toBe('42501');
    expect((await tabela().delete().eq('tenant_id', FIRMA)).error?.code).toBe('42501');
    expect(await wszystkie()).toMatchObject([{ bledow: 1, zgodnych: 86 }]);
  });

  it('konto z 2FA bez kodu w tej sesji nie zapisze ani nie odczyta wyniku, choć jest w biurze; z kodem tak', async () => {
    expect(await zapiszKontroleJpk(bezKodu, FIRMA, MIESIAC, kontrola())).toBe('brak_dostepu');
    expect(await wszystkie()).toEqual([]);
    expect(await zapisz('z-kodem')).toBe('zapisano');
    expect(await widzi('z-kodem')).toHaveLength(1);
    expect((await ok(bezKodu.from('biuro_kontrole_jpk').select('*'))).data).toEqual([]);
  });

  it('samo dopasowanie (działalność): zgodne to faktury z tą samą kwotą', async () => {
    const k = kontrola({ zgodne: 0, brakWPliku: 0, tejSamejKwoty: 85, doSprawdzenia: 2, wierszeDoSprawdzenia: 1 });
    expect(await zapisz('pracownik-a', { ...k, ocena: { ...k.ocena, tryb: 'dopasowanie' } })).toBe('zapisano');
    expect(await widzi('pracownik-a')).toMatchObject([{ tryb: 'dopasowanie', faktur: 87, zgodnych: 85, bledow: 0, do_sprawdzenia: 2, wierszy_do_sprawdzenia: 1 }]);
  });

  it('dwie kontrole tego samego miesiąca: zostają obie, a odczyt oddaje ostatnią', async () => {
    await zapisz('pracownik-a');
    await zapisz('pracownik-a', kontrola({ zgodne: 87, brakWPliku: 0 }));
    expect(await wszystkie()).toHaveLength(2);
    expect(await czytajKontroleJpk(sesje['pracownik-a'], FIRMA, MIESIAC)).toMatchObject({ wynik: { zgodnych: 87, bledow: 0 }, doszlo: 0 });
    expect(await czytajKontroleJpk(sesje['pracownik-a'], FIRMA, '2026-10')).toBeNull();
    expect(await czytajKontroleJpk(sesje.klient, FIRMA, MIESIAC)).toBeNull();
  });

  it('faktura zapisana po kontroli to „doszła 1”, a faktura z grudnia nie', async () => {
    await zapisz('pracownik-a');
    const faktura = (n: number, dzien: string) => ({
      id: uuid(100 + n), tenant_id: FIRMA, direction: 'outgoing', origin: 'app', internal_number: `KJ/${n}`, invoice_kind: 'regular', invoice_type: 'VAT', issue_date: dzien, sale_date: dzien,
      net_total: 100, vat_total: 23, gross_total: 123, currency: 'PLN', ksef_status: 'accepted', ksef_environment: 'test', ksef_number: `1234567890-${dzien.replaceAll('-', '')}-0274274000${String(n).padStart(2, '0')}-01`,
      fa3_data: { lines: [{ vatRate: '23' }] }, seller_data: {}, buyer_data: {}, seller_nip: '1234567890', buyer_nip: '1234567890',
    });
    await ok(admin.from('invoices').insert([faktura(1, '2026-11-10'), faktura(2, '2026-12-03')]));
    expect((await czytajKontroleJpk(sesje['pracownik-a'], FIRMA, MIESIAC))?.doszlo).toBe(1);
    // Z-167: na listach firm faktury liczą się od nowa tylko przy błędach.
    expect(await czytajKontroleJpk(sesje['pracownik-a'], FIRMA, MIESIAC, 'przy_bledach')).toMatchObject({ wynik: { bledow: 1 }, doszlo: 1 });
    await zapisz('pracownik-a', kontrola({ zgodne: 87, brakWPliku: 0 }));
    expect(await czytajKontroleJpk(sesje['pracownik-a'], FIRMA, MIESIAC, 'przy_bledach')).toMatchObject({ wynik: { bledow: 0 }, doszlo: null });
  });

  it('po zmianie biura wyniku nie widzi ani nowe, ani poprzednie, a po usunięciu biura wynik znika', async () => {
    await zapisz('pracownik-a');
    await przypisz(BIURO_B);
    expect(await widzi('pracownik-a')).toEqual([]);
    expect(await widzi('pracownik-b')).toEqual([]);
    expect(await wszystkie()).toHaveLength(1);

    await zapisz('pracownik-b', kontrola({ razem: 86, brakWPliku: 0 }));
    expect(await widzi('pracownik-b')).toMatchObject([{ biuro_id: BIURO_B, faktur: 86 }]);
    await ok(admin.from('biura').delete().eq('id', BIURO_B));
    expect((await wszystkie()).map((w) => w.biuro_id)).toEqual([BIURO_A]);
    await ok(admin.from('biura').insert([{ id: BIURO_B, nazwa: 'Biuro testowe B' }]));
    await ok(admin.from('biuro_pracownicy').insert([{ biuro_id: BIURO_B, user_id: id['pracownik-b'], rola: 'wlasciciel' }]));
  });

  it('baza przyjmuje tylko liczby, które się sumują, pierwszy dzień miesiąca i skrót szesnastkowy', async () => {
    const zle: [string, string, KontrolaDoZapisu][] = [
      ['suma', MIESIAC, kontrola({ zgodne: 87 })],
      ['liczba ujemna', MIESIAC, kontrola({ zgodne: 88, brakWPliku: -1 })],
      ['treść zamiast skrótu', MIESIAC, { ...kontrola(), plikSha256: 'FV/001/11/2026' }],
      ['tryb', MIESIAC, { ...kontrola(), ocena: { ...kontrola().ocena, tryb: 'x' as 'ocena' } }],
    ];
    for (const [opis, miesiac, k] of zle) await expect(zapiszKontroleJpk(sesje['pracownik-a'], FIRMA, miesiac, k), opis).rejects.toThrow('biuro_kontrole_jpk');
    const { error } = await sesje['pracownik-a'].rpc('biuro_zapisz_kontrole_jpk', {
      p_tenant: FIRMA, p_miesiac: '2026-11-02', p_tryb: 'ocena', p_faktur: 0, p_zgodnych: 0, p_bledow: 0, p_niezgodnych_kwot: 0, p_do_sprawdzenia: 0, p_informacji: 0,
      p_wierszy_do_sprawdzenia: 0, p_faktur_miesiaca: 0, p_plik_sha256: 'ab'.repeat(32),
    });
    expect(error?.code).toBe('23514');
    expect(await wszystkie()).toEqual([]);
  });

  it('dziennik, który widzi klient, mówi o kontroli bez żadnej liczby i raz na plik', async () => {
    const ile = async () => (await ok(admin.from('audit_logs').select('id', { count: 'exact', head: true }).eq('tenant_id', FIRMA).eq('action', 'biuro.jpk_checked'))).count!;
    const przed = await ile();
    await zapisz('pracownik-a');
    await zapisz('pracownik-a', kontrola({ zgodne: 87, brakWPliku: 0 }));
    expect(await ile()).toBe(przed + 1);
    await zapisz('pracownik-a', { ...kontrola(), plikSha256: 'cd'.repeat(32) });
    expect(await ile()).toBe(przed + 2);
    const { data } = await ok(admin.from('audit_logs').select('user_id, entity_type, metadata').eq('tenant_id', FIRMA).eq('action', 'biuro.jpk_checked').order('created_at', { ascending: false }).limit(1));
    expect(data).toEqual([{ user_id: id['pracownik-a'], entity_type: 'tenant', metadata: { miesiac: '2026-11-01' } }]);
  });
});
