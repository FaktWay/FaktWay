import { describe, expect, it } from 'vitest';

import { classifyByHeuristics } from '@/lib/categorization/heuristics';
import type { ExtractedInvoice } from '@/lib/ocr/schema';

/**
 * Z-050: słowa kluczowe heurystyk mają granice, które znają polskie litery.
 *
 * `\b` w JavaScripcie uważa „ś”, „ó” czy „ę” za koniec wyrazu, więc „śniadanie”
 * nigdy nie pasowało, a „Żuber” trafiał w „uber”.
 */

const klasyfikuj = (sprzedawca: string | null, pozycje: string[] = []) =>
  classifyByHeuristics({
    seller_name: sprzedawca,
    line_items: pozycje.map((name) => ({ name })),
  } as unknown as ExtractedInvoice);
const kategoria = (nazwa: string) => klasyfikuj(nazwa)?.category_label ?? null;

/** Słowa z wyrażeń sprzed zmiany, reguła po regule, w tej samej kolejności. */
const DOTYCHCZASOWE: Array<[etykieta: string, kolumna: string, slowa: string[]]> = [
  ['Paliwo', 'col_13', ['benzyna', 'olej napędowy', 'pb95', 'pb98', 'diesel', 'paliwo', 'adblue', 'lpg', 'gaz lpg']],
  ['Telekomunikacja', 'col_13', ['abonament', 'opłata abonamentowa', 'usługi telekomunikac', 'telefon', 'internet']],
  ['Media', 'col_13', ['energia elektryczna', 'prąd', 'kwh', 'moc bierna', 'gaz ziemny', 'gaz sieciowy']],
  ['Oprogramowanie', 'col_13', ['licencja', 'oprogramowanie', 'saas', 'subskrypc', 'aplikacja', 'software', 'cloud', 'github', 'figma', 'notion', 'slack', 'jetbrains']],
  ['Reprezentacja', 'col_13', ['restauracja', 'kawiarnia', 'catering', 'pizza', 'obiad', 'kolacja', 'kebab', 'sushi']],
  ['Podróże służbowe', 'col_13', ['hotel', 'nocleg', 'booking', 'airbnb', 'pkp', 'pociąg', 'bilet', 'przelot', 'samolot', 'uber', 'bolt', 'taxi']],
  ['Marketing', 'col_13', ['reklama', 'kampania', 'google ads', 'facebook ads', 'meta ads', 'linkedin', 'seo', 'sem', 'copywriting']],
  ['Materiały biurowe', 'col_13', ['papier', 'toner', 'tusz', 'drukarka', 'biurowe', 'długopis', 'notatnik', 'kalendarz']],
  ['Usługi obce', 'col_13', ['usługi księgowe', 'biuro rachunkowe', 'doradztwo', 'prawnik', 'kancelaria', 'adwokat', 'radca']],
  ['Usługi finansowe', 'col_13', ['prowizja', 'opłata bankowa', 'leasing', 'rata leasingu', 'odsetki']],
  ['Wynagrodzenia', 'col_12', ['wynagrodzenie', 'umowa zlecenie', 'umowa o dzieło', 'honorarium']],
];

/** Słowa, których `\b` nie dopuszczał: zaczynają się albo kończą polską literą. */
const DOTAD_MARTWE: Array<[etykieta: string, kolumna: string, slowa: string[]]> = [
  ['Telekomunikacja', 'col_13', ['światłowód']],
  ['Reprezentacja', 'col_13', ['śniadanie']],
  ['Wynagrodzenia', 'col_12', ['umowa o pracę']],
];

const wiersze = [...DOTYCHCZASOWE, ...DOTAD_MARTWE].flatMap(([etykieta, kolumna, slowa]) =>
  slowa.map((slowo) => [slowo, etykieta, kolumna] as const),
);

