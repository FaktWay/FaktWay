/**
 * Zaślepki publicznych usług (VIES, biała lista MF, NBP) dla nocnego pełnego
 * zestawu E2E (Z-001, `docs/runbooks/e2e-noc.md`).
 *
 * `USLUGI_ZEWNETRZNE=zaslepki` przełącza klienty z `lib/validation/vies-client.ts`,
 * `lib/validation/whitelist-client.ts` i `lib/nbp/client.ts` na stałe odpowiedzi
 * bez sieci: awaria cudzej usługi nie robi czerwonej nocy, a zmyślone NIP-y
 * nie wychodzą do urzędów.
 *
 * Fail-closed: zmienna działa tylko tam, gdzie `isBypassAllowedEnv()` potwierdza
 * środowisko testowe (NODE_ENV test/development albo jawny `APP_ENV=test` przy
 * buildzie produkcyjnym, jak w nocy). Na produkcji, przy nieznanej wartości
 * albo bez znacznika klient RZUCA, zamiast po cichu wołać prawdziwą usługę
 * albo po cichu zwracać zmyślone dane. Wyjście: usunąć zmienną ze środowiska.
 */

import type { NbpRate } from '@/lib/flo/nbp';
import { czyDzienRoboczy } from '@/lib/ksiegowosc/kalendarz';
import { isBypassAllowedEnv } from '@/lib/security/environment';

export const ZMIENNA_ZASLEPEK = 'USLUGI_ZEWNETRZNE';
const WARTOSC_ZASLEPEK = 'zaslepki';

/** Stała data odpowiedzi zaślepki: ta sama odpowiedź dla tego samego wejścia. */
const DATA_ZASLEPKI = '2026-01-01T00:00:00.000Z';

/**
 * Czy klient ma odpowiadać zaślepką? Brak zmiennej: `false` (prawdziwa usługa).
 * Zmienna poza środowiskiem testowym albo z inną wartością: błąd.
 */
export function zaslepkiUslugWlaczone(): boolean {
  const value = (process.env[ZMIENNA_ZASLEPEK] ?? '').trim();
  if (!value) return false;
  if (value !== WARTOSC_ZASLEPEK) {
    throw new Error(
      `${ZMIENNA_ZASLEPEK}="${value}": jedyna dozwolona wartość to "${WARTOSC_ZASLEPEK}". Usuń zmienną albo popraw wartość.`,
    );
  }
  if (!isBypassAllowedEnv()) {
    throw new Error(
      `${ZMIENNA_ZASLEPEK}=${WARTOSC_ZASLEPEK} jest ustawiona poza środowiskiem testowym (brak APP_ENV=test albo znacznik produkcji). Zaślepki VIES, białej listy i NBP nie działają na produkcji: usuń zmienną.`,
    );
  }
  return true;
}

// ============================================================================
// VIES
// ============================================================================

export function zaslepkaVies(countryCode: string, vatNumber: string) {
  return {
    success: true as const,
    countryCode,
    vatNumber,
    isValid: true,
    legalName: `Kontrahent testowy ${countryCode}${vatNumber}`,
    registeredAddress: 'Ulica Testowa 1, 00-001 Miasto',
    requestDate: DATA_ZASLEPKI,
    rawResponse: { zaslepka: true },
  };
}

// ============================================================================
// Biała lista MF
// ============================================================================

/**
 * Jedyny rachunek firmy w zaślepce wykazu: NRB (26 cyfr) wyliczony z NIP-u.
 * Cyfry kontrolne jak w IBAN (mod 97, „PL00” na końcu jako 252100), bo rachunek
 * firmy i plik przelewów sprawdzają je przez `validateIban`.
 */
export function rachunekZaslepki(nip: string): string {
  const numer = `${nip}${'0'.repeat(14)}`;
  const kontrolne = BigInt(98) - (BigInt(`${numer}252100`) % BigInt(97));
  return `${String(kontrolne).padStart(2, '0')}${numer}`;
}

export function zaslepkaBialejListy(nip: string) {
  return {
    success: true as const,
    nip,
    legalName: `Podatnik testowy ${nip}`,
    vatStatus: 'active' as const,
    registrationLegalDate: '2020-01-01',
    registeredAddress: 'Ulica Testowa 1, 00-001 Miasto',
    bankAccounts: [rachunekZaslepki(nip)],
    hasVirtualAccounts: false,
    rawResponse: { zaslepka: true },
  };
}

export function zaslepkaSprawdzeniaRachunku(nip: string, account: string, date: string) {
  const [rok, miesiac, dzien] = date.split('-');
  return {
    status: account === rachunekZaslepki(nip) ? ('assigned' as const) : ('not_assigned' as const),
    requestId: `zaslepka-${nip}-${date}`,
    // Format odpowiedzi MF: DD-MM-RRRR GG:MM:SS.
    requestDateTime: `${dzien}-${miesiac}-${rok} 00:00:00`,
  };
}

// ============================================================================
// NBP
// ============================================================================

/** Stałe kursy średnie zaślepki. Waluta spoza listy: brak tabel, jak 404 z NBP. */
const KURSY_ZASLEPKI: Record<string, number> = {
  EUR: 4.3,
  USD: 4.0,
  GBP: 5.1,
  CHF: 4.6,
  CZK: 0.17,
};

/**
 * Tabele A z dni roboczych w zakresie [od, do]: bez weekendów i dni ustawowo
 * wolnych. Aplikacja poznaje „ostatni dzień roboczy przed datą” po tym, że
 * tabela jest (`rateBefore`), więc tabela ze święta dałaby zły dzień kursu.
 */
export function zaslepkaTabelNbp(currency: string, fromIso: string, toIso: string): NbpRate[] {
  const upper = currency.toUpperCase();
  const mid = KURSY_ZASLEPKI[upper];
  if (mid === undefined) return [];
  const tables: NbpRate[] = [];
  const end = Date.parse(`${toIso}T00:00:00.000Z`);
  for (let t = Date.parse(`${fromIso}T00:00:00.000Z`); t <= end; t += 86_400_000) {
    const day = new Date(t);
    if (!czyDzienRoboczy(day)) continue;
    // Dzień kalendarzowy tabeli NBP: części UTC daty zbudowanej z RRRR-MM-DD, bez strefy.
    const iso = `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`;
    const dayOfYear = Math.floor((t - Date.UTC(day.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
    tables.push({
      currency: upper,
      mid,
      tableNo: `${String(dayOfYear).padStart(3, '0')}/A/NBP/${day.getUTCFullYear()}`,
      effectiveDate: iso,
    });
  }
  return tables;
}
