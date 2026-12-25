import { describe, expect, it } from 'vitest';

import { czytajFakty, faktySchema, GRUPY_PYTAN, KLUCZE_FAKTOW, type FaktyPojazdu } from '@/lib/ksiegowosc/pojazd-z-ue-fakty';
import { nowoscPojazdu, SPRAWY_BIURA, terminyPojazdu, ZDANIE_14_DNI, type Ustalenia } from '@/lib/ksiegowosc/pojazd-z-ue-terminy';

/**
 * Z-095, reguła R-0095-v7: kiedy program podaje biuru terminy przy samochodzie z innego kraju UE.
 * Przepisy: ustawa o VAT, t.j. Dz.U. 2026 poz. 1263 (art. 2 pkt 10, art. 20 ust. 5 i 9, art. 99 ust. 10,
 * art. 100 ust. 3, art. 103 ust. 1 i 3), ze zmianą od 1.01.2027 z Dz.U. 2026 poz. 1270 (art. 99 ust. 10a i 10b,
 * uchylony art. 103 ust. 4 i 5).
 */
const WSPOLNE: FaktyPojazdu = {
  ...czytajFakty({}),
  kraj: 'DE', doPolski: 'tak', sprzedawca: 'firma_vat', numerSprzedawcy: 'DE123456789', jednaFaktura: 'tak', podatekNaFakturze: 'bez_vat', aukcja: 'nie',
  naKlienta: 'tak', uzywanie: 'mieszane', naSprzedaz: 'nie',
  rodzaj: 'osobowy', pojemnosc: 1998, moc: 110, przebieg: 15, pierwszaRejestracja: '2027-01-11', odbior: '2027-01-18', faktura: '2027-01-18',
};
const GRUPA_I: FaktyPojazdu = {
  ...WSPOLNE, rozliczanieVat: 'co_miesiac', klientVatUe: 'przed_zakupem', numerKlienta: 'PL1234567890', podalNumer: 'tak', rejestracjaWPolsce: 'tak',
};
const GRUPA_II: FaktyPojazdu = {
  ...WSPOLNE, odbior: '2027-01-25', faktura: '2027-01-25', rozliczanieVat: 'zwolniony_113', klientVatUe: 'nie', podalNumer: 'nie', vat8LubJpk: 'nie',
};
const GRUPA_III: FaktyPojazdu = { ...GRUPA_I, pierwszaRejestracja: '2026-12-21', odbior: '2026-12-28', faktura: '2026-12-28' };

const daty = (u: Ustalenia) => (u.grupa === null ? null : u.terminy.map((t) => [t.co, t.dzien]));
const terminy = (f: FaktyPojazdu) => daty(terminyPojazdu(f));