describe('słowa z polskimi literami i rdzenie', () => {
  it.each([
    ['Śniadanie firmowe', 'Reprezentacja'],
    ['Internet światłowód 1 Gb/s', 'Telekomunikacja'],
    ['Światłowód 1 Gb/s', 'Telekomunikacja'],
    ['Subskrypcja roczna', 'Oprogramowanie'],
    ['Odnowienie subskrypcji', 'Oprogramowanie'],
    ['Opłata za subskrypcję', 'Oprogramowanie'],
    ['Subskrypcje zespołu', 'Oprogramowanie'],
    ['Usługi telekomunikacyjne', 'Telekomunikacja'],
    ['Usługa telekomunikacyjna 11/2026', 'Telekomunikacja'],
    ['Sprzedaż usług telekomunikacyjnych', 'Telekomunikacja'],
    ['Umowa o pracę 11/2026', 'Wynagrodzenia'],
  ])('„%s” to %s', (nazwa, oczekiwana) => {
    expect(kategoria(nazwa)).toBe(oczekiwana);
    expect(kategoria(nazwa.toUpperCase())).toBe(oczekiwana);
    expect(kategoria(nazwa.normalize('NFD'))).toBe(oczekiwana);
  });

  // Faktura od firmy kadrowej to usługa obca, a nie wypłata w kolumnie 12.
  it.each([
    ['Firma Testowa', ['Obsługa kadrowa, umowa o pracę']],
    ['Firma Testowa', ['Usługa: umowa o pracę']],
    ['Firma Testowa', ['Przygotowanie dokumentu, umowa o pracę', 'Usługi dodatkowe']],
    ['Biuro Kadr Testowe', ['Umowa o pracę 11/2026']],
    ['KADRY I PŁACE TESTOWE', ['Umowa o pracę']],
    ['Kancelaria Testowa', ['Umowa o pracę']],
    ['Doradztwo Testowe', ['Umowa o pracę']],
  ])('„%s” z pozycjami %j to nie Wynagrodzenia', (sprzedawca, pozycje) => {
    expect(klasyfikuj(sprzedawca, pozycje)?.category_label).not.toBe('Wynagrodzenia');
  });

  it('„biurowy” to nie biuro', () => {
    expect(kategoria('Umowa o pracę, pracownik biurowy')).toBe('Wynagrodzenia');
  });

  it('dawne słowo „wynagrodzenie” obok usługi zostaje jak dotąd', () => {
    expect(kategoria('Usługa, wynagrodzenie')).toBe('Wynagrodzenia');
  });

  it('trafia także w nazwę pozycji', () => {
    expect(klasyfikuj('Firma Testowa', ['Śniadanie'])?.category_label).toBe('Reprezentacja');
  });

  it('rdzeń nie łapie innych wyrazów', () => {
    expect(kategoria('Subskrypcyjny')).toBeNull();
  });
});

describe('litera albo cyfra obok słowa blokuje', () => {
  it.each(['Firma Żuber', 'Żuber'.normalize('NFD'), 'Huber', 'Uberż', 'Boltów 100 szt.', 'Uber2', '2uber', 'Śhotel'])(
    '„%s” nie dostaje podróży służbowych',
    (nazwa) => {
      expect(kategoria(nazwa)).toBeNull();
    },
  );

  it.each(['UBER BV', 'Uber', '„Uber”', 'Uber, przejazd', 'Żuber Uber'])('„%s” dalej to podróże służbowe', (nazwa) => {
    expect(kategoria(nazwa)).toBe('Podróże służbowe');
  });
});

