import { describe, expect, it } from 'vitest';

import { DALEKO, odczytajOdpowiedzOkres, okresDaleko, okresFaktury, okresKorekty, pytanieDlaTelefonu } from '@/lib/ksiegowosc/pytania';

/**
 * Z-074: zasady pytania o okres (R-0039-v4, art. 14 ust. 1e ustawy o PIT: przychód
 * ostatniego dnia okresu, nie rzadziej niż raz w roku). Funkcje czyste; ewidencję
 * i KPiR na prawdziwej ścieżce sprawdza `ksiegowosc-okres-uslugi.test.ts` (następny PR).
 */
const f = (dataWystawienia: string, dataSprzedazy: string | null = null) => ({ numer: 'FV/1', dataWystawienia, dataSprzedazy });

describe('dozwolone odpowiedzi', () => {
  it.each([
    ['faktura', { okres: 'inny', od: '2027-01-01', do: '2027-12-31' }, true],
    ['faktura', { okres: 'inny', od: '2027-01-01', do: '2028-01-01' }, false],
    ['faktura', { okres: 'inny', od: '2027-02-01', do: '2027-01-31' }, false],
    ['faktura', { okres: 'inny', od: '2027-02-30', do: '2027-03-31' }, false],
    ['faktura', { okres: 'inny' }, false],
    ['faktura', { okres: 'nie', od: '2027-01-01' }, false],
    ['faktura', { okres: 'kiedys' }, false],
    ['faktura', null, false],
    ['szablon', { okres: 'poprzedni' }, true],
    ['szablon', { okres: 'inny', od: '2027-01-01', do: '2027-01-31' }, false],
    ['nabywca', { okres: 'nie' }, false],
  ])('%s: %j', (dotyczy, odpowiedz, ok) => {
    expect(odczytajOdpowiedzOkres(dotyczy, odpowiedz).ok).toBe(ok);
  });

  it('okres dalej niż dwa lata od wystawienia to literówka', () => {
    expect(okresDaleko({ okres: 'inny', od: '2072-05-01', do: '2072-05-31' }, '2027-05-10')).toBe(true);
    expect(okresDaleko({ okres: 'inny', od: '2026-05-01', do: '2027-04-30' }, '2027-05-10')).toBe(false);
  });
});

describe('dzień przychodu i brak', () => {
  it.each([
    ['poprzedni', '2027-03-31', '2027-02-28'],
    ['wystawienia', '2028-02-03', '2028-02-29'],
    ['nastepny', '2026-12-28', '2027-01-31'],
  ] as const)('„%s” przy fakturze z %s: %s', (okres, wystawiona, dzien) => {
    expect(okresFaktury(f(wystawiona), 'najem', { okres })).toEqual({ stan: 'dzien', dzien });
  });

  it('bez odpowiedzi brak ma każdy miesiąc, w którym okres może się kończyć: szablon 3 miesiące, faktura 5, roczna 14', () => {
    const miesiace = (daleko?: number) => (okresFaktury(f('2027-11-28'), 'cykliczna', null, daleko) as { miesiace: string[] }).miesiace;
    expect(miesiace(DALEKO.miesiac)).toEqual(['2027-10', '2027-11', '2027-12']);
    expect(miesiace()).toEqual(['2027-10', '2027-11', '2027-12', '2028-01', '2028-02']);
    expect(miesiace(DALEKO.rok).at(-1)).toBe('2028-11');
  });

  it('„to nie jest usługa za okres”: dzień z dat, a sprzedaż z późniejszego miesiąca niż wystawienie ustala księgowa', () => {
    expect(okresFaktury(f('2027-05-28', '2027-05-20'), 'najem', { okres: 'nie' })).toBeNull();
    expect(okresFaktury(f('2027-05-28', '2027-06-02'), 'sprzedaz_pozniej', { okres: 'nie' })).toEqual({ stan: 'ksiegowa', numer: 'FV/1', miesiace: ['2027-05', '2027-06'] });
  });

  it('korekta sprzed końca okresu wchodzi z fakturą, późniejsza w dniu wystawienia, a błąd rachunkowy zawsze z fakturą', () => {
    const listopad = { stan: 'dzien', dzien: '2027-11-30' } as const;
    const k = (dataWystawienia: string, bladRachunkowy = false) => okresKorekty({ dataWystawienia, bladRachunkowy }, listopad);
    expect([k('2027-10-30'), k('2027-11-30'), k('2027-12-01'), k('2028-02-01', true)]).toEqual([listopad, listopad, null, listopad]);
    expect(okresKorekty({ dataWystawienia: '2027-12-01', bladRachunkowy: false }, null)).toBeNull();
  });
});

it('pytanie o szablon nie ma „innego okresu”, bo odpowiedź obowiązuje też następne faktury', () => {
  const p = pytanieDlaTelefonu({ rodzaj: 'okres_uslugi', dotyczy: 'szablon', dotyczyId: 's1', faktura: f('2027-10-28'), okresZPliku: null, odpowiedz: { okres: 'nastepny' }, miesiace: ['2027-10'] });
  expect(p).toMatchObject({ odpowiedz: { okres: 'nastepny' }, odpowiedzTekst: 'Za następny miesiąc', pola: [{ rodzaj: 'wybor' }] });
  expect(p.pola).toHaveLength(1);
});
