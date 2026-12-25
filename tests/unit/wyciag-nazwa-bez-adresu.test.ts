import { describe, expect, it } from 'vitest';

import { nazwaBezAdresu } from '@/lib/import/bank/tekst';

/** Zapisy „nazwa i adres” jak w `wyciag-bankowy-parsery.test.ts` (MT940 PKO BP i ING, CSV PKO BP) i sama nazwa z CAMT.053. */
describe('nazwaBezAdresu', () => {
  it.each<[string | null, string | null]>([
    ['ŻÓŁTA ŁÓDŹ SP. Z O.O. UL. KRÓTKA 1 00-950 WARSZAWA', 'ŻÓŁTA ŁÓDŹ SP. Z O.O.'],
    ['Źródło Wiedzy Sp. z o.o. ul. Długa 5 00-950 Warszawa', 'Źródło Wiedzy Sp. z o.o.'],
    ['Jan Testowy, ul.Polna 3/4, 00-950 Warszawa', 'Jan Testowy'],
    ['JAN TESTOWY UL POLNA 3', 'JAN TESTOWY'],
    ['JAN TESTOWY OS. SŁONECZNE 7 M. 2 00-950 WARSZAWA', 'JAN TESTOWY'],
    ['ANNA PRZYKŁADOWA AL. JANA PAWŁA II 10', 'ANNA PRZYKŁADOWA'],
    // Bez skrótu ulicy: kod pocztowy, a przed nim ulica z numerem.
    ['JAN TESTOWY POLNA 3 00-950 WARSZAWA', 'JAN TESTOWY'],
    ['JAN TESTOWY DŁUGA 5A/12 00-950 WARSZAWA', 'JAN TESTOWY'],
    ['ANNA WZORCOWA POLNA 3 M. 5 00-950 WARSZAWA', 'ANNA WZORCOWA'],
    ['ANNA WZORCOWA POLNA 3 M.5 00-950 WARSZAWA', 'ANNA WZORCOWA'],
    ['ANNA WZORCOWA POLNA 3 LOK. 5 00-950 WARSZAWA', 'ANNA WZORCOWA'],
    ['Jan Testowy, Polna 3, 00-950 Warszawa', 'Jan Testowy'],
    ['JAN TESTOWY 00-950 WARSZAWA', 'JAN TESTOWY'],
    ['JAN TESTOWY 3 00-950 WARSZAWA', 'JAN TESTOWY'],
    // Numeru w nazwie firmy nie da się odróżnić od numeru domu: znika sam numer.
    ['FIRMA USŁUGI 24 00-950 WARSZAWA', 'FIRMA USŁUGI'],
    ['WSPÓLNOTA MIESZKANIOWA UL. POLNA 3 00-950 WARSZAWA', 'WSPÓLNOTA MIESZKANIOWA UL. POLNA 3 00-950 WARSZAWA'],
    // Nazwy bez adresu zostają całe.
    ['Jan Testowy', 'Jan Testowy'],
    ['  JAN   TESTOWY ', 'JAN TESTOWY'],
    ['SKLEP.PL Sp. z o.o.', 'SKLEP.PL Sp. z o.o.'],
    ['Paul Testowy Usługi 24', 'Paul Testowy Usługi 24'],
    ['Biuro 2000 S.C.', 'Biuro 2000 S.C.'],
    ['UL. POLNA 3 00-950 WARSZAWA', null],
    ['', null],
    [null, null],
  ])('%s → %s', (zapis, nazwa) => {
    expect(nazwaBezAdresu(zapis)).toBe(nazwa);
  });
});