describe('dotychczasowe słowa bez zmian', () => {
  it.each(wiersze)('„%s” daje %s', (slowo, category_label, kpir_column) => {
    const wynik = { kpir_column, category_label, confidence: 0.75, method: 'ml_heuristic' };
    for (const nazwa of [slowo, `${slowo} testowa pozycja`, `Zakup ${slowo} testowy`, `Zakup: ${slowo}`, `Zakup ${slowo}, test`, `Zakup ${slowo} test`.toUpperCase()]) {
      expect(klasyfikuj(nazwa), nazwa).toEqual(wynik);
    }
  });

  // `\b` widział koniec wyrazu przed „ó”, więc te formy działały przez przypadek.
  it.each([
    ['Zakup biletów', 'Podróże służbowe'],
    ['Pakiet noclegów', 'Podróże służbowe'],
    ['Pakiet przelotów', 'Podróże służbowe'],
    ['Rozkład pociągów', 'Podróże służbowe'],
    ['Czarter samolotów', 'Podróże służbowe'],
    ['Opłata za 3 abonamentów', 'Telekomunikacja'],
    ['Serwis telefonów', 'Telekomunikacja'],
    ['Zestaw obiadów', 'Reprezentacja'],
    ['Zestaw kebabów', 'Reprezentacja'],
    ['Zestaw cateringów', 'Reprezentacja'],
    ['Zestaw papierów', 'Materiały biurowe'],
    ['Zestaw tonerów', 'Materiały biurowe'],
    ['Zestaw tuszów', 'Materiały biurowe'],
    ['Zestaw długopisów', 'Materiały biurowe'],
    ['Zestaw notatników', 'Materiały biurowe'],
    ['Zespół prawników', 'Usługi obce'],
    ['Zespół adwokatów', 'Usługi obce'],
    ['Obsługa leasingów', 'Usługi finansowe'],
  ])('dopełniacz „%s” dalej to %s', (nazwa, oczekiwana) => {
    expect(kategoria(nazwa)).toBe(oczekiwana);
  });

  it('kolejność reguł: wcześniejsza wygrywa', () => {
    expect(kategoria('Hotel, paliwo')).toBe('Paliwo');
    expect(kategoria('Hotel z restauracja')).toBe('Reprezentacja');
    expect(kategoria('Hotel, pizza')).toBe('Reprezentacja');
  });

  /** Słowa i formy, które zaczęły pasować dopiero z Z-050. */
  const NOWE = [
    'śniadanie', 'światłowód', 'umowa o pracę', 'subskrypcja', 'subskrypcji', 'subskrypcję', 'subskrypcje',
    'subskrypcją', 'usługi telekomunikacyjne', 'usługa telekomunikacyjna', 'usług telekomunikacyjnych',
  ];

  // „Reprezentacja” wyrzuca koszt z KPiR, więc nowe słowo nie może odebrać kategorii staremu.
  it.each(NOWE)('nowe „%s” nie zmienia kategorii, którą daje dotychczasowe słowo', (nowe) => {
    for (const [category_label, , slowa] of DOTYCHCZASOWE) {
      for (const slowo of slowa) {
        expect(klasyfikuj('Firma Testowa', [nowe, slowo])?.category_label, slowo).toBe(category_label);
        expect(klasyfikuj('Firma Testowa', [slowo, nowe])?.category_label, slowo).toBe(category_label);
      }
    }
  });

  it.each([
    ['Pensjonat Testowy', ['Nocleg', 'Śniadanie'], 'Podróże służbowe'],
    ['Firma Testowa', ['Nocleg', 'Bar'], 'Podróże służbowe'],
    // Świadoma zmiana: do tej pory „Reprezentacja”, czyli hotel z kolacją wypadał z KPiR.
    ['Pensjonat Testowy', ['Nocleg', 'Kolacja'], 'Podróże służbowe'],
    ['Portal Testowy', ['Subskrypcja LinkedIn'], 'Marketing'],
  ])('„%s” z pozycjami %j to %s', (sprzedawca, pozycje, oczekiwana) => {
    expect(klasyfikuj(sprzedawca, pozycje)?.category_label).toBe(oczekiwana);
  });

  describe('nocleg i posiłek na jednym rachunku', () => {
    const NOCLEGI = [
      'nocleg', 'noclegi', 'noclegów', 'usługa noclegowa', 'usługi noclegowe', 'usługa hotelowa', 'usługi hotelowe',
      'usługi hotelarskie', 'usł. hotelowa', 'doba hotelowa', 'doby hotelowe', 'pokój', 'pokój 1-osobowy', 'pokoje', 'hotel', 'pensjonat',
    ];
    const POSILKI = ['śniadanie', 'kolacja', 'obiad', 'obiadów'];

    it.each(NOCLEGI)('„%s” wygrywa z każdym posiłkiem, w każdej kolejności', (nocleg) => {
      for (const posilek of POSILKI) {
        for (const pozycje of [[nocleg, posilek], [posilek, nocleg], [nocleg.toUpperCase(), posilek.normalize('NFD')]]) {
          expect(klasyfikuj('Firma Testowa', pozycje)?.category_label, pozycje.join()).toBe('Podróże służbowe');
        }
      }
    });

    it.each([
      // Bez posiłku słowa spoza dawnej listy nic nie wnoszą: „pokój” to także remont albo meble.
      [['Pokój'], null],
      [['Usługa noclegowa'], null],
      [['Malowanie pokój', 'Pizza'], 'Reprezentacja'],
      [['Nocleg', 'Restauracja'], 'Reprezentacja'],
      // Restauracja, bar albo catering w pozycjach to może być przyjęcie gości: zostaje jak dotąd.
      [['Nocleg', 'Restauracja', 'Śniadanie'], 'Reprezentacja'],
      [['Pokój', 'Catering', 'Kolacja'], 'Reprezentacja'],
      [['Nocleg', 'Bar', 'Kolacja'], 'Reprezentacja'],
      [['Nocleg', 'Kolacja', 'Bar'], 'Reprezentacja'],
      // „Pokój” i „hotel” jako miejsce dostawy, sala albo sam numer to nie nocleg, od każdego sprzedawcy.
      [['Obiad', 'Dostawa: Hotel Testowy'], 'Reprezentacja'],
      [['Obiad', 'Dostawa: pokój 12'], 'Reprezentacja'],
      [['Obiad', 'Hotel Testowy'], 'Reprezentacja'],
      [['Obiad', 'Pokój 204'], 'Reprezentacja'],
      [['Obiad', 'Pokój nr 12'], 'Reprezentacja'],
      [['Obiad', 'Pokój konferencyjny'], 'Reprezentacja'],
      [['Obiad', 'Sala/Pokój 12'], 'Reprezentacja'],
      [['Pokój 204 - kolacja'], 'Reprezentacja'],
      [['Obiad', 'Pokój 204, dostawa'], 'Reprezentacja'],
      [['Obiad', 'Pokój 12A'], 'Reprezentacja'],
      [['Obiad', 'Pokój: 12'], 'Reprezentacja'],
      [['Obiad', 'Pokój socjalny'], 'Reprezentacja'],
      [['Obiad', 'Pokój VIP'], 'Reprezentacja'],
      [['Konferencja bez noclegu', 'Obiad'], 'Reprezentacja'],
      [['Szkolenie (bez noclegów), obiad'], 'Reprezentacja'],
      // Sam numer pokoju wystarcza przy śniadaniu, bo z obiadem albo kolacją to bywa dostawa.
      [['Pokój 204', 'Śniadanie'], 'Podróże służbowe'],
      [['Pokój nr 12', 'Śniadanie', 'Kolacja'], 'Reprezentacja'],
      [['1 pokój dwuosobowy', 'Kolacja'], 'Podróże służbowe'],
      [['2 pokoje', 'Śniadanie'], 'Podróże służbowe'],
      [['2 x Pokój 1-osobowy', 'Śniadanie'], 'Podróże służbowe'],
      [['Pokój 2 os.', 'Obiad'], 'Podróże służbowe'],
      [['Pokój nr 5, 2-osobowy', 'Obiad'], 'Podróże służbowe'],
      [['Dwuosobowy pokój', 'Obiad'], 'Podróże służbowe'],
      [['Pokój spotkań, obiad dla 8 osób'], 'Reprezentacja'],
      [['Opłata za pokój', 'Śniadanie'], 'Podróże służbowe'],
      [['Najem pokoju', 'Śniadanie'], 'Podróże służbowe'],
      [['Hotel, 2 doby', 'Kolacja'], 'Podróże służbowe'],
      [['Hotel: 2 noce', 'Kolacja'], 'Podróże służbowe'],
      [['Pokój 204, 2 noce', 'Kolacja'], 'Podróże służbowe'],
      [['Wynajem pokoju', 'Śniadanie'], 'Podróże służbowe'],
      [['Hotel Testowy 2 noce', 'Kolacja'], 'Podróże służbowe'],
      [['Kolacja służbowa w hotelu'], 'Reprezentacja'],
      [['Pokój', 'Paliwo', 'Kolacja'], 'Paliwo'],
      [['Pokój', 'Reklama', 'Śniadanie'], 'Marketing'],
      [['Pokój', 'Reklama', 'Kolacja'], 'Podróże służbowe'],
      [['Niepokój', 'Śniadanie'], 'Reprezentacja'],
    ])('%j to %s', (pozycje, oczekiwana) => {
      expect(klasyfikuj('Firma Testowa', pozycje)?.category_label ?? null).toBe(oczekiwana);
    });
  });

  // Kolacja z noclegiem bywa z klientem, więc wynik ma pewność poniżej 0,7: ekran kosztu prosi o sprawdzenie.
  it.each([
    [['Usługa noclegowa', 'Śniadanie'], 0.75],
    [['Usługa noclegowa', 'Kolacja'], 0.6],
    [['Nocleg', 'Śniadanie', 'Obiad'], 0.6],
  ])('%j ma pewność %d', (pozycje, pewnosc) => {
    expect(klasyfikuj('Pensjonat Testowy', pozycje)).toEqual({
      kpir_column: 'col_13', category_label: 'Podróże służbowe', confidence: pewnosc, method: 'ml_heuristic',
    });
  });

  it.each([
    ['Catering Testowy', ['Obiad', 'Dostawa: pokój 12'], 'Reprezentacja'],
    ['Catering Testowy', ['Obiad firmowy', 'Dostawa: Hotel Testowy'], 'Reprezentacja'],
    ['Kawiarnia Testowa', ['Kolacja', 'Pokój 204'], 'Reprezentacja'],
    ['Mleczny Bar', ['Śniadanie', 'Pokój 204'], 'Reprezentacja'],
    ['Bar „Pod Lipą”', ['Obiad', 'Pokój 204'], 'Reprezentacja'],
    ['Bar „Pod Lipą”', ['Śniadanie', 'Pokój 204'], 'Reprezentacja'],
    ['Restauracje Testowe', ['Śniadanie', 'Pokój 204'], 'Reprezentacja'],
    ['Restauracje Testowe', ['Obiad', 'Pokój 204'], 'Reprezentacja'],
    ['Sieć Restauracji Testowych', ['Obiad', 'Pokój 204'], 'Reprezentacja'],
    ['Kawiarnia Testowa', ['Usługa noclegowa', 'Śniadanie'], 'Podróże służbowe'],
    ['Kawiarnia i Pensjonat Testowy', ['Pokój 2-os.', 'Śniadanie'], 'Podróże służbowe'],
    ['Kawiarnia Testowa', ['Doba hotelowa', 'Kolacja'], 'Podróże służbowe'],
  ])('firma gastronomiczna „%s” z pozycjami %j to %s', (sprzedawca, pozycje, oczekiwana) => {
    expect(klasyfikuj(sprzedawca, pozycje)?.category_label).toBe(oczekiwana);
  });

  // Kolacja służbowa w pensjonacie bez noclegu na rachunku to dalej sam posiłek.
  it.each([
    ['Pensjonat Testowy', ['Kolacja'], 'Reprezentacja'],
    ['Pensjonat Testowy', ['Obiad', 'Wino'], 'Reprezentacja'],
    ['Hotel Testowy', ['Kolacja'], 'Reprezentacja'],
    ['Noclegi Testowe', ['Obiad'], 'Reprezentacja'],
    ['Pensjonat Testowy', [], null],
    ['Pensjonat Testowy', ['Pobyt 2 doby', 'Kolacja'], 'Podróże służbowe'],
    ['Firma Testowa', ['Pobyt w hotelu', 'Kolacja'], 'Podróże służbowe'],
    ['Przedszkole Testowe', ['Pobyt dziecka', 'Obiad'], 'Reprezentacja'],
    ['Termy Testowe', ['Pobyt 3 h', 'Obiad'], 'Reprezentacja'],
    ['Pensjonat Testowy', ['Pokój 1-osobowy', 'Kolacja'], 'Podróże służbowe'],
  ])('nocleg liczy się tylko z pozycji: „%s” z pozycjami %j to %s', (sprzedawca, pozycje, oczekiwana) => {
    expect(klasyfikuj(sprzedawca, pozycje)?.category_label ?? null).toBe(oczekiwana);
  });

  it.each(['boltów', 'uberów', 'dieselów', 'internetów', 'prądów', 'hotelów'])(
    'forma „%s” świadomie nie jest na liście',
    (forma) => {
      expect(kategoria(`Zakup ${forma} testowych`)).toBeNull();
    },
  );

  it.each([['on', 'Paliwo'], ['bar', 'Reprezentacja']])('„%s” w środku zdania daje %s', (slowo, oczekiwana) => {
    for (const nazwa of [`${slowo} testowa`, `Zakup ${slowo} testowy`, `Zakup ${slowo} 40`]) {
      expect(kategoria(nazwa), nazwa).toBe(oczekiwana);
      expect(kategoria(nazwa.toUpperCase()), nazwa).toBe(oczekiwana);
    }
  });

  it('nic nie pasuje: brak wyniku', () => {
    expect(klasyfikuj(null)).toBeNull();
    expect(kategoria('Sklep Testowy')).toBeNull();
  });
});