describe('grupa I: klient co miesiąc rozlicza VAT', () => {
  const DO_25_LUTEGO = [['JPK_V7M', '2027-02-25'], ['Zapłata VAT', '2027-02-25'], ['VAT-23', '2027-02-25'], ['Informacja podsumowująca VAT-UE', '2027-02-25']];

  it('nowy, odebrany i zafakturowany 18.01.2027: wszystko do 25.02.2027', () => {
    expect(terminyPojazdu(GRUPA_I)).toMatchObject({ grupa: 'I', nowy: true, dzienObowiazku: '2027-01-18' });
    expect(terminy(GRUPA_I)).toEqual(DO_25_LUTEGO);
  });

  // Kryterium 1 zadania i art. 99 ust. 10a: VAT-23 przy nabyciu „nowych środków transportu lub innych środków transportu”.
  it('używany, 8 000 km, zarejestrowany 3.03.2026, dostawa 20.01.2027: tak samo, razem z VAT-23', () => {
    const f = { ...GRUPA_I, przebieg: 8_000, pierwszaRejestracja: '2026-03-03', odbior: '2027-01-20', faktura: '2027-01-20' };
    expect(terminyPojazdu(f)).toMatchObject({ grupa: 'I', nowy: false, dzienObowiazku: '2027-01-20' });
    expect(terminy(f)).toEqual(DO_25_LUTEGO);
  });

  it.each([
    ['nowy, faktura po odbiorze: dzień odbioru', { odbior: '2027-01-29', faktura: '2027-02-03' }, '2027-01-29', '2027-02-25'],
    // Art. 20 ust. 9: „z chwilą otrzymania tych towarów”. 15. dzień następnego miesiąca (ust. 5) jest tylko dla używanych.
    ['nowy, faktura dwa miesiące po odbiorze: dalej dzień odbioru', { pierwszaRejestracja: '2027-01-05', odbior: '2027-01-10', faktura: '2027-03-20' }, '2027-01-10', '2027-02-25'],
    ['nowy, faktura przed odbiorem: dzień faktury', { odbior: '2027-02-03', faktura: '2027-01-29' }, '2027-01-29', '2027-02-25'],
    ['używany, faktura po odbiorze: dzień faktury', { przebieg: 8_000, pierwszaRejestracja: '2026-03-03', odbior: '2027-01-29', faktura: '2027-02-03' }, '2027-02-03', '2027-03-25'],
    ['używany, faktura 15. dnia: dzień faktury', { przebieg: 8_000, pierwszaRejestracja: '2026-03-03', odbior: '2027-01-10', faktura: '2027-02-15' }, '2027-02-15', '2027-03-25'],
    ['używany, faktura po 15. dniu: 15. dzień miesiąca po dostawie', { przebieg: 8_000, pierwszaRejestracja: '2026-03-03', odbior: '2027-01-10', faktura: '2027-03-20' }, '2027-02-15', '2027-03-25'],
  ] as const)('dzień obowiązku podatkowego: %s', (_opis, zmiana, dzienObowiazku, termin) => {
    const f = { ...GRUPA_I, ...zmiana };
    expect(terminyPojazdu(f)).toMatchObject({ grupa: 'I', dzienObowiazku });
    expect(terminy(f)?.every(([, d]) => d === termin)).toBe(true);
  });

  it('25. dzień w sobotę i w niedzielę przechodzi na najbliższy dzień roboczy', () => {
    const w = (d: string) => terminy({ ...GRUPA_I, pierwszaRejestracja: d, odbior: d, faktura: d })?.[0];
    expect(w('2027-08-18')).toEqual(['JPK_V7M', '2027-09-27']); // 25.09.2027 to sobota
    expect(w('2027-03-18')).toEqual(['JPK_V7M', '2027-04-26']); // 25.04.2027 to niedziela
    expect(w('2027-11-18')).toEqual(['JPK_V7M', '2027-12-27']); // 25.12.2027: sobota i święto, 26.12 niedziela
  });
});

describe('grupa II: zwolniony z VAT, nowy samochód', () => {
  it('obowiązek z 25.01.2027: VAT-10, VAT-23 i zapłata do 8.02.2027, bez odliczenia', () => {
    expect(terminyPojazdu(GRUPA_II)).toMatchObject({ grupa: 'II', nowy: true, dzienObowiazku: '2027-01-25' });
    expect(terminy(GRUPA_II)).toEqual([['VAT-10', '2027-02-08'], ['VAT-23', '2027-02-08'], ['Zapłata VAT, bez odliczenia', '2027-02-08']]);
  });

  it('VAT-23 nie zależy tu od rejestracji w Polsce (art. 99 ust. 10a pkt 2)', () => {
    for (const rejestracjaWPolsce of ['nie', null] as const) expect(terminy({ ...GRUPA_II, rejestracjaWPolsce })).toHaveLength(3);
  });

  it('14. dzień w sobotę i w święto przechodzi na najbliższy dzień roboczy', () => {
    const w = (d: string) => terminy({ ...GRUPA_II, pierwszaRejestracja: d, odbior: d, faktura: d })?.[0]?.[1];
    expect(w('2027-01-30')).toBe('2027-02-15'); // 13.02.2027 to sobota
    expect(w('2027-10-28')).toBe('2027-11-12'); // 11.11.2027 to czwartek i święto
  });

  it('używany samochód: bez terminów', () => {
    expect(terminy({ ...GRUPA_II, przebieg: 8_000, pierwszaRejestracja: '2026-03-03' })).toBeNull();
  });
});

