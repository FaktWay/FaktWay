import { liczba } from './liczba';
import type { ParametryRoku } from './typy';
import {
  LIMIT_VAT,
  ODCZYT_SKLADEK,
  ODLICZENIE_ZDROWOTNEJ,
  PIT_STAWKI_I_LIMITY,
  PLACA_MINIMALNA_2026,
  PORADNIK_ZUS_ULGA,
  PRAWO_PRZEDSIEBIORCOW,
  USTAWA_SUS,
  USTAWA_WYPADKOWA,
  USTAWA_ZDROWOTNA,
  ZUS_SKLADKI_2026,
} from './zrodla';

/**
 * Parametry 2026 ze źródeł urzędowych (`zrodla.ts`): składki ZUS i zdrowotna
 * odczytane 23 i 25.12.2026, z podpisem dwóch kluczy księgowej AI, reszta
 * 5.11.2026; `sprawdzila: null`, dopóki nie potwierdzi ich księgowa (warunek
 * B4 w sekcji 11 planu).
 *
 * Kontrola spójności: stopy i podstawy ZUS dają co do grosza kwoty z tabeli
 * ZUS (456,18 zł, a pełne 1 926,76 zł z Funduszem Pracy i Funduszem
 * Solidarnościowym 2,45 %), a 9 % podstawy z przeciętnego wynagrodzenia
 * daje kwoty zdrowotnej na ryczałcie. Pilnuje tego
 * `tests/unit/ksiegowosc-parametry.test.ts`.
 */