describe('krótkie słowa „on” i „bar”', () => {
  it.each([
    ['ON 40 l', 'Paliwo'],
    ['Tankowanie ON 40 l', 'Paliwo'],
    ['Tankowanie ON', 'Paliwo'],
    ['ON', 'Paliwo'],
    ['Bar Testowy', 'Reprezentacja'],
    ['Firma Bar Testowa', 'Reprezentacja'],
    ['Mleczny Bar', 'Reprezentacja'],
    ['Bar „Pod Lipą”', 'Reprezentacja'],
    ['Bar Łąka', 'Reprezentacja'],
  ])('„%s” to %s', (nazwa, oczekiwana) => {
    expect(kategoria(nazwa)).toBe(oczekiwana);
  });

  it('koniec nazwy sprzedawcy przed pozycją zaczynającą się od znaku', () => {
    expect(klasyfikuj('Mleczny Bar', ['„Zestaw dnia”'])?.category_label).toBe('Reprezentacja');
    expect(klasyfikuj('Firma „Bar”', ['Łosoś'])?.category_label).toBe('Reprezentacja');
  });

  it('„ON” jako cała nazwa pozycji albo po słowie o zakupie', () => {
    expect(klasyfikuj('Stacja Testowa', ['ON'])?.category_label).toBe('Paliwo');
    expect(klasyfikuj('Stacja Testowa', ['Zakup ON', 'Łopata'])?.category_label).toBe('Paliwo');
  });

  it.each(['Online', 'Marathon', 'Barbara', 'Bary i Stoły', 'Lombar', 'Bar-kod', 'Barów'])(
    '„%s” to inny wyraz',
    (nazwa) => {
      expect(kategoria(nazwa)).toBeNull();
    },
  );

  // Te pozycje nie miały kategorii przed zmianą. „Reprezentacja” wyrzuciłaby koszt z KPiR.
  it.each([
    'Manometr 10 bar', 'Manometr 2,5 bar', 'Manometr psi / bar', 'Manometr max. bar', 'Sound bar', 'T-bar',
    'Lampa robocza LED bar', 'Grab bar', 'Baton protein bar', 'Uchwyt cross bar – 120 cm',
    'Pakiet add-on', 'VPN always on', 'Dezodorant roll on', 'Dezodorant roll-on (50 ml)', 'Taśma iron on',
    'Buty slip on', 'Buty biegowe On', 'Przełącznik on - off', 'Przełącznik on/off',
  ])('pozycja „%s” dalej bez kategorii', (pozycja) => {
    expect(klasyfikuj('Sklep Testowy', [pozycja])).toBeNull();
    expect(klasyfikuj('Sklep Testowy', [pozycja, 'Łącznik'])).toBeNull();
  });
});