describe('grupa III: obowiązek od 18 do 31 grudnia 2026 r.', () => {
  const wIII = (termin14: string) => [['Wcześniejszy termin 14 dni', termin14], ['JPK_V7M', '2027-01-25']];

  it('obowiązek z 28.12.2026: JPK_V7M do 25.01.2027 i wcześniejszy termin 11.01.2027', () => {
    expect(terminyPojazdu(GRUPA_III)).toMatchObject({ grupa: 'III', dzienObowiazku: '2026-12-28' });
    expect(terminy(GRUPA_III)).toEqual(wIII('2027-01-11'));
    expect(terminyPojazdu(GRUPA_III).terminy[0]?.uwaga).toContain('sprawdza biuro');
  });

  // Art. 103 ust. 4 do końca 2026 r. też mówił o „nowych (…) lub innych środkach transportu”, więc używany ma ten sam termin.
  it.each([['nowy', {}], ['używany', { przebieg: 8_000, pierwszaRejestracja: '2026-03-03' }]] as const)(
    '%s: faktura z 29.12.2026, odbiór 4.01.2027, wcześniejszy termin 12.01.2027', (_opis, zmiana) => {
      expect(terminy({ ...GRUPA_III, ...zmiana, faktura: '2026-12-29', odbior: '2027-01-04' })).toEqual(wIII('2027-01-12'));
    });

  it.each([['2026-12-17', null], ['2026-12-18', 'III'], ['2026-12-31', 'III'], ['2027-01-01', 'I']] as const)('granica grup: %s to grupa %s', (d, grupa) => {
    expect(terminyPojazdu({ ...GRUPA_I, pierwszaRejestracja: d, odbior: d, faktura: d }).grupa).toBe(grupa);
  });

  it('klient zwolniony z VAT i obowiązek przed 1.01.2027: bez terminów', () => {
    expect(terminy({ ...GRUPA_II, pierwszaRejestracja: '2026-12-31', odbior: '2026-12-31', faktura: '2026-12-31' })).toBeNull();
  });
});

describe('nowy albo używany (art. 2 pkt 10 lit. a)', () => {
  const STARY = { ...GRUPA_I, przebieg: 6_001, pierwszaRejestracja: '2025-01-10' };

  it.each([[6_000, 'nowy'], [6_001, 'uzywany']] as const)('%i km i stara rejestracja: %s', (przebieg, wynik) => {
    expect(nowoscPojazdu({ ...STARY, przebieg })).toBe(wynik);
  });

  it.each([
    ['6 miesięcy co do dnia', '2026-07-18', '2027-01-18', 'nowy'],
    ['6 miesięcy i dzień', '2026-07-17', '2027-01-18', 'uzywany'],
    ['31 sierpnia: miesiąc bez takiego dnia kończy się ostatniego', '2026-08-31', '2027-02-28', 'nowy'],
    ['31 sierpnia i dzień dłużej', '2026-08-31', '2027-03-01', 'uzywany'],
  ] as const)('%s', (_opis, pierwszaRejestracja, d, wynik) => {
    expect(nowoscPojazdu({ ...STARY, pierwszaRejestracja, odbior: d, faktura: d })).toBe(wynik);
  });

  it('wynik zależny od wyboru dnia zostaje biuru, w obie strony', () => {
    for (const [odbior, faktura] of [['2027-01-18', '2027-01-19'], ['2027-01-19', '2027-01-18']] as const) {
      const f = { ...STARY, pierwszaRejestracja: '2026-07-18', odbior, faktura };
      expect(nowoscPojazdu(f)).toBe('zalezy');
      expect(terminyPojazdu(f)).toMatchObject({ grupa: null, terminy: [], przeszkody: [expect.stringMatching(/dnia odbioru.*dnia faktury.*decyduje biuro/)] });
    }
  });

  it('jeden pewny warunek wystarcza do „nowy”, do „używany” potrzebne są oba', () => {
    expect(nowoscPojazdu({ ...GRUPA_I, przebieg: 10, pierwszaRejestracja: null })).toBe('nowy');
    expect(nowoscPojazdu({ ...GRUPA_I, przebieg: null })).toBe('nowy');
    expect(nowoscPojazdu({ ...STARY, przebieg: null })).toBeNull();
    expect(nowoscPojazdu({ ...STARY, pierwszaRejestracja: null })).toBeNull();
  });

  it('rejestracja po odbiorze i po fakturze przy dużym przebiegu to sprzeczne fakty', () => {
    expect(nowoscPojazdu({ ...STARY, przebieg: 80_000, pierwszaRejestracja: '2027-03-03' })).toBeNull();
    expect(nowoscPojazdu({ ...STARY, przebieg: 10, pierwszaRejestracja: '2027-03-03' })).toBe('nowy');
  });

  it('elektryczny liczy się po mocy, a pojazd poniżej obu progów silnika zostaje biuru', () => {
    expect(nowoscPojazdu({ ...GRUPA_I, pojemnosc: 0, moc: 150 })).toBe('nowy');
    expect(nowoscPojazdu({ ...GRUPA_I, pojemnosc: 48, moc: 7.2 })).toBeNull();
    expect(nowoscPojazdu({ ...GRUPA_I, pojemnosc: null, moc: null })).toBeNull();
  });
});

