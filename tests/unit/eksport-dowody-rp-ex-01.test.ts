import { describe, expect, it } from 'vitest';

import {
  EKSPORT_NOWE_ZASADY_OD,
  rozliczEksport,
  zaliczkaEksport,
  type RozliczenieVat,
} from '@/lib/invoices/eksport-dowody';

/**
 * RP-EX-01 (krok 2.3 planu kompletnej aplikacji, R1): eksport towarów od
 * 18.11.2026, art. 41 ust. 6 do 9a ustawy o VAT w brzmieniu Dz.U. 2026
 * poz. 1446. Czysta funkcja decyzji: z daty dostawy, rozliczenia, daty
 * otrzymania dowodów wywozu i „dziś” wynika, czy stawka 0 %, w którym
 * okresie dostawa trafia do ewidencji i kiedy jest korekta. Terminy to
 * 25. dzień po okresie przesunięty na dzień roboczy (kalendarz modułu).
 */

const M: RozliczenieVat = 'miesieczne';
const K: RozliczenieVat = 'kwartalne';
// Dostawa z 10.12.2026, rozliczenie miesięczne: okres grudzień 2026 (termin
// 25.01.2027, poniedziałek), następny styczeń 2027 (termin 25.02.2027, czwartek).
const DOSTAWA = '2026-12-10';

describe('RP-EX-01: stała daty wejścia przepisów', () => {
  it('nowe zasady od 18.11.2026', () => {
    expect(EKSPORT_NOWE_ZASADY_OD).toBe('2026-11-18');
  });
});

describe('RP-EX-01: ust. 6, dowody przed terminem deklaracji za okres dostawy', () => {
  it('dowody przed terminem: 0 % w okresie dostawy', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: '2027-01-20', dzis: '2027-01-30' })).toMatchObject({
      stan: 'zero_w_okresie_dostawy',
      stawka: '0',
      okresWykazania: { rodzaj: 'miesiac', rok: 2026, numer: 12 },
      korektaWOkresie: null,
    });
  });

  it('dowody w ostatnim dniu terminu (25.01.2027) jeszcze się liczą', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: '2027-01-25', dzis: '2027-02-01' }).stan).toBe('zero_w_okresie_dostawy');
  });

  it('bez dowodów przed terminem: czeka, z datą terminu, stawka jeszcze nieznana', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: null, dzis: '2027-01-10' })).toMatchObject({
      stan: 'czeka_na_dowody',
      stawka: null,
      terminDowodow: '2027-01-25',
      okresWykazania: { rodzaj: 'miesiac', rok: 2026, numer: 12 },
    });
  });
});

describe('RP-EX-01: ust. 7 i 7a, dostawa w następnym okresie', () => {
  it('po terminie bez dowodów dostawa przechodzi do następnego okresu (nie do ewidencji za grudzień)', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: null, dzis: '2027-01-30' })).toMatchObject({
      stan: 'przesuniete_na_nastepny_okres',
      stawka: null,
      terminDowodow: '2027-02-25',
      okresWykazania: { rodzaj: 'miesiac', rok: 2027, numer: 1 },
    });
  });

  it('dowody przed terminem za następny okres: 0 % w następnym okresie', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: '2027-02-10', dzis: '2027-03-01' })).toMatchObject({
      stan: 'zero_w_nastepnym_okresie',
      stawka: '0',
      okresWykazania: { rodzaj: 'miesiac', rok: 2027, numer: 1 },
    });
  });

  it('bez dowodów także w następnym okresie: stawka krajowa (ust. 7a)', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: null, dzis: '2027-03-01' })).toMatchObject({
      stan: 'stawka_krajowa',
      stawka: 'krajowa',
      okresWykazania: { rodzaj: 'miesiac', rok: 2027, numer: 1 },
      korektaWOkresie: null,
    });
  });

  it('dowody po obu terminach: stawka krajowa w następnym okresie i korekta w okresie ich otrzymania (ust. 9)', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: '2027-03-10', dzis: '2027-03-15' })).toMatchObject({
      stan: 'stawka_krajowa',
      stawka: 'krajowa',
      okresWykazania: { rodzaj: 'miesiac', rok: 2027, numer: 1 },
      korektaWOkresie: { rodzaj: 'miesiac', rok: 2027, numer: 3 },
    });
  });
});

describe('RP-EX-01: rozliczenie kwartalne', () => {
  it('okres to kwartał; termin za I kwartał 2027 (25.04 w niedzielę) przechodzi na 26.04.2027', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: K, dowodyOtrzymane: null, dzis: '2027-02-01' })).toMatchObject({
      stan: 'przesuniete_na_nastepny_okres',
      terminDowodow: '2027-04-26',
      okresWykazania: { rodzaj: 'kwartal', rok: 2027, numer: 1 },
    });
  });

  it('dostawa w IV kwartale z dowodami przed 25.01.2027: 0 % w IV kwartale', () => {
    expect(rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: K, dowodyOtrzymane: '2027-01-22', dzis: '2027-02-01' })).toMatchObject({
      stan: 'zero_w_okresie_dostawy',
      okresWykazania: { rodzaj: 'kwartal', rok: 2026, numer: 4 },
    });
  });
});