export const PARAMETRY_2026: ParametryRoku = {
  rok: 2026,
  vat: {
    liczby: {
      limitZwolnienia: liczba(24_000_000, 'gr', LIMIT_VAT, 'wysoka'),
    },
    sprawdzila: null,
  },
  ryczalt: {
    liczby: {
      stawka17: liczba(1700, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka15: liczba(1500, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka14: liczba(1400, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka12: liczba(1200, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka10: liczba(1000, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka8_5: liczba(850, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka5_5: liczba(550, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawka3: liczba(300, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      progStawki8_5: liczba(10_000_000, 'gr', PIT_STAWKI_I_LIMITY, 'wysoka', {
        uwagi:
          'Próg 100 000 zł przychodu m.in. z najmu składników majątku firmy, zakwaterowania, ' +
          'wynajmu nieruchomości i B+R; od nadwyżki stawka 12,5 %.',
      }),
      stawkaPonadProg8_5: liczba(1250, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      odliczenieZdrowotnej: liczba(5000, 'pb', ODLICZENIE_ZDROWOTNEJ, 'wysoka', {
        uwagi:
          'Od przychodu odlicza się 50 % zapłaconych składek zdrowotnych. Przy kilku stawkach ' +
          'odliczenie dzieli się proporcjonalnie do przychodów z każdej stawki (ta sama strona).',
      }),
    },
    sprawdzila: null,
  },
  limity: {
    liczby: {
      ryczaltLimitPrzychodu: liczba(851_720_000, 'gr', PIT_STAWKI_I_LIMITY, 'wysoka', {
        uwagi: '2 mln euro po kursie NBP 4,2586 z 1.10.2025; przychód za 2025 r. uprawniający do ryczałtu w 2026 r.',
      }),
      ryczaltLimitKwartalny: liczba(85_172_000, 'gr', PIT_STAWKI_I_LIMITY, 'wysoka', {
        uwagi: '200 000 euro; przychód za 2025 r. pozwalający na ryczałt kwartalny w 2026 r.',
      }),
    },
    sprawdzila: null,
  },
  skala: {
    liczby: {
      stawkaDoProgu: liczba(1200, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      stawkaPonadProg: liczba(3200, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      prog: liczba(12_000_000, 'gr', PIT_STAWKI_I_LIMITY, 'wysoka'),
      kwotaZmniejszajaca: liczba(360_000, 'gr', PIT_STAWKI_I_LIMITY, 'wysoka'),
    },
    sprawdzila: null,
  },
  liniowy: {
    liczby: {
      stawka: liczba(1900, 'pb', PIT_STAWKI_I_LIMITY, 'wysoka'),
      limitOdliczeniaZdrowotnej: liczba(1_410_000, 'gr', ODLICZENIE_ZDROWOTNEJ, 'wysoka'),
    },
    sprawdzila: null,
  },
  zdrowotna: {
    liczby: {
      stawka: liczba(900, 'pb', `${USTAWA_ZDROWOTNA}, art. 79 ust. 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„Składka na ubezpieczenie zdrowotne wynosi 9 % podstawy wymiaru składki”.',
      }),
      stawkaLiniowy: liczba(490, 'pb', `${USTAWA_ZDROWOTNA}, art. 79a ust. 1 pkt 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Przy podatku liniowym „wynosi 4,9 % podstawy wymiaru składki, jednak nie mniej niż kwota odpowiadająca 9 %: ' +
          '1) minimalnego wynagrodzenia obowiązującego w pierwszym dniu roku składkowego”.',
      }),
      przecietneWynagrodzenieIvKw: liczba(922_864, 'gr', 'Obwieszczenie Prezesa GUS z 22.01.2026, M.P. 2026 poz. 117', 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          '„przeciętne miesięczne wynagrodzenie w sektorze przedsiębiorstw, włącznie z wypłatami z zysku, w czwartym kwartale ' +
          'w 2025 r. wyniosło 9228,64 zł”.',
      }),
      ryczaltDo60Tys: liczba(49_835, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          '9 % z 60 % przeciętnego wynagrodzenia „w czwartym kwartale roku poprzedniego” (podstawa 5 537,18 zł). ' +
          'Za styczeń do grudnia 2026 r.: przy ryczałcie liczy się rok kalendarzowy.',
      }),
      ryczaltDo300Tys: liczba(83_058, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 2`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '9 % ze 100 % przeciętnego wynagrodzenia (podstawa 9 228,64 zł).',
      }),
      ryczaltPonad300Tys: liczba(149_504, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 3`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '9 % ze 180 % przeciętnego wynagrodzenia (podstawa 16 611,55 zł).',
      }),
      progRyczaltu60Tys: liczba(6_000_000, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Przychody „osiągnięte od początku roku kalendarzowego, nie przekroczyły kwoty 60 000 zł”; według ust. 2g ' +
          '„są pomniejszane o kwoty opłaconych składek na ubezpieczenia emerytalne, rentowe, chorobowe i wypadkowe, jeżeli nie ' +
          'zostały zaliczone do kosztów uzyskania przychodów lub odliczone od dochodu, na podstawie ustawy […] o podatku dochodowym od osób fizycznych”.',
      }),
      progRyczaltu300Tys: liczba(30_000_000, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 2 i 3`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: 'Drugi próg tego samego przychodu, 300 000 zł.',
      }),
      minimalna: liczba(43_254, 'gr', `${USTAWA_ZDROWOTNA}, art. 79a ust. 1 pkt 1 i art. 81 ust. 2 i 2d; ${PLACA_MINIMALNA_2026}`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Skala i liniowy, od lutego 2026 do stycznia 2027: 9 % z 4 806 zł, czyli minimalnego wynagrodzenia z pierwszego dnia ' +
          'roku składkowego. Art. 81 ust. 2: podstawa „obowiązuje od 1 lutego danego roku do 31 stycznia roku następnego”.',
      }),
    },
    // Dwa klucze: jak w terminy.ts. Numery, wersje i skróty reguł stoją w filtr/wzorce/manifest.json.
    // Kolejność dat: reguły zatwierdzone 20 grudnia, akty odczytane ponownie przy wpisie 23 grudnia.
    // Podpis odsłania kwoty tylko pracownikowi biura (Z-018): tests/unit/biuro-zdrowotna-z-podpisem.test.ts.
    sprawdzila: { kto: 'księgowa AI, dwa klucze, R-0002-v1', data: '2026-12-20' },
  },
  zus: {
    liczby: {
      placaMinimalna: liczba(480_600, 'gr', PLACA_MINIMALNA_2026, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„Od dnia 1 stycznia 2026 r. ustala się minimalne wynagrodzenie za pracę w wysokości 4806 zł”.',
      }),
      prognozowanePrzecietneWynagrodzenie: liczba(942_000, 'gr', 'Obwieszczenie MRPiPS z 19.11.2025, M.P. 2025 poz. 1206', 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„przyjęta do jej ustalenia kwota prognozowanego przeciętnego wynagrodzenia wynosi 9420 zł”.',
      }),
      podstawaPelnaProc: liczba(6000, 'pb', `${USTAWA_SUS}, art. 18 ust. 8`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„nieniższa jednak niż 60 % prognozowanego przeciętnego wynagrodzenia miesięcznego”: podstawa 5 652 zł.',
      }),
      podstawaPreferencyjnaProc: liczba(3000, 'pb', `${USTAWA_SUS}, art. 18a ust. 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          '„nieniższa jednak niż 30 % kwoty minimalnego wynagrodzenia”: podstawa 1 441,80 zł. Bez Funduszu Pracy, bo płaci się go od podstawy wynoszącej ' +
          '„co najmniej minimalne wynagrodzenie za pracę” (art. 259 ust. 1 ustawy o rynku pracy i służbach zatrudnienia, t.j. Dz.U. 2026 poz. 1575).',
      }),
      stopaEmerytalna: liczba(1952, 'pb', `${USTAWA_SUS}, art. 22 ust. 1 pkt 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„19,52 % podstawy wymiaru – na ubezpieczenie emerytalne”.',
      }),
      stopaRentowa: liczba(800, 'pb', `${USTAWA_SUS}, art. 22 ust. 1 pkt 2`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„8,00 % podstawy wymiaru – na ubezpieczenia rentowe”.',
      }),
      stopaChorobowa: liczba(245, 'pb', `${USTAWA_SUS}, art. 22 ust. 1 pkt 3`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„2,45 % podstawy wymiaru – na ubezpieczenie chorobowe”; dla przedsiębiorcy dobrowolne.',
      }),
      stopaWypadkowaDoMarca: liczba(167, 'pb', `${USTAWA_WYPADKOWA}, art. 28 ust. 1`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Płatnik zgłaszający „nie więcej niż 9 ubezpieczonych”: „50 % najwyższej stopy procentowej ustalonej na dany rok składkowy ' +
          'dla grup działalności”. Najwyższa to 3,33 % (załącznik nr 2, t.j. Dz.U. 2025 poz. 1874), a połowę zaokrągla się do 1,67 % (§ 6 ust. 2 rozporządzenia). ' +
          'Od 10 ubezpieczonych stopę ustala ZUS (ust. 2). ' +
          `Kontrola: ${ZUS_SKLADKI_2026}. Rok składkowy od 1.04.2025 do 31.03.2026.`,
      }),
      stopaWypadkowaOdKwietnia: liczba(167, 'pb', `${USTAWA_WYPADKOWA}, art. 28 ust. 1`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: 'Rok składkowy od 1.04.2026 do 31.03.2027; ta sama najwyższa stopa 3,33 % i ta sama tabela ZUS na cały 2026 r.',
      }),
      stopaFunduszPracy: liczba(245, 'pb', 'Ustawa budżetowa na rok 2026 z 9.01.2026, Dz.U. 2026 poz. 62, art. 25 i 26', 'wysoka', {
        odczyt: '2026-12-25',
        uwagi:
          'Fundusz Pracy „wynosi 1,0 % podstawy wymiaru składek” (art. 25) i Fundusz Solidarnościowy 1,45 % (art. 26), razem 2,45 %. Oblicza się je „łącznie” ' +
          '(art. 5 ust. 2 ustawy o Funduszu Solidarnościowym, t.j. Dz.U. 2024 poz. 1848). Od podstawy 5 652 zł to 138,47 zł. Stawka jest tylko na 2026 r. Kto jej nie płaci: ' +
          'art. 259 ust. 1 pkt 4 i art. 261 ustawy o rynku pracy i służbach zatrudnienia (t.j. Dz.U. 2026 poz. 1575); pyta o to lib/ksiegowosc/skladki-pytania.ts.',
      }),
      ulgaNaStartMiesiecy: liczba(6, 'mies', `${PRAWO_PRZEDSIEBIORCOW}, art. 18 ust. 1`, 'srednia', {
        odczyt: '2026-12-25',
        uwagi:
          '„nie podlega obowiązkowym ubezpieczeniom społecznym przez okres 6 miesięcy od dnia podjęcia działalności gospodarczej”. ' +
          'Składka zdrowotna jest płatna. Start w trakcie miesiąca: „miesiąca tego się nie wliczasz”, ulga od 5 maja trwa do 30 listopada ' +
          `(${PORADNIK_ZUS_ULGA}).`,
      }),
      preferencyjnyMiesiecy: liczba(24, 'mies', `${USTAWA_SUS}, art. 18a ust. 1`, 'wysoka', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          '„w okresie pierwszych 24 miesięcy kalendarzowych od dnia rozpoczęcia wykonywania działalności gospodarczej”; ' +
          'po uldze na start od dnia objęcia ubezpieczeniami (art. 18aa ust. 3).',
      }),
    },
    // Dwa klucze: jak w terminy.ts. Numery, wersje i skróty reguł stoją w filtr/wzorce/manifest.json.
    // Data podpisu to dzień zatwierdzenia dwóch ostatnich z tych reguł; dwie pierwsze zatwierdzono 20 grudnia.
    // Podpis odsłania kwoty tylko pracownikowi biura (Z-018), klientowi dopiero „Wyślij klientom”: tests/unit/biuro-zdrowotna-z-podpisem.test.ts.
    sprawdzila: { kto: 'księgowa AI, dwa klucze, R-0001-v1, R-0046-v1, R-0047-v2 i R-0096-v2', data: '2026-12-25' },
  },
};