describe('jeden niespełniony warunek albo „nie wiem”: same fakty i zdanie o 14 dniach', () => {
  type Zmiana = Partial<FaktyPojazdu>;
  const WSPOLNE_WARUNKI: [string, Zmiana][] = [
    ['kraj spoza UE', { kraj: 'inny' }], ['kraj: nie wiem', { kraj: null }],
    ['auto nie jedzie do Polski', { doPolski: 'nie' }], ['czy do Polski: nie wiem', { doPolski: null }],
    ['firma zwolniona z VAT', { sprzedawca: 'firma_zwolniona' }], ['osoba prywatna', { sprzedawca: 'osoba_prywatna' }], ['sprzedawca: nie wiem', { sprzedawca: null }],
    ['zły numer sprzedawcy', { numerSprzedawcy: 'DE12' }], ['polski numer sprzedawcy', { numerSprzedawcy: 'PL1234567890' }], ['numer sprzedawcy: nie wiem', { numerSprzedawcy: null }],
    ['kilka faktur', { jednaFaktura: 'nie' }], ['jedna faktura: nie wiem', { jednaFaktura: null }],
    ['VAT na fakturze', { podatekNaFakturze: 'vat' }], ['marża', { podatekNaFakturze: 'marza' }], ['VAT na fakturze: nie wiem', { podatekNaFakturze: null }],
    ['aukcja', { aukcja: 'tak' }], ['aukcja: nie wiem', { aukcja: null }],
    ['nie na klienta', { naKlienta: 'nie' }], ['na kogo: nie wiem', { naKlienta: null }],
    ['tylko prywatnie', { uzywanie: 'prywatne' }], ['używanie: nie wiem', { uzywanie: null }],
    // R-0095-v7: terminy tylko dla auta do używania w działalności, nie dla towaru na sprzedaż.
    ['chce sprzedać', { naSprzedaz: 'tak' }], ['na sprzedaż: nie wiem', { naSprzedaz: null }],
    ['inny pojazd', { rodzaj: 'inny' }], ['rodzaj: nie wiem', { rodzaj: null }],
    ['dzień odbioru: nie wiem', { odbior: null }], ['dzień faktury: nie wiem', { faktura: null }],
    ['przebieg i rejestracja: nie wiem', { przebieg: null, pierwszaRejestracja: null }], ['silnik: nie wiem', { pojemnosc: null, moc: null }],
    ['kwartalnie', { rozliczanieVat: 'co_kwartal' }], ['inne zwolnienie', { rozliczanieVat: 'inaczej' }], ['jak rozlicza VAT: nie wiem', { rozliczanieVat: null }],
  ];
  const MIESIECZNY: [string, Zmiana][] = [
    ['w VAT UE dopiero po zakupie', { klientVatUe: 'po_zakupie' }], ['poza VAT UE', { klientVatUe: 'nie' }], ['VAT UE: nie wiem', { klientVatUe: null }],
    ['zły numer klienta', { numerKlienta: '1234567890' }], ['zagraniczny numer klienta', { numerKlienta: 'DE123456789' }], ['numer klienta: nie wiem', { numerKlienta: null }],
    ['nie podał numeru', { podalNumer: 'nie' }], ['czy podał: nie wiem', { podalNumer: null }],
    ['nie zarejestruje w Polsce', { rejestracjaWPolsce: 'nie' }], ['rejestracja: nie wiem', { rejestracjaWPolsce: null }],
  ];
  const ZWOLNIONY: [string, Zmiana][] = [
    ['jest w VAT UE', { klientVatUe: 'przed_zakupem' }], ['VAT UE: nie wiem', { klientVatUe: null }], ['ma numer VAT UE', { numerKlienta: 'PL1234567890' }],
    ['podał numer', { podalNumer: 'tak' }], ['składa VAT-8 albo JPK_V7M', { vat8LubJpk: 'tak' }], ['VAT-8: nie wiem', { vat8LubJpk: null }],
  ];
  const wiersze = [
    ...(['I', 'II', 'III'] as const).flatMap((g) => WSPOLNE_WARUNKI.map(([opis, z]) => [g, opis, z] as const)),
    ...(['I', 'III'] as const).flatMap((g) => MIESIECZNY.map(([opis, z]) => [g, opis, z] as const)),
    ...ZWOLNIONY.map(([opis, z]) => ['II', opis, z] as const),
  ];
  const BAZA = { I: GRUPA_I, II: GRUPA_II, III: GRUPA_III };

  it.each(wiersze)('grupa %s, %s', (grupa, _opis, zmiana) => {
    expect(terminyPojazdu(BAZA[grupa]).grupa).toBe(grupa);
    const u = terminyPojazdu({ ...BAZA[grupa], ...zmiana });
    expect(u).toMatchObject({ grupa: null, nowy: null, dzienObowiazku: null, terminy: [] });
    expect(u.przeszkody).toHaveLength(1);
  });

  it('puste fakty wypisują wszystko, czego brakuje, a zdanie mówi o 14 dniach', () => {
    expect(terminyPojazdu(czytajFakty({})).przeszkody.length).toBeGreaterThan(10);
    expect(ZDANIE_14_DNI).toMatch(/Część terminów przy takim zakupie to tylko 14 dni/);
  });
});