describe('RP-EX-01: art. 3 ustawy, przepis przejściowy', () => {
  it('termin deklaracji nie minął przed 18.11.2026 (dostawa z października, termin 25.11.2026): nowe zasady', () => {
    expect(rozliczEksport({ dataDostawy: '2026-10-10', rozliczenie: M, dowodyOtrzymane: null, dzis: '2026-11-20' }).stan).toBe('czeka_na_dowody');
  });

  it('termin minął przed 18.11.2026 (dostawa z września, termin 26.10.2026): stare zasady, bez rozstrzygania przez program', () => {
    expect(rozliczEksport({ dataDostawy: '2026-09-10', rozliczenie: M, dowodyOtrzymane: null, dzis: '2026-11-20' })).toMatchObject({
      stan: 'stare_zasady',
      stawka: null,
    });
  });
});

describe('RP-EX-01: odmowy zamiast zgadywania', () => {
  it('data dostawy w złym formacie', () => {
    expect(() => rozliczEksport({ dataDostawy: '10.12.2026', rozliczenie: M, dowodyOtrzymane: null, dzis: '2027-01-01' })).toThrow(/data dostawy/i);
  });

  it('dowody z datą przed dostawą nie istnieją', () => {
    expect(() => rozliczEksport({ dataDostawy: DOSTAWA, rozliczenie: M, dowodyOtrzymane: '2026-12-01', dzis: '2027-01-01' })).toThrow(/dowod/i);
  });
});

describe('RP-EX-01: ust. 9a, zapłata przed eksportem', () => {
  // Zapłata 10.12.2026: wywóz w 6 miesięcy od końca grudnia, czyli do 30.06.2027.
  const ZAPLATA = '2026-12-10';

  it('wywóz i dowody w terminie: zaliczka z 0 %', () => {
    expect(zaliczkaEksport({ dataZaplaty: ZAPLATA, dataWywozu: '2027-03-05', dowodyOtrzymane: '2027-03-20', dzis: '2027-04-01' })).toMatchObject({
      stan: 'zero_zaliczka',
      stawka: '0',
      terminWywozu: '2027-06-30',
    });
  });

  it('wywozu jeszcze nie było, termin biegnie: czeka na wywóz', () => {
    expect(zaliczkaEksport({ dataZaplaty: ZAPLATA, dataWywozu: null, dowodyOtrzymane: null, dzis: '2027-05-01' })).toMatchObject({
      stan: 'czeka_na_wywoz',
      stawka: null,
      terminWywozu: '2027-06-30',
    });
  });

  it('wywóz po 6 miesiącach albo brak wywozu po terminie: stawka krajowa', () => {
    expect(zaliczkaEksport({ dataZaplaty: ZAPLATA, dataWywozu: '2027-07-15', dowodyOtrzymane: '2027-07-20', dzis: '2027-08-01' }).stawka).toBe('krajowa');
    expect(zaliczkaEksport({ dataZaplaty: ZAPLATA, dataWywozu: null, dowodyOtrzymane: null, dzis: '2027-07-01' }).stawka).toBe('krajowa');
  });

  it('wywóz w terminie, ale dowodów brak: czeka do końca terminu, potem stawka krajowa', () => {
    expect(zaliczkaEksport({ dataZaplaty: ZAPLATA, dataWywozu: '2027-03-05', dowodyOtrzymane: null, dzis: '2027-05-01' }).stan).toBe('czeka_na_dowody');
    expect(zaliczkaEksport({ dataZaplaty: ZAPLATA, dataWywozu: '2027-03-05', dowodyOtrzymane: null, dzis: '2027-07-01' }).stawka).toBe('krajowa');
  });

  it('przejściowo: zapłata sprzed 18.11.2026 i wywóz od tego dnia podlega ust. 9a; wywóz przed 18.11.2026 to stare zasady', () => {
    expect(zaliczkaEksport({ dataZaplaty: '2026-10-15', dataWywozu: '2026-11-20', dowodyOtrzymane: '2026-12-01', dzis: '2026-12-05' }).stan).toBe('zero_zaliczka');
    expect(zaliczkaEksport({ dataZaplaty: '2026-10-15', dataWywozu: '2026-11-10', dowodyOtrzymane: '2026-11-12', dzis: '2026-12-05' }).stan).toBe('stare_zasady');
  });
});
