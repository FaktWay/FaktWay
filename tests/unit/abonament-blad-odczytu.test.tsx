import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ABO-01 (nocny zespół, 08.12.2026): błąd odczytu abonamentu na stronie
 * Ustawienia → Abonament to „nie wiem”, a nie „firma nie ma abonamentu”.
 *
 * Niezmiennik: baner „30 dni za darmo” i karty planów strona pokazuje tylko
 * wtedy, gdy odczyt się udał i firma nie ma subskrypcji. Gdy odczyt pada
 * (dowolny błąd, dowolna rola), klient widzi komunikat z nazwą braku, nie widzi
 * oferty triala ani kart planów, a operator dostaje zgłoszenie w Sentry.
 * Wcześniej `.catch(() => null)` zamieniał błąd na „brak subskrypcji”: firma
 * z opłaconym albo zaległym abonamentem widziała ofertę triala, a informacja
 * o nieudanej płatności znikała bez słowa (lista kontrolna, pytanie 11).
 */

const mocks = vi.hoisted(() => ({
  pageContext: vi.fn(),
  getActiveSubscription: vi.fn(),
  getLatestPaymentFailureReason: vi.fn(),
  isStripeConfigured: vi.fn(),
  listSubscriptionInvoices: vi.fn(),
  captureException: vi.fn(),
  adminClient: {} as unknown,
}));

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error('redirect:' + path);
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: vi.fn() }),
}));
vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: mocks.pageContext }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.adminClient }));
vi.mock('@/lib/stripe/client', () => ({ isStripeConfigured: mocks.isStripeConfigured }));
vi.mock('@/lib/stripe/subscription', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/stripe/subscription')>()),
  getActiveSubscription: mocks.getActiveSubscription,
  getLatestPaymentFailureReason: mocks.getLatestPaymentFailureReason,
}));
vi.mock('@/lib/billing/faktury-abonamentu', () => ({ listSubscriptionInvoices: mocks.listSubscriptionInvoices }));
vi.mock('@/lib/stripe/checkout', () => ({ createCheckoutSession: vi.fn() }));
vi.mock('@/lib/stripe/portal', () => ({ createPortalSession: vi.fn() }));
vi.mock('@/lib/stripe/customer-email', () => ({ syncStripeCustomerEmail: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/audit/log-system', () => ({ logAuditSystem: vi.fn() }));
vi.mock('@/lib/auth/sensitive-mfa', () => ({
  assertSensitiveMfa: vi.fn(),
  SensitiveMfaRequiredError: class extends Error {},
}));
vi.mock('@sentry/nextjs', () => ({ captureException: mocks.captureException, captureMessage: vi.fn() }));

import BillingPage from '@/app/(dashboard)/settings/billing/page';

/** Oferta dla firmy bez abonamentu: baner triala i karty planów (lista funkcji planu). */
const OFERTA_TRIALA = '30 dni za darmo';
const KARTA_PLANU = 'Faktury sprzedaż + zakupy bez limitu';
const KOMUNIKAT_BLEDU = 'Nie udało się wczytać abonamentu';
/** Lista faktur za abonament nie zależy od odczytu subskrypcji i zostaje przy błędzie. */
const LISTA_FAKTUR = 'Faktury za abonament';

const ROLE = ['owner', 'admin', 'member', 'accountant'] as const;

/** Rodzaje błędu odczytu: PostgREST (z `getActiveSubscription`), przerwane połączenie, coś nie-Error. */
const BLEDY: ReadonlyArray<readonly [string, unknown]> = [
  ['błąd PostgREST', new Error('subscription lookup failed: canceling statement due to statement timeout')],
  ['przerwane połączenie', new TypeError('fetch failed')],
  ['odrzucenie bez obiektu Error', 'ECONNRESET'],
];

const subskrypcja = (status: 'active' | 'past_due' | 'trialing') => ({
  id: 'sub-row',
  tenant_id: 't-1',
  stripe_subscription_id: 'sub_Test',
  stripe_customer_id: 'cus_Test',
  stripe_price_id: 'price_monthly',
  status,
  plan: 'monthly' as const,
  current_period_start: '2026-11-02T10:00:00.000Z',
  current_period_end: '2026-12-02T10:00:00.000Z',
  trial_start: null,
  trial_end: status === 'trialing' ? '2026-12-20T10:00:00.000Z' : null,
  cancel_at_period_end: false,
  canceled_at: null,
  last_webhook_at: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pageContext.mockResolvedValue({ role: 'owner', tenantId: 't-1', user: { id: 'u-1', email: 'wlasciciel@example.test' } });
  mocks.isStripeConfigured.mockReturnValue(true);
  mocks.getLatestPaymentFailureReason.mockResolvedValue(null);
  mocks.listSubscriptionInvoices.mockResolvedValue([]);
  mocks.adminClient = {};
});

async function stronaHtml(): Promise<string> {
  return renderToStaticMarkup(await BillingPage({ searchParams: Promise.resolve({}) }));
}

describe('ABO-01: błąd odczytu abonamentu to nie „brak abonamentu”', () => {
  for (const rola of ROLE) {
    for (const [nazwa, blad] of BLEDY) {
      it(`${rola}, ${nazwa}: bez oferty triala i kart planów, z komunikatem i zgłoszeniem`, async () => {
        mocks.pageContext.mockResolvedValue({ role: rola, tenantId: 't-1', user: { id: 'u-1', email: 'osoba@example.test' } });
        mocks.getActiveSubscription.mockRejectedValue(blad);

        const html = await stronaHtml();

        expect(html).not.toContain(OFERTA_TRIALA);
        expect(html).not.toContain(KARTA_PLANU);
        expect(html).toContain(KOMUNIKAT_BLEDU);
        expect(html).toContain(LISTA_FAKTUR);
        expect(mocks.captureException).toHaveBeenCalledTimes(1);
        expect(mocks.captureException.mock.calls[0]?.[0]).toBe(blad);
      });
    }
  }

  it('prawdziwy odczyt z błędem bazy (getActiveSubscription rzuca po odpowiedzi PostgREST z błędem): komunikat, bez oferty', async () => {
    const prawdziwy = await vi.importActual<typeof import('@/lib/stripe/subscription')>('@/lib/stripe/subscription');
    const zapytania: string[] = [];
    const odpowiedz = { data: null, error: { message: 'canceling statement due to statement timeout' } };
    const lancuch: Record<string, unknown> = {};
    for (const metoda of ['select', 'eq', 'not', 'order', 'limit']) lancuch[metoda] = () => lancuch;
    lancuch.maybeSingle = async () => odpowiedz;
    mocks.adminClient = {
      from: (tabela: string) => {
        zapytania.push(tabela);
        return lancuch;
      },
    };
    mocks.getActiveSubscription.mockImplementation((tenantId: string) => prawdziwy.getActiveSubscription(tenantId));

    const html = await stronaHtml();

    expect(zapytania).toEqual(['subscriptions']);
    expect(html).not.toContain(OFERTA_TRIALA);
    expect(html).not.toContain(KARTA_PLANU);
    expect(html).toContain(KOMUNIKAT_BLEDU);
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
    expect(String(mocks.captureException.mock.calls[0]?.[0])).toContain('subscription lookup failed');
  });

  it('błąd odczytu nie pyta o przyczynę nieudanej płatności (nie wiemy, czy jest zaległość)', async () => {
    mocks.getActiveSubscription.mockRejectedValue(new Error('subscription lookup failed: boom'));
    await stronaHtml();
    expect(mocks.getLatestPaymentFailureReason).not.toHaveBeenCalled();
  });
});

describe('ABO-01: odczyt udany, zachowanie bez zmian', () => {
  it('firma bez subskrypcji (odczyt udany, null): oferta triala i karty planów dla właściciela, bez komunikatu błędu', async () => {
    mocks.getActiveSubscription.mockResolvedValue(null);
    const html = await stronaHtml();
    expect(html).toContain(OFERTA_TRIALA);
    expect(html).toContain(KARTA_PLANU);
    expect(html).not.toContain(KOMUNIKAT_BLEDU);
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  for (const status of ['active', 'past_due', 'trialing'] as const) {
    it(`firma z subskrypcją (${status}): bez oferty triala, bez kart planów i bez komunikatu błędu`, async () => {
      mocks.getActiveSubscription.mockResolvedValue(subskrypcja(status));
      const html = await stronaHtml();
      expect(html).not.toContain(OFERTA_TRIALA);
      expect(html).not.toContain(KARTA_PLANU);
      expect(html).not.toContain(KOMUNIKAT_BLEDU);
      expect(mocks.captureException).not.toHaveBeenCalled();
    });
  }

  it('Stripe nieskonfigurowany: bez odczytu abonamentu, bez komunikatu błędu', async () => {
    mocks.isStripeConfigured.mockReturnValue(false);
    const html = await stronaHtml();
    expect(mocks.getActiveSubscription).not.toHaveBeenCalled();
    expect(html).not.toContain(KOMUNIKAT_BLEDU);
  });
});

it('odmowa płatności po zmianie firmy mówi, jak iść dalej', async () => {
  // Menu konta w karcie może jeszcze pokazywać starą firmę, więc pierwszym krokiem jest odświeżenie.
  const html = renderToStaticMarkup(await BillingPage({ searchParams: Promise.resolve({ error: 'firma-zmieniona' }) }));
  expect(html).toContain('Nic nie zmieniliśmy');
  expect(html).toContain('Odśwież stronę');
});