describe('fakty i treści', () => {
  it('zapis z bazy: brak klucza, zła wartość i data wpisana do połowy to „nie wiem”', () => {
    expect(czytajFakty(null)).toEqual(czytajFakty({}));
    expect(Object.values(czytajFakty({})).every((w) => w === null)).toBe(true);
    expect(czytajFakty({ kraj: 'PL', odbior: '2027-02-30', faktura: '0202-01-18', przebieg: -1, moc: '110', vin: ' ' })).toEqual(czytajFakty({}));
    expect(faktySchema.safeParse({ ...GRUPA_I, cena: 30_000 }).success).toBe(false);
    expect(czytajFakty(GRUPA_I)).toEqual(GRUPA_I);
  });

  it('każde pytanie jest w formularzu raz', () => {
    expect(GRUPY_PYTAN.flatMap((g) => g.klucze).sort()).toEqual([...KLUCZE_FAKTOW].sort());
    expect(KLUCZE_FAKTOW).toContain('naSprzedaz');
  });

  it('treści bez kwot, trybu rozkazującego i długich myślników (NZ-TRESC-04)', () => {
    const tresci = [
      ZDANIE_14_DNI, ...SPRAWY_BIURA.flatMap((s) => [s.nazwa, s.zdanie]), ...terminyPojazdu(czytajFakty({})).przeszkody,
      ...[GRUPA_I, GRUPA_II, GRUPA_III].flatMap((f) => terminyPojazdu(f).terminy.flatMap((t) => [t.co, t.uwaga ?? ''])),
    ].join('\n');
    /** Wyrażenie z tests/filtr/niezmienniki/braki-dubel.test.ts. */
    expect(tresci).not.toMatch(/(?<![\p{L}])(?:zapłać\p{L}*|musisz|musicie|powinieneś|powinnaś|należy(?!\s+do\s+[^\d\s])|zalecamy|radzimy|wybierz\p{L}*|opłaca się|lepiej|uzupełnij|sprawdź|dodaj|wpisz|zmień|kliknij|przygotuj|zapisz|pamiętaj|podaj|złóż|prześlij|wyślij|popraw|zaznacz)(?![\p{L}])/iu);
    expect(tresci).not.toMatch(/[—–]|\bzł\b|PLN|EUR|\d %/);
    expect(SPRAWY_BIURA.map((s) => s.nazwa)).toEqual(['Akcyza', 'Podatek od czynności cywilnoprawnych', 'Kurs euro', 'Wartość początkowa', 'Limit amortyzacji']);
  });
});
