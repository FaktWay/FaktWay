import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Zapis z otwartej karty trafia tylko do firmy tej karty (UX-01, druga część).
 *
 * Osoba z dwiema firmami ma otwarte Ustawienia firmy A. Druga karta przełącza
 * ją na B, albo traci dostęp do A i proxy samo wybiera B (Z-056). Akcje brały
 * firmę z ciasteczka, więc rachunek, adres albo certyfikat KSeF z karty A
 * zapisywały się w B. Teraz karta odsyła swoją firmę, a akcja odmawia, zanim
 * cokolwiek przeczyta albo zapisze.
 *
 * Prawdziwe: akcje, `requireOrgRole`, `requireUserAndActiveOrg`, 2FA. Atrapy:
 * klienty Supabase, ciasteczka, audyt.
 */
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const m = vi.hoisted(() => ({ sesja: [] as string[], serwis: [] as string[], audyt: vi.fn(), aktywna: '' }));

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (nazwa: string) => (nazwa === 'ksef.active_org' ? { value: m.aktywna } : undefined) }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ logAudit: m.audyt }));
vi.mock('@/lib/api/v1/availability', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/v1/availability')>()),
  isPublicApiEnabled: async () => true,
}));
vi.mock('@/lib/webhooks/network', () => ({ resolveHost: async () => [], httpsTransport: vi.fn() }));
vi.mock('@/lib/billing/dostep-tylko-odczyt', async (orig) => ({
  ...(await orig<typeof import('@/lib/billing/dostep-tylko-odczyt')>()),
  wymagajDostepuDoZapisu: async () => undefined,
}));
vi.mock('@/lib/supabase/server', () => {
  const zapytanie = (dane: unknown) => {
    const q: Record<string, unknown> = {};
    for (const n of ['select', 'eq', 'is', 'in', 'gt', 'not', 'order', 'limit', 'insert', 'update', 'upsert', 'delete']) q[n] = () => q;
    q.maybeSingle = q.single = async () => ({ data: dane, error: null });
    q.then = (ok: (w: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok);
    return q;
  };
  const user = { id: 'u-1', email: 'osoba@example.test', factors: [{ id: 'f', factor_type: 'totp', status: 'verified' }] };
  const createAdminClient = () => ({
    from: (tabela: string) => {
      m.serwis.push(tabela);
      return zapytanie(tabela === 'memberships' ? { role: 'owner', status: 'active' } : tabela === 'tenants' ? { name: 'Firma B' } : null);
    },
  });
  return {
    createAdminClient,
    createClient: async () => ({
      auth: {
        getSession: async () => ({ data: { session: { access_token: 'token-testowy' } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
        getClaims: async () => ({ data: { claims: { sub: user.id, aal: 'aal2' } }, error: null }),
      },
      from: (tabela: string) => {
        m.sesja.push(tabela);
        return zapytanie(null);
      },
      rpc: async (nazwa: string) => {
        m.sesja.push(`rpc:${nazwa}`);
        return { data: null, error: null };
      },
    }),
  };
});
vi.mock('@/lib/supabase/admin', async () => ({ createAdminClient: (await import('@/lib/supabase/server')).createAdminClient }));

type Akcja = (firma: string) => Promise<{ success: boolean; error?: string }>;
function plikZFirma(tresc: string, firma: string | undefined): FormData {
  const dane = new FormData();
  dane.set('file', new File([tresc], 'plik.txt'));
  if (firma !== undefined) dane.set('tenantId', firma);
  return dane;
}
/** Wiersz z karty firmy A. */
const ID_A = '33333333-3333-4333-8333-333333333333';
const PRZELEW = {
  fileFormat: 'camt053',
  przelew: {
    key: `v1:${'a'.repeat(64)}`, account: 'PL61109010140000071219812874', bookingDate: '2026-11-05', amountGrosze: -1000,
    counterpartyName: null, counterpartyAccount: 'PL27114020040000300201355387', title: null, reference: null,
  },
};

/** Dane są poprawne na tyle, żeby bez sprawdzenia firmy akcja doszła do bazy. */
const AKCJE: Array<[string, Akcja]> = [
  ['rachunek firmy', async (f) => (await import('@/app/actions/company-bank-account')).updateCompanyBankAccountAction(null, f)],
  ['nazwa i adres firmy', async (f) => (await import('@/app/actions/company-profile')).updateCompanyProfileAction({ name: 'Firma A', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' }, f)],
  ['data rozpoczęcia działalności', async (f) => (await import('@/app/actions/business-start')).updateBusinessStartAction('2020-05-01', f)],
  ['metoda kasowa', async (f) => (await import('@/app/actions/cash-method')).updateCashMethodAction(true, f)],
  ['zwolnienie z VAT', async (f) => (await import('@/app/actions/vat-exemption')).updateVatExemptionAction('art. 113 ust. 1 ustawy o VAT', f)],
  ['usunięcie logo', async (f) => (await import('@/app/actions/company-logo')).deleteCompanyLogoAction(f)],
  ['certyfikat KSeF', async (f) => (await import('@/components/settings/actions')).uploadCertificateAction({ certificate: 'YQ==', privateKey: 'YQ==' }, f)],
  ['urząd skarbowy', async (f) => (await import('@/app/actions/tax-office')).updateTaxOfficeAction('1433', f)],
  ['wysyłka JPK_V7M', async (f) => (await import('@/app/actions/ksiegowosc-vat')).wyslijJpkV7mAction({ miesiac: '2026-10', nadwyzka: 0, imie: 'Jan', nazwisko: 'Testowy', dataUrodzenia: '1980-01-01', email: 'jan@example.test', kwotaGr: 100 }, f)],
  ['wpis w ewidencji', async (f) => (await import('@/app/actions/ksiegowosc-ewidencja')).dodajWpisRecznyAction({} as never, f)],
  ['wpis w KPiR', async (f) => (await import('@/app/actions/ksiegowosc-ewidencja')).dodajWpisKpirAction({} as never, f)],
  ['spis z natury', async (f) => (await import('@/app/actions/ksiegowosc-ewidencja')).dodajSpisAction({} as never, f)],
  ['ustawienia podatkowe', async (f) => (await import('@/app/actions/ksiegowosc-profil')).zapiszProfilPodatkowyAction({} as never, f)],
  ['zapłata spoza wyliczenia', async (f) => (await import('@/app/actions/ksiegowosc-ten-miesiac')).dodajZaplateRecznaAction({} as never, f)],
  ['zatwierdzenie miesiąca', async (f) => (await import('@/app/actions/ksiegowosc-ten-miesiac')).zatwierdzMiesiacAction({} as never, f)],
  ['pobranie JPK_V7M', async (f) => (await import('@/app/actions/ksiegowosc-vat')).pobierzJpkV7mAction({} as never, f)],
  ['pobranie JPK_EWP', async (f) => (await import('@/app/actions/ksiegowosc-ewidencja')).pobierzJpkEwpAction({} as never, f)],
  ['pobranie JPK_PKPIR', async (f) => (await import('@/app/actions/ksiegowosc-ewidencja')).pobierzJpkPkpirAction({} as never, f)],
  ['faktura spoza KSeF', async (f) => (await import('@/app/actions/faktury-spoza-ksef')).dodajFakturaSpozaKsefAction({}, undefined, f)],
  ['faktury z CSV', async (f) => (await import('@/app/actions/faktury-spoza-ksef')).wliczCsvDoKsiegAction(plikZFirma('', f))],
  ['wyciąg bankowy', async (f) => (await import('@/app/actions/bank-statement')).importBankStatementAction(plikZFirma('111,x', f))],
  ['przelewy do dostawców z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).proposeBankExpensePaymentsAction(plikZFirma('111,x', f))],
  ['pominięcie przelewu z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).skipBankExpenseOperationAction(PRZELEW, f)],
  ['zapłata faktury z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).confirmBankOperationAction({ operationId: ID_A, invoiceId: ID_A, matchKind: 'manual' }, f)],
  ['pominięcie wpływu z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).skipBankOperationAction(ID_A, f)],
  ['cofnięcie wpływu z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).undoBankOperationAction(ID_A, f)],
  ['zapłata podatku z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).confirmBankTaxPaymentAction({ operationId: ID_A, settlementIds: [ID_A], matchKind: 'manual' }, f)],
  ['cofnięcie zapłaty podatku', async (f) => (await import('@/app/actions/bank-statement')).undoBankTaxPaymentAction(ID_A, f)],
  ['zapłata kosztu z wyciągu', async (f) => (await import('@/app/actions/bank-statement')).confirmBankExpensePaymentAction({ ...PRZELEW, expenseIds: [ID_A], matchKind: 'manual' }, f)],
  ['cofnięcie zapłaty kosztu', async (f) => (await import('@/app/actions/bank-statement')).undoBankExpensePaymentAction(ID_A, f)],
  ['zaproszenie do firmy', async (f) => (await import('@/app/actions/organizations')).inviteMemberAction({ email: 'nowy@example.test', role: 'admin' }, f)],
  ['cofnięcie zaproszenia', async (f) => (await import('@/app/actions/organizations')).revokeInvitationAction('33333333-3333-4333-8333-333333333333', f)],
  ['przyjęcie prośby o dostęp', async (f) => (await import('@/app/actions/organizations')).approveJoinRequestAction('33333333-3333-4333-8333-333333333333', 'member', f)],
  ['odrzucenie prośby o dostęp', async (f) => (await import('@/app/actions/organizations')).denyJoinRequestAction('33333333-3333-4333-8333-333333333333', f)],
  ['zmiana roli', async (f) => (await import('@/app/actions/organizations')).changeMembershipRoleAction({ membershipId: '33333333-3333-4333-8333-333333333333', newRole: 'member' }, f)],
  ['link dla księgowej', async (f) => (await import('@/components/settings/accountant-actions')).createAccountantTokenAction({ name: 'Anna', email: 'anna@example.test', accessLevel: 'download', validForDays: 30 }, f)],
  ['odwołanie linku księgowej', async (f) => (await import('@/components/settings/accountant-actions')).revokeAccountantTokenAction(ID_A, f)],
  ['adres kalendarza', async (f) => (await import('@/components/settings/calendar-feed-actions')).createCalendarFeedAction(f)],
  ['usunięcie adresu kalendarza', async (f) => (await import('@/components/settings/calendar-feed-actions')).deleteCalendarFeedAction(f)],
  ['klucz API', async (f) => (await import('@/components/settings/api-keys-actions')).createCompanyKeyAction({ name: 'Program', scopes: ['invoices:read'] }, f)],
  ['odwołanie klucza API', async (f) => (await import('@/components/settings/api-keys-actions')).revokeCompanyKeyAction(ID_A, f)],
  ['webhook', async (f) => (await import('@/components/settings/webhooks-actions')).createWebhookAction({ url: 'https://hooks.example.com/f', events: ['invoice.ksef_accepted'] }, f)],
  ['usunięcie webhooka', async (f) => (await import('@/components/settings/webhooks-actions')).deleteWebhookAction(ID_A, f)],
  ['włączenie webhooka', async (f) => (await import('@/components/settings/webhooks-actions')).enableWebhookAction(ID_A, f)],
  ['domyślne ustawienia faktury', async (f) => (await import('@/app/actions/invoice-defaults')).saveInvoiceDefaultsAction({ paymentMethod: null, paymentDays: 14, accountantCopyEmail: null }, f)],
  ['przywrócenie ustawień faktury', async (f) => (await import('@/app/actions/invoice-defaults')).resetInvoiceDefaultsAction(f)],
  ['szablon maila', async (f) => (await import('@/app/actions/invoice-email-template')).saveInvoiceEmailTemplateAction({ subject: 'Faktura {numer}', body: 'Dzień dobry, faktura {numer}' }, f)],
  ['przywrócenie szablonu maila', async (f) => (await import('@/app/actions/invoice-email-template')).resetInvoiceEmailTemplateAction(f)],
  ['seria numeracji', async (f) => (await import('@/app/actions/numeracja')).createInvoiceSeriesAction({ name: 'Sklep', pattern: '', firstNumber: 1, defaultKinds: [] }, f)],
  ['ustawienia przypomnień', async (f) => (await import('@/app/actions/reminders')).updateReminderSettingsAction({} as never, f)],
  ['domyślna seria', async (f) => (await import('@/app/actions/numeracja')).setDefaultInvoiceSeriesAction(ID_A, 'regular', f)],
  ['ukrycie serii', async (f) => (await import('@/app/actions/numeracja')).setInvoiceSeriesActiveAction(ID_A, false, f)],
  ['usunięcie serii', async (f) => (await import('@/app/actions/numeracja')).deleteInvoiceSeriesAction(ID_A, f)],
  ['eksport', async (f) => (await import('@/app/actions/exports')).startExportAction({ format: 'kpir_excel', periodStart: '2026-10-01', periodEnd: '2026-10-31' }, f)],
  ['ustawienia wysyłki dla księgowej', async (f) => (await import('@/app/actions/exports')).updateAccountantSettingsAction({ co_pilot_enabled: false, accountant_email: '', accountant_name: '', preferred_formats: [], send_day_of_month: 1, include_issued_invoices: true, include_received_invoices: true, include_corrections: true }, f)],
  ['wysyłka do księgowej teraz', async (f) => (await import('@/app/actions/exports')).triggerCoPilotNowAction(10, 2026, f)],
  ['paczka archiwum', async (f) => (await import('@/app/actions/archiwum')).requestDocumentArchiveAction({ kind: 'archive', from: '2026-01', to: '2026-03' }, f)],
  ['produkt w katalogu', async (f) => (await import('@/app/actions/produkty')).createProductAction({ name: 'Usługa', unit: 'szt.', priceNet: '10', vatRate: '23' } as never, f)],
  ['kontrahent z noty', async (f) => (await import('@/app/actions/noty')).addNoteContractorAction('5252241585', f)],
  ['kontrahent z proformy', async (f) => (await import('@/app/actions/proformy')).addQuoteContractorAction('5252241585', f)],
  ['zmiana produktu', async (f) => (await import('@/app/actions/produkty')).updateProductAction(ID_A, { name: 'Usługa', unit: 'szt.', priceNet: '10', vatRate: '23' } as never, f)],
  ['archiwizacja produktu', async (f) => (await import('@/app/actions/produkty')).archiveProductAction(ID_A, f)],
  ['przywrócenie produktu', async (f) => (await import('@/app/actions/produkty')).restoreProductAction(ID_A, f)],
  ['usunięcie produktu', async (f) => (await import('@/app/actions/produkty')).deleteProductAction(ID_A, f)],
  ['cena kontrahenta', async (f) => (await import('@/app/actions/produkty')).saveContractorPriceAction(ID_A, ID_A, { priceNet: '10', priceGross: '' }, f)],
  ['usunięcie ceny kontrahenta', async (f) => (await import('@/app/actions/produkty')).deleteContractorPriceAction(ID_A, ID_A, f)],
];

/** Certyfikat ma też odpaść na sprawdzeniu pliku, nie wcześniej. */
const ODPADA_NA_DANYCH = new Set(['certyfikat KSeF', 'wpis w ewidencji', 'wpis w KPiR', 'spis z natury', 'ustawienia podatkowe', 'zapłata spoza wyliczenia', 'zatwierdzenie miesiąca', 'pobranie JPK_V7M', 'pobranie JPK_EWP', 'pobranie JPK_PKPIR', 'faktura spoza KSeF', 'faktury z CSV', 'wyciąg bankowy', 'przelewy do dostawców z wyciągu', 'webhook', 'seria numeracji']);

const BRAK_WPISU = 'Nie znaleziono wpisu lub brak uprawnień.';

/** Moduły akcji ładowane raz, przed testami: na obciążonym komputerze samo ładowanie przekraczało limit przypadku, a spóźniona akcja psuła następny. */
beforeAll(async () => {
  await import('@/app/actions/company-bank-account');
  await import('@/app/actions/company-profile');
  await import('@/app/actions/business-start');
  await import('@/app/actions/cash-method');
  await import('@/app/actions/vat-exemption');
  await import('@/app/actions/company-logo');
  await import('@/components/settings/actions');
  await import('@/app/actions/tax-office');
  await import('@/app/actions/ksiegowosc-vat');
  await import('@/app/actions/ksiegowosc-ewidencja');
  await import('@/app/actions/ksiegowosc-profil');
  await import('@/app/actions/ksiegowosc-ten-miesiac');
  await import('@/app/actions/faktury-spoza-ksef');
  await import('@/app/actions/bank-statement');
  await import('@/app/actions/organizations');
  await import('@/components/settings/accountant-actions');
  await import('@/components/settings/calendar-feed-actions');
  await import('@/components/settings/api-keys-actions');
  await import('@/components/settings/webhooks-actions');
  await import('@/app/actions/invoice-defaults');
  await import('@/app/actions/invoice-email-template');
  await import('@/app/actions/numeracja');
  await import('@/app/actions/reminders');
  await import('@/app/actions/exports');
  await import('@/app/actions/archiwum');
  await import('@/app/actions/produkty');
  await import('@/app/actions/noty');
  await import('@/app/actions/proformy');
}, 120_000);

beforeEach(() => {
  m.sesja = [];
  m.serwis = [];
  m.audyt.mockReset();
  m.aktywna = B;
  vi.stubEnv('WEBHOOK_SECRETS_ENCRYPTION_KEY', 'k'.repeat(44));
});

describe.each(AKCJE)('%s', (nazwa, akcja) => {
  it.each([
    ['z karty firmy A przy aktywnej firmie B', A],
    ['bez firmy karty (strona sprzed wdrożenia)', undefined as unknown as string],
    // Tak odpowiada `useFirmaKarty()`, gdy ramka i strona są z różnych firm albo dostawcy nie ma.
    ['z pustą firmą', ''],
    ['z firmą `null`', null as unknown as string],
  ])('%s: odmowa z wyjściem, bez odczytu i zapisu', async (_opis, firma) => {
    const wynik = await akcja(firma);
    expect(wynik.success).toBe(false);
    expect(wynik.error).toContain('Aktywna firma zmieniła się od otwarcia formularza (teraz: Firma B).');
    expect(wynik.error).toContain('odśwież tę stronę');
    // Tylko członkostwo i nazwa aktywnej firmy do komunikatu.
    expect({ sesja: m.sesja, serwis: m.serwis, audyt: m.audyt.mock.calls }).toEqual({ sesja: [], serwis: ['memberships', 'tenants'], audyt: [] });
  });

  it('z karty aktywnej firmy: akcja idzie dalej', async () => {
    const wynik = await akcja(B);
    expect(wynik.error ?? '').not.toContain('Aktywna firma zmieniła się');
    // Odwołanie linku dochodzi do zapisu, a zaślepka bazy nie ma tego wiersza; zwolniony jest tylko ten jeden pełny komunikat.
    if (nazwa === 'odwołanie linku księgowej') expect(wynik.error).toBe(BRAK_WPISU);
    else expect(wynik.error ?? '').not.toMatch(/uprawnie|Niezalogowany|dostępu|organizacj/i);
    // Część wejść z tego testu odpada zaraz potem na sprawdzeniu danych; reszta dochodzi do danych firmy.
    if (ODPADA_NA_DANYCH.has(nazwa)) expect({ serwis: m.serwis, blad: wynik.error }).toEqual({ serwis: ['memberships'], blad: nazwa === 'certyfikat KSeF' ? expect.stringMatching(/plik|certyfikat/i) : expect.any(String) });
    else expect(m.serwis.length + m.sesja.length).toBeGreaterThan(1);
  });
});

describe('uzupełnienie NIP-u firmy', () => {
  // Osobno: akcja nie idzie przez `requireOrgRole`, a NIP-u nie da się potem nią zmienić.
  const FIRMA = { nip: '1234567890', name: 'Firma A', street: 'Testowa', buildingNumber: '1', localNumber: '', postalCode: '00-001', city: 'Warszawa' };
  const uzupelnij = async (firma: string) => (await import('@/app/actions/organizations')).completeCompanyNipAction(FIRMA as never, firma);

  it.each([['karta firmy A', A], ['brak firmy', undefined as unknown as string], ['pusta firma', '']])('%s przy aktywnej B: odmowa bez odczytu i zapisu', async (_opis, firma) => {
    expect(await uzupelnij(firma)).toEqual({ success: false, error: expect.stringContaining('Aktywna firma zmieniła się od otwarcia formularza.') });
    expect({ sesja: m.sesja, serwis: m.serwis }).toEqual({ sesja: [], serwis: [] });
  });

  it('karta aktywnej firmy: NIP zapisuje się w niej', async () => {
    expect(await uzupelnij(B)).toEqual({ success: true });
    expect(m.serwis).toEqual(['memberships', 'tenants']);
  });
});

it('cofnięcie zaproszenia, którego nie ma w tej firmie, nie udaje sukcesu', async () => {
  const wynik = await (await import('@/app/actions/organizations')).revokeInvitationAction('33333333-3333-4333-8333-333333333333', B);
  expect(wynik).toEqual({ success: false, error: expect.stringContaining('nie da się cofnąć') });
  expect(m.audyt).not.toHaveBeenCalled();
});

it('wykluczenie z przypomnień kontrahenta, którego nie ma w tej firmie, nie udaje sukcesu', async () => {
  const wynik = await (await import('@/app/actions/reminders')).toggleContractorRemindersAction('33333333-3333-4333-8333-333333333333', true);
  expect(wynik).toEqual({ success: false, error: expect.stringContaining('Nie znaleziono tego kontrahenta w aktywnej firmie') });
});
