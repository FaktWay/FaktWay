import { liczba, nieznana } from './liczba';
import type { ParametryRoku } from './typy';
import {
  BEZ_ZAPOWIEDZI_ZMIAN,
  BRAK_STOPY_FUNDUSZU_PRACY,
  LIMIT_VAT,
  ODCZYT_SKLADEK,
  ODLICZENIE_ZDROWOTNEJ,
  PIT_STAWKI_I_LIMITY,
  PLACA_MINIMALNA_2027,
  PRAWO_PRZEDSIEBIORCOW,
  USTAWA_ZDROWOTNA,
  ZUS_KOMUNIKAT_2026,
  ZUS_SKLADKI_2026,
} from './zrodla';

const NA_2027 = 'Pewność średnia: przepis w brzmieniu odczytanym 23.12.2026, a ZUS nie ogłosił jeszcze składek na 2027 r.';

const RYCZALT_2027 =
  'Za cały 2027 r., także za styczeń: art. 81 ust. 2f ustawy o świadczeniach opieki zdrowotnej (t.j. Dz.U. 2025 poz. 1461) ' +
  'liczy kwotę od przeciętnego wynagrodzenia „w czwartym kwartale roku poprzedniego”, a za IV kw. 2026 r. GUS ogłosi je w styczniu 2027 r.';

/**
 * Parametry 2027, stan 5.11.2026; składka zdrowotna z podpisem dwóch kluczy
 * księgowej AI, stan 23.12.2026.
 *
 * Reguła pewności: liczba potwierdzona w źródle NA 2027 r. ma `wysoka`;
 * stawka ustawowa bez komunikatu na 2027 r. ma `srednia` i powód w `uwagi`.
 * Podpis księgowej AI tej pewności nie podnosi.
 * Czego jeszcze nie ogłoszono, ma `wartosc: null` (fail-closed) z terminem,
 * kiedy się pojawi. Kwoty zdrowotnej na ryczałcie znamy dopiero w styczniu
 * 2027 r. (komunikat GUS o IV kw. 2026).
 */
