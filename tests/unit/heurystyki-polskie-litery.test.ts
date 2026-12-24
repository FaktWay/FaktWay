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
    // Zostaje jak przed Z-050: oba słowa są dotychczasowe, wygrywa wcześniejsza reguła.
    ['Pensjonat Testowy', ['Nocleg', 'Kolacja'], 'Reprezentacja'],
    ['Portal Testowy', ['Subskrypcja LinkedIn'], 'Marketing'],
  ])('„%s” z pozycjami %j to %s', (sprzedawca, pozycje, oczekiwana) => {
    expect(klasyfikuj(sprzedawca, pozycje)?.category_label).toBe(oczekiwana);
  });

  describe('nocleg i posiłek na jednym rachunku', () => {
    const NOCLEGI = [
      'nocleg', 'noclegi', 'noclegów', 'usługa noclegowa', 'usługi noclegowe', 'usługa hotelowa', 'usługi hotelowe',
      'usługi hotelarskie', 'usł. hotelowa', 'doba hotelowa', 'doby hotelowe', 'pokój', 'pokoje', 'hotel', 'pensjonat',
      'pokój 1-osobowy', 'pokój 2 os.', 'pokój nr 5, 2-osobowy', 'dwuosobowy pokój', '1 pokój dwuosobowy', '2 pokoje',
      '2 x pokój 1-osobowy', 'pokój 204, 2 noce', 'opłata za pokój', 'najem pokoju', 'wynajem pokoju',
      'hotel, 2 doby', 'hotel testowy 2 noce', 'pobyt 2 doby', 'pobyt w hotelu',
    ];

    it.each(NOCLEGI)('„%s” wygrywa ze śniadaniem, w każdej kolejności', (nocleg) => {
      const wynik = { kpir_column: 'col_13', category_label: 'Podróże służbowe', confidence: 0.75, method: 'ml_heuristic' };
      for (const pozycje of [[nocleg, 'Śniadanie'], ['Śniadanie', nocleg], [nocleg.toUpperCase(), 'śniadanie'.normalize('NFD')]]) {
        expect(klasyfikuj('Pensjonat Testowy', pozycje), pozycje.join()).toEqual(wynik);
      }
    });

    // Kolacja albo obiad bywa spotkaniem z klientem, a tego przepis nie pozwala wliczyć w koszty.
    it.each(NOCLEGI)('„%s” z kolacją albo obiadem zostaje jak dotąd', (nocleg) => {
      for (const posilek of ['Kolacja', 'Obiad', 'Obiadów']) {
        for (const pozycje of [[nocleg, posilek], [posilek, nocleg], [nocleg, 'Śniadanie', posilek]]) {
          expect(klasyfikuj('Pensjonat Testowy', pozycje)?.category_label, pozycje.join()).toBe('Reprezentacja');
        }
      }
    });

    it.each([
      // Bez śniadania słowa spoza dawnej listy nic nie wnoszą: „pokój” to także remont albo meble.
      [['Pokój'], null],
      [['Usługa noclegowa'], null],
      // Inna gastronomia na rachunku: zostaje jak dotąd.
      [['Usługa noclegowa', 'Śniadanie', 'Restauracja'], 'Reprezentacja'],
      [['Usługa noclegowa', 'Śniadanie', 'Catering'], 'Reprezentacja'],
      [['Usługa noclegowa', 'Śniadanie', 'Bar'], 'Reprezentacja'],
      [['Usługa noclegowa', 'Bar', 'Śniadanie'], 'Reprezentacja'],
      // Miejsce dostawy, sala albo sam numer to nie ślad noclegu.
      [['Śniadanie', 'Dostawa: pokój 12'], 'Reprezentacja'],
      [['Śniadanie', 'Pokój 204'], 'Reprezentacja'],
      [['Śniadanie', 'Pokój konferencyjny'], 'Reprezentacja'],
      [['Śniadanie', 'Pokój spotkań dla 8 osób'], 'Reprezentacja'],
      [['Śniadanie', 'Pobyt dziecka'], 'Reprezentacja'],
      [['Śniadanie', 'Konferencja bez noclegu'], 'Reprezentacja'],
      [['Śniadanie', 'Niepokój'], 'Reprezentacja'],
      [['Śniadanie'], 'Reprezentacja'],
      // Inne dawne słowo dalej wygrywa z nowym „śniadanie”.
      [['Pokój', 'Reklama', 'Śniadanie'], 'Marketing'],
    ])('%j to %s', (pozycje, oczekiwana) => {
      expect(klasyfikuj('Pensjonat Testowy', pozycje)?.category_label ?? null).toBe(oczekiwana);
    });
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
