// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-154: strona, którą otwiera adres z powiadomienia i maila osoby z kilkoma firmami.
 *
 * Prawdziwe: strona, przełącznik, `adresWFirmie` (ten sam adres co w pushu i mailu, zob. `push-odbiorcy-firmy.test.ts`),
 * `setActiveOrganizationAction` i lista członkostw. Atrapy: baza, ciasteczka, stan 2FA i router.
 */

const JA = '33333333-3333-4333-8333-333333333333';
const PIERWSZA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRUGA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const h = vi.hoisted(() => ({
  ciasteczka: new Map<string, string>(),
  mfa: 'verified' as 'verified' | 'challenge_required' | 'unauthenticated',
  /** Czy serwer widzi sesję, gdy renderuje stronę. */
  sesja: true,
  /** Aktywne członkostwa zalogowanej osoby. */
  firmy: [] as { organization_id: string; role: string; tenants: { name: string; nip: string } }[],
  zapisy: [] as unknown[],
  replace: vi.fn(),
}));

class Przekierowanie extends Error {
  constructor(readonly dokad: string) {
    super(`redirect:${dokad}`);
  }
}
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (nazwa: string) => (h.ciasteczka.has(nazwa) ? { value: h.ciasteczka.get(nazwa) } : undefined),
    set: ({ name, value }: { name: string; value: string }) => h.ciasteczka.set(name, value),
  }),
  headers: async () => new Headers(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (dokad: string) => { throw new Przekierowanie(dokad); },
  useRouter: () => router,
}));
const router = { replace: h.replace };
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/email/send', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/auth/verified-mfa', () => ({ getVerifiedMfaState: async () => ({ status: h.mfa, user: { id: JA, email: 'ja@example.test' } }) }));

function klient() {
  return {
    auth: { getUser: async () => ({ data: { user: h.sesja ? { id: JA, factors: [] } : null }, error: null }) },
    from(tabela: string) {
      const filtry = new Map<string, unknown>();
      const wiersze = () => (tabela === 'memberships' && filtry.get('user_id') === JA && filtry.get('status') === 'active' ? h.firmy : []);
      const q = {
        select: () => q,
        eq: (k: string, v: unknown) => (filtry.set(k, v), q),
        update: (zmiana: unknown) => (h.zapisy.push(zmiana), q),
        maybeSingle: async () => {
          const w = wiersze().find((x) => x.organization_id === filtry.get('organization_id'));
          return { data: w ? { id: 'm1', role: w.role, status: 'active' } : null, error: null };
        },
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: wiersze(), error: null }).then(ok),
      };
      return q;
    },
  };
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient(), createAdminClient: () => klient() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => klient() }));

const { default: Strona } = await import('@/app/(dashboard)/otworz-firme/page');
const { adresWFirmie } = await import('@/lib/push/odbiorcy');

const wybrana = () => h.ciasteczka.get('ksef.active_org');
/** Serwerowa część strony dla adresu z wiadomości: przekierowanie albo to, co widać. */
async function pobierz(adres: string): Promise<{ dokad: string } | { ekran: ReactElement }> {
  const url = new URL(adres, 'https://app.example.test');
  expect(url.pathname).toBe('/otworz-firme');
  try {
    return { ekran: await Strona({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }) };
  } catch (e) {
    if (e instanceof Przekierowanie) return { dokad: e.dokad };
    throw e;
  }
}

let root: Root | null = null;
/** Cała droga w przeglądarce: pobranie strony, potem jej skrypt. Oddaje tekst ekranu. */
async function otworz(adres: string): Promise<string> {
  const wynik = await pobierz(adres);
  if ('dokad' in wynik) return `→ ${wynik.dokad}`;
  const div = document.createElement('div');
  root = createRoot(div);
  await act(async () => root!.render(wynik.ekran));
  return div.textContent ?? '';
}

