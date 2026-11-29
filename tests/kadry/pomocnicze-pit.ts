import { PARAMETRY_PIT, type ParametryPit } from '@/lib/kadry/pit/parametry';

const PODPIS = { kto: 'Księgowa Testowa', data: '2026-11-29' };

/**
 * Rejestr PIT z podpisami i danymi schematów WYŁĄCZNIE do testów (jak
 * `ZUS_PODPISANY` dla K5): ten sam obiekt produkcyjny z wypełnionymi
 * schematami. Wartości są atrapami testowymi, nie schematami MF.
 */
export const PIT_PODPISANY: Readonly<Record<number, ParametryPit>> = {
  2026: {
    ...PARAMETRY_PIT[2026],
    pit11: { przestrzenNazw: 'urn:faktway:test:pit11', wersjaSchematu: 'test-a', sprawdzila: PODPIS },
    pit4r: { przestrzenNazw: 'urn:faktway:test:pit4r', wersjaSchematu: 'test-b', sprawdzila: PODPIS },
  },
};