export const PARAMETRY_2027: ParametryRoku = {
  rok: 2027,
  vat: {
    liczby: {
      limitZwolnienia: liczba(24_000_000, 'gr', LIMIT_VAT, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
    },
    sprawdzila: null,
  },
  ryczalt: {
    liczby: {
      stawka17: liczba(1700, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka15: liczba(1500, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka14: liczba(1400, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka12: liczba(1200, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka10: liczba(1000, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka8_5: liczba(850, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka5_5: liczba(550, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawka3: liczba(300, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      progStawki8_5: liczba(10_000_000, 'gr', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawkaPonadProg8_5: liczba(1250, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      odliczenieZdrowotnej: liczba(5000, 'pb', ODLICZENIE_ZDROWOTNEJ, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
    },
    sprawdzila: null,
  },
  limity: {
    liczby: {
      ryczaltLimitPrzychodu: nieznana(
        'gr',
        '2 mln euro po kursie NBP z 1.10.2026; MF ogłasza kwotę na podatki.gov.pl („Stawki i limity”) w grudniu 2026 r.',
      ),
      ryczaltLimitKwartalny: nieznana('gr', '200 000 euro po kursie NBP z 1.10.2026; jak wyżej.'),
    },
    sprawdzila: null,
  },
  skala: {
    liczby: {
      stawkaDoProgu: liczba(1200, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stawkaPonadProg: liczba(3200, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      prog: liczba(12_000_000, 'gr', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      kwotaZmniejszajaca: liczba(360_000, 'gr', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
    },
    sprawdzila: null,
  },
  liniowy: {
    liczby: {
      stawka: liczba(1900, 'pb', PIT_STAWKI_I_LIMITY, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      limitOdliczeniaZdrowotnej: nieznana(
        'gr',
        'Roczny limit ogłasza Minister Finansów obwieszczeniem w grudniu (na 2026 r. 14 100 zł).',
      ),
    },
    sprawdzila: null,
  },
  zdrowotna: {
    liczby: {
      stawka: liczba(900, 'pb', `${USTAWA_ZDROWOTNA}, art. 79 ust. 1`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: '„Składka na ubezpieczenie zdrowotne wynosi 9 % podstawy wymiaru składki”. ' + NA_2027,
      }),
      stawkaLiniowy: liczba(490, 'pb', `${USTAWA_ZDROWOTNA}, art. 79a ust. 1 pkt 1`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Przy podatku liniowym „wynosi 4,9 % podstawy wymiaru składki, jednak nie mniej niż kwota odpowiadająca 9 %: ' +
          '1) minimalnego wynagrodzenia obowiązującego w pierwszym dniu roku składkowego”. ' +
          NA_2027,
      }),
      przecietneWynagrodzenieIvKw: nieznana(
        'gr',
        'Przeciętne wynagrodzenie za IV kw. 2026 r. z wypłatami z zysku: obwieszczenie Prezesa GUS w styczniu 2027 r.',
      ),
      ryczaltDo60Tys: nieznana('gr', RYCZALT_2027),
      ryczaltDo300Tys: nieznana('gr', RYCZALT_2027),
      ryczaltPonad300Tys: nieznana('gr', RYCZALT_2027),
      progRyczaltu60Tys: liczba(6_000_000, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 1`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Przychody „osiągnięte od początku roku kalendarzowego, nie przekroczyły kwoty 60 000 zł”; według ust. 2g ' +
          '„są pomniejszane o kwoty opłaconych składek na ubezpieczenia emerytalne, rentowe, chorobowe i wypadkowe, jeżeli nie ' +
          'zostały zaliczone do kosztów uzyskania przychodów lub odliczone od dochodu, na podstawie ustawy […] o podatku dochodowym od osób fizycznych”. ' +
          NA_2027,
      }),
      progRyczaltu300Tys: liczba(30_000_000, 'gr', `${USTAWA_ZDROWOTNA}, art. 81 ust. 2f pkt 2 i 3`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: 'Drugi próg tego samego przychodu, 300 000 zł. ' + NA_2027,
      }),
      minimalna: liczba(44_550, 'gr', `${USTAWA_ZDROWOTNA}, art. 79a ust. 1 pkt 1 i art. 81 ust. 2 i 2d; ${PLACA_MINIMALNA_2027}`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi:
          'Skala i liniowy, od lutego 2027 do stycznia 2028: 9 % z 4 950 zł, czyli minimalnego wynagrodzenia z pierwszego dnia ' +
          'roku składkowego. Za styczeń 2027 r. obowiązuje minimum z 2026 r. (432,54 zł). ' +
          NA_2027,
      }),
    },
    // Dwa klucze: jak w terminy.ts. Numery, wersje i skróty reguł stoją w filtr/wzorce/manifest.json.
    // Kolejność dat: reguły zatwierdzone 20 grudnia, akty odczytane ponownie przy wpisie 23 grudnia.
    // Podpis odsłania kwoty tylko pracownikowi biura (Z-018): tests/unit/biuro-zdrowotna-z-podpisem.test.ts.
    sprawdzila: { kto: 'księgowa AI, dwa klucze, R-0005-v1', data: '2026-12-20' },
  },
  zus: {
    liczby: {
      placaMinimalna: liczba(495_000, 'gr', PLACA_MINIMALNA_2027, 'wysoka'),
      prognozowanePrzecietneWynagrodzenie: nieznana(
        'gr',
        'Obwieszczenie MRPiPS (zwykle w listopadzie); w projekcie ustawy budżetowej 10 033 zł, nieostateczne.',
      ),
      podstawaPelnaProc: liczba(6000, 'pb', ZUS_KOMUNIKAT_2026, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      podstawaPreferencyjnaProc: liczba(3000, 'pb', ZUS_KOMUNIKAT_2026, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stopaEmerytalna: liczba(1952, 'pb', ZUS_KOMUNIKAT_2026, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stopaRentowa: liczba(800, 'pb', ZUS_KOMUNIKAT_2026, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stopaChorobowa: liczba(245, 'pb', ZUS_KOMUNIKAT_2026, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
      stopaWypadkowaDoMarca: liczba(167, 'pb', ZUS_SKLADKI_2026, 'srednia', {
        uwagi: 'Rok składkowy od 1.04.2026 do 31.03.2027; ZUS liczy nim kwoty 2026 r.',
      }),
      stopaWypadkowaOdKwietnia: nieznana(
        'pb',
        'Rok składkowy od 1.04.2027: 50 % najwyższej stopy dla grup działalności; ZUS informuje do 20.04.2027.',
      ),
      stopaFunduszPracy: nieznana('pb', BRAK_STOPY_FUNDUSZU_PRACY),
      ulgaNaStartMiesiecy: liczba(6, 'mies', `${PRAWO_PRZEDSIEBIORCOW}, art. 18 ust. 1`, 'srednia', {
        odczyt: ODCZYT_SKLADEK,
        uwagi: 'Przepis w brzmieniu odczytanym 23.12.2026; ZUS nie ogłosił jeszcze składek na 2027 r.',
      }),
      preferencyjnyMiesiecy: liczba(24, 'mies', ZUS_KOMUNIKAT_2026, 'srednia', { uwagi: BEZ_ZAPOWIEDZI_ZMIAN }),
    },
    // Bez podpisu: na 2027 r. nie ma reguły o Funduszu Pracy, także przy preferencyjnych, więc kwoty ZUS to „brak”.
    sprawdzila: null,
  },
};
