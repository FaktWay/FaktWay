/**
 * Stałe dane testowe. NIP-y celowo fikcyjne (KSeF test env) — zgodnie z
 * AGENTS.md (KSEF_ENV=test). Wszystkie domeny w `.test` lub `example.com`,
 * żeby przypadkiem nie trafiło do prawdziwej skrzynki przy nieudanym mocku.
 */

export const TEST_NIP_SELLER = '1234567890';
export const TEST_NIP_BUYER = '9876543210';
export const TEST_NIP_EU = 'DE123456789';

export const TEST_PASSWORD = 'E2ePass2026!Strong';

export const TEST_COMPANY = {
  name: 'E2E Test Sp. z o.o.',
  nip: TEST_NIP_SELLER,
  street: 'ul. Testowa 1',
  city: 'Warszawa',
  postalCode: '00-001',
  country: 'PL',
  bankAccount: '12 1020 1026 0000 0102 0000 0001',
} as const;

export const TEST_BUYER = {
  name: 'Klient Testowy Sp. z o.o.',
  nip: TEST_NIP_BUYER,
  street: 'ul. Klienta 5',
  city: 'Kraków',
  postalCode: '30-001',
  country: 'PL',
} as const;

const NIP_WAGI = [6, 5, 7, 2, 3, 4, 5, 6, 7];

/**
 * Losowy NIP, który nie może należeć do żadnej firmy: suma kontrolna
 * pierwszych dziewięciu cyfr daje resztę 10, a takiego NIP-u urząd nie nadaje
 * (tak samo jak `TEST_NIP_SELLER`). Nigdy nie zwraca `TEST_NIP_SELLER`, bo pod
 * nim stoi lokalna firma dev (`scripts/dev/baza-lokalna.sh`), a sprzątanie
 * testu usuwa wszystkie firmy swojego konta.
 */
export function fictionalNip(): string {
  for (;;) {
    const digits = Array.from({ length: 9 }, (_, i) => (i === 0 ? 1 + Math.floor(Math.random() * 9) : Math.floor(Math.random() * 10)));
    const sum = digits.reduce((acc, d, i) => acc + d * NIP_WAGI[i]!, 0);
    if (sum % 11 !== 10) continue;
    const nip = `${digits.join('')}${Math.floor(Math.random() * 10)}`;
    if (nip !== TEST_NIP_SELLER) return nip;
  }
}

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@ksef-saas.test`;
}

export function uniqueInvoiceNumber(): string {
  return `FV/E2E/${Date.now()}`;
}

export const KSEF_MOCK_REFERENCE = '20260512-TEST-REF-0001';
export const KSEF_MOCK_NUMBER = '1234567890-20260512-AAAAAA000001-AB';

/**
 * C1: pełny zestaw w CI biegnie na buildzie produkcyjnym pod http://localhost.
 * Zaufany adres aplikacji (`lib/auth/trusted-origin.ts`) przyjmuje wtedy tylko
 * https, więc biometria i reset hasła odmawiają. Testy tych ścieżek są tu
 * pomijane (`test.skip`), a nie oznaczone `test.fail`: ten przyjąłby każdą
 * porażkę, także prawdziwy błąd logowania. Biegną lokalnie (`pnpm dev`)
 * i pobiegną w CI, gdy środowisko dostanie https.
 * `E2E_BUILD_PRODUKCYJNY=1` ustawia `scripts/ci/e2e-dymny.sh` (build i `next start`).
 */
export const PRODUKCJA_NA_HTTP =
  Boolean(process.env.CI) &&
  process.env.E2E_BUILD_PRODUKCYJNY === '1' &&
  /^http:\/\//.test(process.env.E2E_BASE_URL ?? '');
export const POWOD_PRODUKCJA_NA_HTTP =
  'C1: ograniczenie środowiska: build produkcyjny na http://localhost, a zaufany adres aplikacji (lib/auth/trusted-origin.ts) wymaga wtedy https; pobiegnie po https w CI';
