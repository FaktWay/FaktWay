import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { adresListyKosztow } from '@/lib/expenses/powrot-na-liste';
import { bladSumyKwot, bruttoPoPoprawce, ZDANIE_BEZ_PODZIALU, ZDANIE_SUMY } from '@/lib/expenses/suma-kwot';

/** Z-179, punkty 2 i 3: reguły wspólne dla formularza i serwera. */

const kwoty = (net: number, vat: number, gross: number) => ({ net, vat, gross });

describe('bladSumyKwot', () => {
  const zapisane = kwoty(100, 23, 123);

  it.each([
    ['zgodne co do grosza', kwoty(200, 46, 246), null],
    ['2 grosze w górę', kwoty(100, 24, 124.02), null],
    ['2 grosze w dół', kwoty(100, 24, 123.98), null],
    ['3 grosze w górę', kwoty(100, 24, 124.03), ZDANIE_SUMY],
    ['3 grosze w dół', kwoty(100, 24, 123.97), ZDANIE_SUMY],
    ['VAT wpisany z dopisanym zerem', kwoty(100, 230, 123), ZDANIE_SUMY],
    ['korekta na minus', kwoty(-100, -23, -123), null],
    ['korekta na minus z różnicą', kwoty(-100, -23, -123.03), ZDANIE_SUMY],
    ['samo brutto', kwoty(0, 0, 50), ZDANIE_BEZ_PODZIALU],
    ['całe brutto w netto', kwoty(50, 0, 50), null],
    ['kwota, która nie jest liczbą', kwoty(Number.NaN, 23, 123), ZDANIE_SUMY],
  ])('%s', (_nazwa, nowe, oczekiwane) => {
    expect(bladSumyKwot(zapisane, nowe)).toBe(oczekiwane);
  });

  it('zapis bez zmiany kwot przechodzi także przy niezgodnych i przy samym brutto', () => {
    for (const k of [kwoty(100, 230, 123), kwoty(0, 0, 50)]) expect(bladSumyKwot(k, { ...k })).toBeNull();
  });

  it('dokument z samym brutto: po zmianie jednej kwoty zdanie mówi, gdzie ją wpisać', () => {
    expect(bladSumyKwot(kwoty(0, 0, 50), kwoty(0, 0, 60))).toBe(ZDANIE_BEZ_PODZIALU);
    expect(bladSumyKwot(kwoty(0, 0, 50), kwoty(40, 0, 50))).toBe(ZDANIE_BEZ_PODZIALU);
  });
});

describe('bruttoPoPoprawce', () => {
  it.each([
    ['100 + 230 = 330, VAT poprawiony na 23', kwoty(100, 230, 330), 100, 23, 123],
    ['różnica 1 grosza z dokumentu zostaje', kwoty(100, 23, 123.01), 100, 24, 124.01],
    ['różnica 2 groszy w dół zostaje', kwoty(100, 23, 122.98), 110, 23, 132.98],
    ['suma bez ogonka z ułamków', kwoty(0.1, 0, 0.1), 0.1, 0.2, 0.3],
    ['korekta na minus', kwoty(-100, -23, -123), -100, -8, -108],
    ['kwoty niezgodne przed poprawką: brutto zostaje', kwoty(100, 230, 123), 100, 23, null],
    ['pole jeszcze puste', kwoty(100, 23, 123), Number.NaN, 23, null],
  ])('%s', (_nazwa, zapisane, net, vat, oczekiwane) => {
    expect(bruttoPoPoprawce(zapisane, net, vat)).toBe(oczekiwane);
  });
});

describe('adresListyKosztow', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-27T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['2026-11', '/expenses?miesiac=2026-11'],
    ['unreviewed', '/expenses?filter=unreviewed'],
    ['do-zaplaty', '/expenses?filter=do-zaplaty'],
    [undefined, '/expenses'],
    ['2026-13', '/expenses'],
    ['2027-01', '/expenses'],
    ['https://zly.example', '/expenses'],
    ['//zly.example', '/expenses'],
    ['2026-11&filter=unreviewed', '/expenses'],
    [['2026-11', '2026-10'], '/expenses'],
  ])('%s → %s', (lista, adres) => {
    expect(adresListyKosztow(lista)).toBe(adres);
  });
});
