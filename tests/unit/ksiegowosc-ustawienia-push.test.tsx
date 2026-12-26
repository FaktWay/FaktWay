// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Przełącznik push „Księgowość” (plan księgowości JDG, K5, 00169): widzi go
 * tylko firma w pilotażu; brak kolumny w wierszu (przed 00169) znaczy
 * „włączone”, tak jak domyślna wartość w bazie.
 */

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/actions/push-subscriptions', () => ({ updatePushPreferencesAction: vi.fn(), unsubscribePushAction: vi.fn() }));
vi.mock('@/hooks/use-push-notifications', () => ({
  usePushNotifications: () => ({ isSupported: true, permission: 'granted', isSubscribed: true, isLoading: false, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));

/** Strona ustawień (Z-138): prawdziwe `czytajBiuroKlienta` i komponent, atrapy sesji, flagi `biuroEnabled` i wyłącznika modułu. */
const strona = vi.hoisted(() => ({ modul: false as boolean | Error, flagaBiura: true, biuro: [] as unknown[] | Error, firmy: [] as unknown[], rola: 'owner', biuroKlienta: 'biuro-A', pracownicy: [] as { user_id: string }[] | Error }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const l = { select: () => l, eq: () => l, order: async () => ({ data: [subskrypcja], error: null }) };
    return {
      from: () => l,
      rpc: async (fn: string, args: { p_tenant: string }) => {
        strona.firmy.push([fn, args.p_tenant]);
        return strona.biuro instanceof Error ? { data: null, error: strona.biuro } : { data: strona.biuro, error: null };
      },
    };
  },
}));
vi.mock('@/lib/dashboard-shell-data', () => ({
  getDashboardSessionUser: async () => ({ id: 'u1' }),
  getCachedMembershipRowsWithTenants: async () => [{ organization_id: 'firma-2', role: 'owner' }, { organization_id: 'firma-1', role: strona.rola }],
}));
/** Tabele biura dla prawdziwego `pracownicyBiuraFirmy` (Z-154). */
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (tabela: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: tabela === 'biuro_klienci' ? { biuro_id: strona.biuroKlienta } : null, error: null }),
        in: async (_k: string, osoby: string[]) =>
          strona.pracownicy instanceof Error ? { data: null, error: strona.pracownicy } : { data: strona.pracownicy.filter((p) => osoby.includes(p.user_id)), error: null },
      };
      return q;
    },
  }),
}));
vi.mock('@/lib/supabase/active-org', () => ({ getActiveOrgIdFromCookies: async () => 'firma-1' }));
vi.mock('@/lib/email/settings-toggle', () => ({ readDisabledEmailCategories: async () => [] }));
vi.mock('@/app/(dashboard)/settings/notifications/_components/email-preferences', () => ({ EmailPreferences: () => null }));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlagForExecution: async (flaga: string) => flaga === 'biuroEnabled' && strona.flagaBiura }));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({
  czyKsiegowoscWlaczona: async () => {
    if (strona.modul instanceof Error) throw strona.modul;
    return { wlaczony: strona.modul };
  },
}));

const { default: NotificationsPage } = await import('@/app/(dashboard)/settings/notifications/page');
const { NotificationsSettings } = await import('@/components/pwa/notifications-settings');

const subskrypcja = {
  id: 's1',
  endpoint: 'https://fcm.googleapis.com/fcm/send/x',
  device_type: 'mobile',
  device_name: 'Telefon',
  created_at: '2026-11-01T10:00:00Z',
  notify_invoice_accepted: true,
  notify_invoice_rejected: true,
  notify_payment_received: true,
  notify_cert_expiry: true,
  notify_inbox_new: false,
} as never;

/** Stan przełącznika po id: Switch daje `aria-checked`, `data-checked` albo ukryte pole wyboru. */
function wlaczony(html: string, id: string): boolean | null {
  const div = document.createElement('div');
  div.innerHTML = html;
  const el = div.querySelector(`#${id}`);
  if (!el) return null;
  if (el.hasAttribute('aria-checked')) return el.getAttribute('aria-checked') === 'true';
  if (el instanceof HTMLInputElement) return el.checked;
  return el.hasAttribute('data-checked');
}

