import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Akcja zapisu profilu podatkowego (plan księgowości JDG, K2). Atrapy tylko
 * dla bazy, uprawnień, wyłącznika i audytu; walidacja, reguła formy
 * i mapowanie wierszy są prawdziwe. RLS i wyzwalacz 00166 sprawdza
 * `tests/rls-ksiegowosc-profil.test.ts` na prawdziwej bazie.
 */

const mocks = vi.hoisted(() => ({
  requireOrgRole: vi.fn(),
  wlaczony: true,
  audit: vi.fn(),
  revalidate: vi.fn(),
  istniejace: [] as Record<string, unknown>[],
  bladOdczytu: null as { code?: string; message: string } | null,
  zapisy: [] as { wiersz: Record<string, unknown>; opcje: unknown }[],
  bladZapisu: null as { code?: string; message: string; hint?: string } | null,
  rpc: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@/lib/audit/log', () => ({ logAudit: mocks.audit }));
vi.mock('@/lib/supabase/auth-context', async (orig) => ({
  ...(await orig<typeof import('@/lib/supabase/auth-context')>()),
  requireOrgRole: mocks.requireOrgRole,
}));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({
  czyKsiegowoscWlaczona: async () => ({ wlaczony: mocks.wlaczony }),
}));

const supabase = {
  rpc: mocks.rpc,
  from: (tabela: string) => {
    if (tabela !== 'tax_profiles') throw new Error(`nieoczekiwana tabela ${tabela}`);
    return {
      select: () => ({
        eq: () => ({
          order: async () => ({ data: mocks.bladOdczytu ? null : mocks.istniejace, error: mocks.bladOdczytu }),
        }),
      }),
      upsert: (wiersz: Record<string, unknown>, opcje: unknown) => {
        mocks.zapisy.push({ wiersz, opcje });
        return {
          select: () => ({
            single: async () =>
              mocks.bladZapisu ? { data: null, error: mocks.bladZapisu } : { data: { id: 'nowa', ...wiersz }, error: null },
          }),
        };
      },
    };
  },
};

const { zapiszProfilPodatkowyAction: akcjaZapiszProfilPodatkowy, zapiszSkladkiZusAction } = await import('@/app/actions/ksiegowosc-profil');
/** Firma otwartej karty zgodna z aktywną (UX-01). */
const zapiszProfilPodatkowyAction = (dane: Parameters<typeof akcjaZapiszProfilPodatkowy>[0]) => akcjaZapiszProfilPodatkowy(dane, 'firma-1');
const { ActionAuthError } = await import('@/lib/supabase/auth-context');

const WEJSCIE = {
  validFrom: '2027-01-01',
  forma: 'ryczalt' as const,
  stawkaDomyslna: 1200,
  zusEtap: 'pelny' as const,
  zusOd: null,
  chorobowe: false,
  nrsZus: null,
  inneOsoby: 'nie' as const,
  wyzszaPodstawa: 'nie' as const,
  inneTytuly: 'nie' as const,
  miesiacWieku: '2050-05',
  zakresV1: true,
};

beforeEach(() => {
  mocks.requireOrgRole.mockReset().mockResolvedValue({
    supabase,
    user: { id: 'u1' },
    tenantId: 'firma-1',
    role: 'owner',
  });
  mocks.wlaczony = true;
  mocks.audit.mockReset();
  mocks.revalidate.mockReset();
  mocks.istniejace = [];
  mocks.bladOdczytu = null;
  mocks.zapisy = [];
  mocks.bladZapisu = null;
});

describe('zapis profilu podatkowego', () => {
  it('tylko właściciel i administrator', async () => {
    mocks.requireOrgRole.mockRejectedValueOnce(new ActionAuthError('Brak uprawnień do tej akcji.'));
    expect(await zapiszProfilPodatkowyAction(WEJSCIE)).toEqual({ success: false, error: 'Brak uprawnień do tej akcji.' });
    expect(mocks.requireOrgRole).toHaveBeenCalledWith(['owner', 'admin'], { expectedTenantId: 'firma-1' });
    expect(mocks.zapisy).toEqual([]);
  });

  it('firma poza pilotażem: odmowa bez zapisu', async () => {
    mocks.wlaczony = false;
    const wynik = await zapiszProfilPodatkowyAction(WEJSCIE);
    expect(wynik).toMatchObject({ success: false, error: expect.stringContaining('nie są jeszcze dostępne') });
    expect(mocks.zapisy).toEqual([]);
  });

  it('bez potwierdzenia zakresu v1: odmowa z polem, bez zapisu i audytu', async () => {
    const { zakresV1: _pominiete, ...bez } = WEJSCIE;
    for (const wejscie of [bez, { ...bez, zakresV1: false }]) {
      const wynik = await zapiszProfilPodatkowyAction(wejscie);
      expect(wynik).toMatchObject({ success: false, pole: 'zakresV1', error: expect.stringContaining('zakresie modułu') });
    }
    expect(mocks.zapisy).toEqual([]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('błędne dane: komunikat z polem, bez zapisu', async () => {
    const wynik = await zapiszProfilPodatkowyAction({ ...WEJSCIE, stawkaDomyslna: null });
    expect(wynik).toMatchObject({ success: false, pole: 'stawkaDomyslna' });
    expect(mocks.zapisy).toEqual([]);
  });

  // Z-099: bez odpowiedzi nie ma zapisu, a odpowiedzi dochodzą do wiersza.
  it.each([
    ['pelny', { inneOsoby: null }, 'inneOsoby'],
    ['maly_zus_plus', { inneOsoby: undefined }, 'inneOsoby'],
    ['preferencyjny', { zusOd: '2027-01-01' }, 'wylaczenieUlg'],
    ['ulga_na_start', { zusOd: '2027-01-01', wylaczenieUlg: null }, 'wylaczenieUlg'],
    // Z-111: podstawa przy pełnych i preferencyjnych, pensja przy ryczałcie i etacie obok.
    ['pelny', { wyzszaPodstawa: null }, 'wyzszaPodstawa'],
    ['preferencyjny', { zusOd: '2027-01-01', wylaczenieUlg: 'nie', wyzszaPodstawa: undefined }, 'wyzszaPodstawa'],
    ['etat_obok', { najnizszaPensja: null }, 'najnizszaPensja'],
    // Z-150: inne tytuły przy pełnych i preferencyjnych, wiek tylko przy pełnych.
    ['pelny', { inneTytuly: null }, 'inneTytuly'],
    ['preferencyjny', { zusOd: '2027-01-01', wylaczenieUlg: 'nie', inneTytuly: undefined }, 'inneTytuly'],
    ['pelny', { miesiacWieku: null }, 'miesiacWieku'],
  ] as const)('etap %s bez odpowiedzi %o: odmowa przy polu, bez zapisu', async (zusEtap, z, pole) => {
    const wynik = await zapiszProfilPodatkowyAction({ ...WEJSCIE, zusEtap, ...z });
    expect(wynik).toMatchObject({ success: false, pole, error: expect.stringContaining('Brak odpowiedzi na pytanie') });
    expect(mocks.zapisy).toEqual([]);
  });

  it('odpowiedzi idą do wiersza, a do pytania spoza etapu nie', async () => {
    const wspolne = { ...WEJSCIE, inneOsoby: 'tak' as const, wylaczenieUlg: 'nie_wiem' as const };
    await zapiszProfilPodatkowyAction({ ...wspolne, zusEtap: 'preferencyjny', zusOd: '2027-01-01' });
    await zapiszProfilPodatkowyAction({ ...wspolne, zusEtap: 'maly_zus_plus' });
    expect(mocks.zapisy.map((z) => [z.wiersz.zus_etap, z.wiersz.zus_inne_osoby, z.wiersz.zus_wylaczenie_ulg])).toEqual([
      ['preferencyjny', 'tak', 'nie_wiem'],
      ['maly_zus_plus', 'tak', null],
    ]);
  });

  // Z-111: te same zasady ma funkcja księgowej (00272), tests/rls-skladki-podstawa-i-pensja.test.ts.
  it.each([
    ['pelny', 'ryczalt', 'tak', null],
    ['preferencyjny', 'ryczalt', 'tak', null],
    ['etat_obok', 'ryczalt', null, 'nie'],
    ['etat_obok', 'skala', null, null],
    ['maly_zus_plus', 'ryczalt', null, null],
  ] as const)('odpowiedzi o podstawie i o pensji przy etapie %s i formie %s: %s, %s', async (zusEtap, forma, zus_wyzsza_podstawa, zus_najnizsza_pensja) => {
    const daty = zusEtap === 'preferencyjny' ? { zusOd: '2027-01-01', wylaczenieUlg: 'nie' as const } : {};
    const wejscie = { ...WEJSCIE, ...daty, zusEtap, forma, stawkaDomyslna: forma === 'skala' ? null : WEJSCIE.stawkaDomyslna };
    expect(await zapiszProfilPodatkowyAction({ ...wejscie, wyzszaPodstawa: 'tak', najnizszaPensja: 'nie' })).toMatchObject({ success: true });
    // Pytanie, które nie stoi, ma w wierszu jawne `null`: zapis tej samej wersji czyści dawną odpowiedź.
    expect(mocks.zapisy.map((z) => z.wiersz)).toEqual([expect.objectContaining({ zus_etap: zusEtap, forma, zus_wyzsza_podstawa, zus_najnizsza_pensja })]);
  });

  // Z-150: te same zasady ma funkcja księgowej (00294), tests/rls-skladki-podstawa-i-pensja.test.ts.
  it.each([
    ['pelny', 'tak', '2026-10'],
    ['preferencyjny', 'tak', null],
    ['ulga_na_start', null, null],
    ['etat_obok', null, null],
    ['maly_zus_plus', null, null],
  ] as const)('odpowiedzi o innych tytułach i o wieku przy etapie %s: %s, %s', async (zusEtap, zus_inne_tytuly, zus_miesiac_wieku) => {
    const wejscie = { ...WEJSCIE, zusEtap, zusOd: '2027-01-01', wylaczenieUlg: 'nie' as const, najnizszaPensja: 'nie' as const, inneTytuly: 'tak' as const, miesiacWieku: '2026-10' };
    expect(await zapiszProfilPodatkowyAction(wejscie)).toMatchObject({ success: true });
    expect(mocks.zapisy.map((z) => z.wiersz)).toEqual([expect.objectContaining({ zus_etap: zusEtap, zus_inne_tytuly, zus_miesiac_wieku })]);
  });

  // Rok urodzenia zamiast miesiąca, w którym mija wiek, zdjąłby składkę na Fundusz Pracy.
  it.each(['1985-03', '2001-05', '2009-12', '2026-13', '2026-1', '10.2026', 'tak'])('miesiąc wieku „%s”: odmowa z postacią i wyjściem', async (miesiacWieku) => {
    expect(await zapiszProfilPodatkowyAction({ ...WEJSCIE, miesiacWieku })).toMatchObject({ success: false, pole: 'miesiacWieku', error: expect.stringMatching(/MM\.RRRR.*wystarczy 01\.2010/) });
    expect(mocks.zapisy).toEqual([]);
  });

  it('zmiana formy w trakcie roku: odmowa przed zapisem', async () => {
    mocks.istniejace = [
      { id: 'p1', valid_from: '2027-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null },
    ];
    const wynik = await zapiszProfilPodatkowyAction({ ...WEJSCIE, validFrom: '2027-06-01', forma: 'skala', stawkaDomyslna: null });
    expect(wynik).toMatchObject({ success: false, pole: 'validFrom', error: expect.stringContaining('1 stycznia') });
    expect(mocks.zapisy).toEqual([]);
  });

  it('zapis: upsert po firmie i dniu, audyt z wersją przed i po, odświeżenie strony', async () => {
    mocks.istniejace = [
      { id: 'p1', valid_from: '2027-01-01', forma: 'ryczalt', stawka_domyslna: 850, zus_etap: 'pelny', zus_od: null, chorobowe: false, nrs_zus: null },
    ];
    const wynik = await zapiszProfilPodatkowyAction(WEJSCIE);
    expect(wynik).toMatchObject({ success: true, wersja: { validFrom: '2027-01-01', stawkaDomyslna: 1200 } });
    expect(mocks.zapisy).toEqual([
      {
        wiersz: {
          tenant_id: 'firma-1', valid_from: '2027-01-01', forma: 'ryczalt', stawka_domyslna: 1200,
          zus_etap: 'pelny', zus_od: null, chorobowe: false, najem: false, nrs_zus: null,
          zus_inne_osoby: 'nie', zus_wylaczenie_ulg: null, zus_wyzsza_podstawa: 'nie', zus_najnizsza_pensja: null, zus_inne_tytuly: 'bez_tytulow_i_zwolnien', zus_miesiac_wieku: '2050-05',
        },
        opcje: { onConflict: 'tenant_id,valid_from' },
      },
    ]);
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tax_profile.saved',
        tenantId: 'firma-1',
        userId: 'u1',
        entityType: 'tax_profile',
        metadata: expect.objectContaining({
          validFrom: '2027-01-01',
          zakresV1: true,
          przed: expect.objectContaining({ stawkaDomyslna: 850 }),
          po: expect.objectContaining({ stawkaDomyslna: 1200 }),
        }),
      }),
    );
    expect(mocks.revalidate).toHaveBeenCalledWith('/reports/ustawienia-podatkowe');
  });

  it('wyzwalacz bazy (np. równoległy zapis) daje ten sam komunikat o 1 stycznia', async () => {
    mocks.bladZapisu = { code: '23514', message: 'x', hint: 'tax_profile_form_change' };
    expect(await zapiszProfilPodatkowyAction(WEJSCIE)).toMatchObject({
      success: false,
      pole: 'validFrom',
      error: expect.stringContaining('1 stycznia'),
    });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('błąd odczytu albo zapisu: komunikat zamiast wyjątku', async () => {
    mocks.bladOdczytu = { code: '57014', message: 'timeout' };
    expect(await zapiszProfilPodatkowyAction(WEJSCIE)).toMatchObject({ success: false, error: expect.stringContaining('Nie udało się') });
    mocks.bladOdczytu = null;
    mocks.bladZapisu = { code: '42501', message: 'permission denied' };
    expect(await zapiszProfilPodatkowyAction(WEJSCIE)).toMatchObject({ success: false, error: expect.stringContaining('Nie udało się') });
  });
});

/** Z-100: baza (00255) trzyma regułę i ślad, tests/rls-skladki-zus-ksiegowa.test.ts; tu jest to, co akcja dodaje. */
describe('zapis składek ZUS przez księgową', () => {
  const SKLADKI = { validFrom: '2027-03-01', zusEtap: 'preferencyjny' as const, zusOd: '2027-02-01', chorobowe: true, inneOsoby: 'nie' as const, wylaczenieUlg: 'nie' as const, wyzszaPodstawa: 'nie' as const, inneTytuly: 'nie' as const };
  const WIERSZ = {
    id: 'w1', valid_from: '2027-03-01', forma: 'ryczalt', stawka_domyslna: 850, najem: true, nrs_zus: null,
    zus_etap: 'preferencyjny', zus_od: '2027-02-01', chorobowe: true, zus_inne_osoby: 'nie', zus_wylaczenie_ulg: 'nie',
  };
  const zapisz = (z: Partial<Parameters<typeof zapiszSkladkiZusAction>[0]> = {}) => zapiszSkladkiZusAction({ ...SKLADKI, ...z }, 'firma-1');

  beforeEach(() => {
    mocks.requireOrgRole.mockResolvedValue({ supabase, user: { id: 'k1' }, tenantId: 'firma-1', role: 'accountant' });
    mocks.rpc.mockReset().mockResolvedValue({ data: { status: 'saved', wersja: WIERSZ }, error: null });
  });

  it('tylko księgowa firmy z otwartej karty', async () => {
    mocks.requireOrgRole.mockRejectedValueOnce(new ActionAuthError('Niewystarczające uprawnienia'));
    expect(await zapisz()).toEqual({ success: false, error: 'Niewystarczające uprawnienia' });
    expect(mocks.requireOrgRole).toHaveBeenCalledWith('accountant', { expectedTenantId: 'firma-1' });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('do bazy idą tylko składki, także gdy wejście niesie formę; ślad robi baza, więc akcja go nie dubluje', async () => {
    const wynik = await zapisz({ forma: 'skala', stawkaDomyslna: null, nrsZus: '1' } as never);
    expect(wynik).toMatchObject({ success: true, wersja: { forma: 'ryczalt', stawkaDomyslna: 850, najem: true, zusEtap: 'preferencyjny' } });
    expect(mocks.rpc.mock.calls).toEqual([
      ['skladki_zus_zapisz', { p_od: '2027-03-01', p_etap: 'preferencyjny', p_etap_od: '2027-02-01', p_chorobowe: true, p_inne_osoby: 'nie', p_wylaczenie_ulg: 'nie', p_wyzsza_podstawa: 'nie', p_najnizsza_pensja: null, p_inne_tytuly: 'bez_tytulow_i_zwolnien', p_miesiac_wieku: null }],
    ]);
    expect(mocks.zapisy).toEqual([]);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.revalidate).toHaveBeenCalledWith('/reports/ustawienia-podatkowe');
  });

  it('odpowiedź na pytanie spoza etapu nie idzie do bazy, a drugie kliknięcie to też sukces', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'exists', wersja: WIERSZ }, error: null });
    expect(await zapisz({ zusEtap: 'pelny', miesiacWieku: '2026-10' })).toMatchObject({ success: true });
    expect(mocks.rpc.mock.calls[0]![1]).toMatchObject({ p_etap: 'pelny', p_wylaczenie_ulg: null, p_inne_tytuly: 'bez_tytulow_i_zwolnien', p_miesiac_wieku: '2026-10' });
  });

  // Z-111: forma z wersji, która obowiązuje w dniu zapisu, a nie z ostatniej ani z wejścia.
  it('pytanie o najniższą pensję stoi według formy obowiązującej w tym dniu', async () => {
    const wersja = (valid_from: string, forma: string) => ({ ...WIERSZ, id: valid_from, valid_from, forma, stawka_domyslna: forma === 'ryczalt' ? 850 : null });
    mocks.istniejace = [wersja('2027-01-01', 'ryczalt'), wersja('2028-01-01', 'skala')];
    const etat = { zusEtap: 'etat_obok' as const, zusOd: null };
    expect(await zapisz({ ...etat, forma: 'skala' } as never)).toMatchObject({ success: false, pole: 'najnizszaPensja', error: expect.stringContaining('najniższą pensję na etacie') });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(await zapisz({ ...etat, najnizszaPensja: 'nie' })).toMatchObject({ success: true });
    expect(await zapisz({ ...etat, validFrom: '2028-03-01', najnizszaPensja: 'nie' })).toMatchObject({ success: true });
    expect(mocks.rpc.mock.calls.map(([, p]) => [p.p_od, p.p_wyzsza_podstawa, p.p_najnizsza_pensja])).toEqual([['2027-03-01', null, 'nie'], ['2028-03-01', null, null]]);
  });

  it('błąd odczytu ustawień: komunikat, że nic się nie zmieniło, bez zapisu', async () => {
    mocks.bladOdczytu = { code: '57014', message: 'timeout' };
    expect(await zapisz()).toMatchObject({ success: false, error: expect.stringContaining('nic się nie zmieniło') });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    [{ inneOsoby: null }, 'inneOsoby'],
    [{ wylaczenieUlg: null }, 'wylaczenieUlg'],
    [{ wyzszaPodstawa: null }, 'wyzszaPodstawa'],
    [{ inneTytuly: null }, 'inneTytuly'],
    [{ zusEtap: 'pelny' }, 'miesiacWieku'],
    [{ zusOd: null }, 'zusOd'],
    [{ validFrom: '2025-12-31' }, 'validFrom'],
  ] as const)('błędne dane %o: odmowa przy polu, bez zapisu', async (z, pole) => {
    expect(await zapisz(z)).toMatchObject({ success: false, pole });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('firma poza pilotażem: odmowa bez zapisu', async () => {
    mocks.wlaczony = false;
    expect(await zapisz()).toMatchObject({ success: false, error: expect.stringContaining('nie są jeszcze dostępne') });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('firma bez ustawień: powód i kto je zaczyna', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'refused', code: 'no_settings' }, error: null });
    const wynik = await zapisz();
    expect(wynik).toMatchObject({ success: false, error: expect.stringContaining('nie ma jeszcze ustawień podatkowych') });
    expect(wynik).toMatchObject({ error: expect.stringContaining('właściciel albo administrator') });
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });

  it('data sprzed pierwszej wersji: powód przy dacie, z dniem, od którego można', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'refused', code: 'before_first', first_from: '2027-04-01' }, error: null });
    expect(await zapisz()).toMatchObject({ success: false, pole: 'validFrom', error: expect.stringContaining('zaczynają się 01.04.2027') });
  });

  it('błąd bazy albo wyjątek: komunikat, że nic się nie zmieniło', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'insufficient_role' } });
    expect(await zapisz()).toMatchObject({ success: false, error: expect.stringContaining('nic się nie zmieniło') });
    mocks.rpc.mockRejectedValueOnce(new Error('sieć'));
    expect(await zapisz()).toMatchObject({ success: false, error: expect.stringContaining('nic się nie zmieniło') });
  });
});
