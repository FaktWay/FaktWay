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
  describe('odpowiedzi o podstawie i o pensji', () => {
    const [ETAT, PELNY, PREFERENCYJNY] = [{ zusEtap: 'etat_obok' as const }, { zusEtap: 'pelny' as const }, { zusEtap: 'preferencyjny' as const, zusOd: '2027-01-01', wylaczenieUlg: 'nie' as const }];
    const SKALA = { forma: 'skala' as const, stawkaDomyslna: null };
    const wBazie = (zus_etap: string, valid_from = '2027-01-01') =>
      void (mocks.istniejace = [{
        id: 'p1', valid_from, forma: 'ryczalt', stawka_domyslna: 1200, zus_etap, zus_od: null, chorobowe: false, nrs_zus: null,
        zus_wyzsza_podstawa: zus_etap === 'etat_obok' ? null : 'tak', zus_najnizsza_pensja: zus_etap === 'etat_obok' ? 'nie' : null,
      }]);
    /** Kolumny z upsertu; brak klucza znaczy, że baza zostawia, co ma. */
    const zapisane = async (z: object) => {
      expect(await zapiszProfilPodatkowyAction({ ...WEJSCIE, ...z })).toMatchObject({ success: true });
      return Object.fromEntries(Object.entries(mocks.zapisy.at(-1)!.wiersz).filter(([k]) => /podstawa|pensja/.test(k)));
    };

    it('zapis bez tych pól: przy tym samym etapie odpowiedź zostaje, a po zmianie etapu, formy albo w nowej wersji znika', async () => {
      const PUSTE = { zus_wyzsza_podstawa: null, zus_najnizsza_pensja: null };
      wBazie('pelny');
      expect(await zapisane(PELNY)).toEqual({ zus_najnizsza_pensja: null });
      expect(await zapisane(PREFERENCYJNY)).toEqual(PUSTE);
      expect(await zapisane(ETAT)).toEqual(PUSTE);
      wBazie('etat_obok');
      expect(await zapisane(ETAT)).toEqual({ zus_wyzsza_podstawa: null });
      expect(await zapisane(PELNY)).toEqual(PUSTE);
      expect(await zapisane({ ...ETAT, ...SKALA })).toEqual(PUSTE);
      wBazie('pelny', '2026-06-01');
      expect(await zapisane(PELNY)).toEqual(PUSTE);
    });

    it('odpowiedź idzie do bazy tylko przy etapie i formie, przy których stoi pytanie', async () => {
      const obie = { wyzszaPodstawa: 'tak' as const, najnizszaPensja: 'nie' as const };
      expect(await zapisane({ ...PELNY, ...obie })).toEqual({ zus_wyzsza_podstawa: 'tak', zus_najnizsza_pensja: null });
      expect(await zapisane({ ...PREFERENCYJNY, ...obie })).toEqual({ zus_wyzsza_podstawa: 'tak', zus_najnizsza_pensja: null });
      expect(await zapisane({ ...ETAT, ...obie })).toEqual({ zus_wyzsza_podstawa: null, zus_najnizsza_pensja: 'nie' });
      expect(await zapisane({ ...ETAT, ...SKALA, ...obie })).toEqual({ zus_wyzsza_podstawa: null, zus_najnizsza_pensja: null });
      expect(await zapisane({ ...obie, zusEtap: 'maly_zus_plus' })).toEqual({ zus_wyzsza_podstawa: null, zus_najnizsza_pensja: null });
    });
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
          zus_inne_osoby: 'nie', zus_wylaczenie_ulg: null, zus_najnizsza_pensja: null,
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
  const SKLADKI = { validFrom: '2027-03-01', zusEtap: 'preferencyjny' as const, zusOd: '2027-02-01', chorobowe: true, inneOsoby: 'nie' as const, wylaczenieUlg: 'nie' as const };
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
      ['skladki_zus_zapisz', { p_od: '2027-03-01', p_etap: 'preferencyjny', p_etap_od: '2027-02-01', p_chorobowe: true, p_inne_osoby: 'nie', p_wylaczenie_ulg: 'nie' }],
    ]);
    expect(mocks.zapisy).toEqual([]);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.revalidate).toHaveBeenCalledWith('/reports/ustawienia-podatkowe');
  });

  it('odpowiedź na pytanie spoza etapu nie idzie do bazy, a drugie kliknięcie to też sukces', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'exists', wersja: WIERSZ }, error: null });
    expect(await zapisz({ zusEtap: 'pelny' })).toMatchObject({ success: true });
    expect(mocks.rpc.mock.calls[0]![1]).toMatchObject({ p_etap: 'pelny', p_wylaczenie_ulg: null });
  });

  it.each([
    [{ inneOsoby: null }, 'inneOsoby'],
    [{ wylaczenieUlg: null }, 'wylaczenieUlg'],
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