describe('ustawienia push', () => {
  it('firma w pilotażu: przełącznik „Księgowość”, domyślnie włączony; poza pilotażem go nie ma', () => {
    const wPilotazu = renderToStaticMarkup(<NotificationsSettings subscriptions={[subskrypcja]} ksiegowosc />);
    expect(wPilotazu).toContain('Księgowość');
    expect(wlaczony(wPilotazu, 'push-s1-notify_ksiegowosc')).toBe(true);
    expect(renderToStaticMarkup(<NotificationsSettings subscriptions={[subskrypcja]} />)).not.toContain('Księgowość');
  });

  it('wyłączona zgoda zostaje wyłączona, a pozostałe przełączniki działają jak dotąd', () => {
    const html = renderToStaticMarkup(
      <NotificationsSettings subscriptions={[{ ...(subskrypcja as object), notify_ksiegowosc: false } as never]} ksiegowosc />,
    );
    expect(wlaczony(html, 'push-s1-notify_ksiegowosc')).toBe(false);
    expect(wlaczony(html, 'push-s1-notify_inbox_new')).toBe(false);
    expect(wlaczony(html, 'push-s1-notify_cert_expiry')).toBe(true);
  });
});

describe('Z-138: strona „Powiadomienia” w firmie z biurem', () => {
  const BIURO = [{ biuro_id: 'biuro-A', nazwa: 'Biuro testowe', logo_storage_key: null }];
  const html = async () => renderToStaticMarkup(await NotificationsPage());
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(strona, { modul: false, flagaBiura: true, biuro: BIURO, firmy: [], rola: 'owner', pracownicy: [] });
  });

  it('biuro bez modułu: przełącznik „Księgowość” jest i mówi tylko o składkach', async () => {
    const tresc = await html();
    expect(wlaczony(tresc, 'push-s1-notify_ksiegowosc')).toBe(true);
    expect(tresc).toContain('Terminy składek ZUS z kwot, które wysłało biuro');
    expect(tresc).not.toContain('ryczałtu');
    expect(strona.firmy).toEqual([['biuro_klienta', 'firma-1']]);
  });

  it.each([
    ['z modułem i z biurem', { modul: true }],
    ['z modułem bez biura', { modul: true, biuro: [] }],
    ['z modułem, gdy nie udało się odczytać biura', { modul: true, biuro: new Error('awaria') }],
  ])('firma %s: przełącznik z opisem jak dotąd', async (_n, stan) => {
    Object.assign(strona, stan);
    const tresc = await html();
    expect(wlaczony(tresc, 'push-s1-notify_ksiegowosc')).toBe(true);
    expect(tresc).toContain('Wyliczone rozliczenie miesiąca i terminy ryczałtu oraz składek ZUS');
  });

  it('nieudany odczyt modułu nie chowa przełącznika klientowi biura', async () => {
    strona.modul = new Error('awaria');
    expect(wlaczony(await html(), 'push-s1-notify_ksiegowosc')).toBe(true);
  });

  it.each([
    ['bez biura i bez modułu', { biuro: [] }],
    ['z biurem przy wyłączonej fladze biuroEnabled', { flagaBiura: false }],
    ['bez modułu, gdy nie udało się odczytać biura', { biuro: new Error('awaria') }],
  ])('firma %s: przełącznika nie ma', async (_n, stan) => {
    Object.assign(strona, stan);
    expect(wlaczony(await html(), 'push-s1-notify_ksiegowosc')).toBeNull();
  });

  // Z-154: przełącznik widzą tylko osoby, które te powiadomienia dostają (`ODBIORCY_KSIEGOWOSCI`, bez pracowników biura).
  it.each([
    ['właściciel', { rola: 'owner' }, true],
    ['administrator', { rola: 'admin' }, true],
    ['księgowy', { rola: 'accountant' }, null],
    ['członek', { rola: 'member' }, null],
    ['właściciel, który pracuje w biurze tej firmy', { rola: 'owner', pracownicy: [{ user_id: 'u1' }] }, null],
    ['administrator, który pracuje w biurze tej firmy', { rola: 'admin', pracownicy: [{ user_id: 'u1' }] }, null],
    ['pracownik biura przy wyłączonym panelu biura (push idzie wtedy do niego)', { rola: 'owner', pracownicy: [{ user_id: 'u1' }], flagaBiura: false }, true],
    ['właściciel, gdy nie udało się odczytać pracowników biura', { rola: 'owner', pracownicy: new Error('awaria') }, true],
  ])('Z-154, moduł włączony, %s', async (_n, stan, oczekiwane) => {
    Object.assign(strona, { modul: true }, stan);
    expect(wlaczony(await html(), 'push-s1-notify_ksiegowosc')).toBe(oczekiwane);
  });
});