const firma = (organization_id: string, name: string) => ({ organization_id, role: 'owner', tenants: { name, nip: '1234567890' } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.ciasteczka = new Map([['ksef.active_org', DRUGA]]);
  h.mfa = 'verified';
  h.sesja = true;
  h.firmy = [firma(PIERWSZA, 'Alfa Usługi'), firma(DRUGA, 'Beta Handel')];
  h.zapisy = [];
  h.replace.mockReset();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe('Z-154: wiadomość o pierwszej firmie, gdy wybrana jest druga', () => {
  it.each([
    ['termin i wyliczony miesiąc (push, mail)', '/reports/ten-miesiac?month=11&year=2026'],
    ['nowa faktura', '/inbox'],
    ['wpłata i wynik wysyłki faktury', '/invoices/f1'],
    ['koszt ze zdjęcia', '/expenses/k1'],
    ['certyfikat KSeF', '/settings/ksef'],
  ])('%s: przełącza na pierwszą firmę i otwiera cel', async (_n, cel) => {
    expect(await otworz(adresWFirmie(cel, PIERWSZA, true))).toContain('Otwieramy firmę Alfa Usługi');
    expect(wybrana()).toBe(PIERWSZA);
    expect(h.replace.mock.calls).toEqual([[cel]]);
  });

  it('samo pobranie adresu bez skryptu nie zmienia wybranej firmy', async () => {
    const wynik = await pobierz(adresWFirmie('/inbox', PIERWSZA, true));
    expect('ekran' in wynik && renderToStaticMarkup(wynik.ekran)).toContain('Otwieramy firmę Alfa Usługi');
    expect(wybrana()).toBe(DRUGA);
    expect(h.zapisy).toEqual([]);
  });

  it('wybrana już firma otwiera cel od razu, bez drugiego przełączenia', async () => {
    expect(await otworz(adresWFirmie('/reports/ten-miesiac?month=11&year=2026', DRUGA, true))).toBe('→ /reports/ten-miesiac?month=11&year=2026');
    expect(h.zapisy).toEqual([]);
    expect(h.replace).not.toHaveBeenCalled();
  });

  it.each(['//inny.adres', 'https://inny.adres/x', 'javascript:alert(1)', '/\\inny.adres', '', `/otworz-firme?firma=${PIERWSZA}&cel=%2Finbox`])(
    'cel „%s” prowadzi na Pulpit, przy przełączeniu i bez niego',
    async (cel) => {
      expect(await otworz(adresWFirmie(cel, DRUGA, true))).toBe('→ /dashboard');
      await otworz(adresWFirmie(cel, PIERWSZA, true));
      expect(h.replace.mock.calls).toEqual([['/dashboard']]);
    },
  );
});

describe('Z-154: kto nie przełącza firmy', () => {
  it('osoba usunięta z firmy: zdanie bez nazwy firmy i przycisk na Pulpit, wybrana firma zostaje', async () => {
    h.firmy = [firma(DRUGA, 'Beta Handel')];
    const wynik = await pobierz(adresWFirmie('/invoices/f1', PIERWSZA, true));
    const html = 'ekran' in wynik ? renderToStaticMarkup(wynik.ekran) : '';
    expect(html).toContain('Nie masz dostępu do tej firmy');
    expect(html).toContain('poproś właściciela tej firmy o zaproszenie');
    expect(html).toContain('href="/dashboard"');
    expect(html).not.toContain('Alfa');
    expect([wybrana(), h.zapisy]).toEqual([DRUGA, []]);
  });

  it('brak sesji przy renderowaniu strony: logowanie dostaje cały adres, więc cel i firma zostają', async () => {
    h.sesja = false;
    const adres = adresWFirmie('/reports/ten-miesiac?month=11&year=2026', PIERWSZA, true);
    const logowanie = new URL((await otworz(adres)).replace('→ ', ''), 'https://app.example.test');
    expect(logowanie.pathname).toBe('/login');
    expect(logowanie.searchParams.get('redirect')).toBe(adres);
    expect([wybrana(), h.zapisy]).toEqual([DRUGA, []]);
    // Po zalogowaniu ten sam adres przełącza firmę i otwiera cel.
    h.sesja = true;
    await otworz(logowanie.searchParams.get('redirect')!);
    expect([wybrana(), h.replace.mock.calls]).toEqual([PIERWSZA, [['/reports/ten-miesiac?month=11&year=2026']]]);
  });

  it('adres z firmą, która nie jest UUID: to samo zdanie, bez błędu; adres bez firmy otwiera Pulpit', async () => {
    expect(await otworz(adresWFirmie('/inbox', 'nie-uuid', true))).toContain('Nie masz dostępu do tej firmy');
    expect(await otworz('/otworz-firme')).toBe('→ /dashboard');
  });

  it.each([
    ['dostęp odebrany między otwarciem a przełączeniem', () => (h.firmy = [firma(DRUGA, 'Beta Handel')]), 'Brak dostępu do tej organizacji.'],
    ['niepodany drugi krok', () => (h.mfa = 'challenge_required'), 'Wymagana weryfikacja dwuetapowa.'],
    ['wygasła sesja', () => (h.mfa = 'unauthenticated'), 'Niezalogowany.'],
  ])('%s: firma się nie zmienia, a ekran mówi, co dalej', async (_n, zmiana, powod) => {
    const wynik = await pobierz(adresWFirmie('/invoices/f1', PIERWSZA, true));
    zmiana();
    const div = document.createElement('div');
    root = createRoot(div);
    await act(async () => root!.render((wynik as { ekran: ReactElement }).ekran));
    expect(div.textContent).toContain('Nie udało się otworzyć firmy Alfa Usługi');
    expect(div.textContent).toContain(powod);
    expect(div.textContent).toContain('poprosimy o to, a potem otworzymy właściwą stronę');
    expect([...div.querySelectorAll('button, a')].map((x) => x.textContent)).toEqual(['Spróbuj ponownie', 'Przejdź na Pulpit']);
    expect([wybrana(), h.zapisy, h.replace.mock.calls]).toEqual([DRUGA, [], []]);
  });
});
