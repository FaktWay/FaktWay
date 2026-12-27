import { describe, expect, it } from 'vitest';

import { listaKontrolna, type IdWiersza, type StanWiersza } from '@/lib/biuro/lista-kontrolna';
import type { DaneKlienta, FakturaBezPrzyjecia } from '@/lib/biuro/miesiac-klienta-dane';

import { blad, dane, id, kontrola, koszt, ok, SKLADKI, wyliczenie, WYNIK_RYCZALTU, zapis } from './helpers/miesiac-klienta';

/** Z-029: każdy wiersz listy kontrolnej w każdym stanie, z tekstem zdania. */
const wiersz = (szukany: IdWiersza, d: DaneKlienta) => {
  const { stan, zdanie } = listaKontrolna(d).find((w) => w.id === szukany)!;
  return [stan, zdanie];
};
const pytanie = (n: number, kosztId: string | null = null, utworzono = '2026-12-03T10:00:00Z') => ({ id: id(n), kosztId, utworzono });
const suma = (nettoGr: number, liczba = 1, bezKwoty = 0, nieprzyjete = 0) => ({ liczba, nettoGr, bezKwoty, nieprzyjete });
const sprzedaz = (miesiac: ReturnType<typeof suma>, poprzedni = suma(250_000, 2)) => ok({ miesiac, poprzedni, faktury: [], korektyBezPrzyczyny: [], bezPrzyjeciaWRoku: [] });
const marcowa: FakturaBezPrzyjecia = { id: id(81), numer: 'FV/7', dataWystawienia: '2026-03-10', nettoGr: 10_000, waluta: 'PLN', szkic: null };
const zNieprzyjetymi = (miesiac: ReturnType<typeof suma>, ...bezPrzyjeciaWRoku: FakturaBezPrzyjecia[]) => ok({ ...sprzedaz(miesiac).dane, bezPrzyjeciaWRoku });
const bank = (czekaja: number, rozliczone: number, czekajaKomplet = true, rozliczoneKomplet = true) => ok({ czekaja, rozliczone, czekajaKomplet, rozliczoneKomplet });
const koszty = (miesiac: ReturnType<typeof koszt>[], historia: ReturnType<typeof koszt>[] = []) => ok({ miesiac, historia });
const pusto = { koszty: koszty([]), sprzedaz: sprzedaz(suma(0, 0)) };
const brakZdrowotnej = { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Brak przychodu.' };
const brakZus = { ok: false, rodzaj: 'zus_spoleczne', termin: null, brak: 'Brak profilu.' };
const zBiura = (rodzaj: 'zus_spoleczne' | 'zdrowotna') => ({ rodzaj, kwotaGr: 85_894, kto: 'Osoba Testowa', kiedy: '2026-12-05T10:00:00Z' });
const firma = (ksefPodlaczony: boolean, certyfikatWygaslO: string | null = null) => ok({ nazwa: 'Klient Testowy', ksefPodlaczony, certyfikatWygaslO });
const jpk = (o: Parameters<typeof kontrola>[0] = {}, doszlo: number | null = 0) => ({
  rodzaj: o.tryb === 'dopasowanie' ? 'dzialalnosc' as const : 'spolka' as const, kontrolaJpk: ok({ wynik: kontrola(o), doszlo }),
});
const JPK_86 = { faktur: 87, zgodnych: 86 };
const eur = koszt(9, { waluta: 'EUR', bruttoGr: 10_000 });

/** Zatwierdzone kwoty: domyślnie te same, które program liczy teraz. */
const zatwierdzone = ({ zdrowotnaGr = 49_835, biuro = id(901), wyslanoO = null }: { zdrowotnaGr?: number; biuro?: string; wyslanoO?: string | null } = {}): Partial<DaneKlienta> => ({
  zatwierdzone: ok({
    kto: 'Osoba Testowa', kiedy: '2026-12-05T10:00:00Z', dokumenty: null,
    kwoty: (['zus_spoleczne', 'zdrowotna'] as const).map((rodzaj, i) => ({
      id: id(70 + i), biuro_id: biuro, tenant_id: id(1), miesiac: '2026-11-01', wersja: 1, rodzaj, kwota_gr: [42_086, zdrowotnaGr][i]!, termin: '2026-12-21',
      zatwierdzil: id(4), zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: wyslanoO, zaplacono_o: null, zaplacil: null, zrodlo: 'program' as const,
    })),
  }),
});

const BEZ_ZMIAN = 'Koszty brutto: 246,00 zł, tyle samo co miesiąc wcześniej.';

type Przypadek = [IdWiersza, string, Partial<DaneKlienta>, StanWiersza, string];
const PRZYPADKI: Przypadek[] = [
  ['dokumenty', 'działalność z KSeF', {}, 'ok', '5 dokumentów, firma jest połączona z KSeF.'],
  ['dokumenty', 'oznaczony komplet', { rodzaj: 'spolka', zapis: ok(zapis({ dokumenty_komplet_o: '2026-12-02T23:30:00Z' })) }, 'ok', '5 dokumentów, komplet oznaczony 03.12.2026.'],
  ['dokumenty', 'spółka bez kompletu', { rodzaj: 'spolka' }, 'uwaga', '5 dokumentów, komplet nieoznaczony.'],
  ['dokumenty', 'działalność z wygasłym certyfikatem', { firma: firma(false, '2026-11-09T23:30:00Z') }, 'uwaga', '5 dokumentów, komplet nieoznaczony.'],
  ['dokumenty', 'działalność niepołączona z KSeF', { firma: firma(false) }, 'uwaga', '5 dokumentów, komplet nieoznaczony.'],
  ['dokumenty', 'działalność bez KSeF z wysłanymi kwotami (Z-177)', { firma: firma(false), ...zatwierdzone({ wyslanoO: '2026-12-06T10:00:00Z' }) }, 'uwaga', '5 dokumentów, komplet nieoznaczony. Kwoty są już wysłane, a faktury z KSeF teraz nie spływają.'],
  ['dokumenty', 'działalność bez KSeF, wysłane kwoty są już inne', { firma: firma(false), ...zatwierdzone({ zdrowotnaGr: 40_000, wyslanoO: '2026-12-06T10:00:00Z' }) }, 'uwaga', '5 dokumentów, komplet nieoznaczony.'],
  ['dokumenty', 'KSeF bez żadnego dokumentu', pusto, 'uwaga', '0 dokumentów, choć firma jest połączona z KSeF.'],
  ['dokumenty', 'spółka bez dokumentów', { ...pusto, rodzaj: 'spolka' }, 'brak', '0 dokumentów, komplet nieoznaczony.'],
  ['dokumenty', 'błąd odczytu KSeF', { firma: blad('Błąd KSeF.') }, 'brak', 'Błąd KSeF.'],

  ['pytania', 'bez pytań', {}, 'ok', '0 otwartych pytań z tego miesiąca.'],
  ['pytania', 'jedno', { pytania: ok([pytanie(50)]) }, 'uwaga', '1 pytanie bez odpowiedzi, czeka od 03.12.2026.'],
  ['pytania', 'dwa', { pytania: ok([pytanie(50), pytanie(51, null, '2026-12-01T10:00:00+00:00')]) }, 'uwaga', '2 pytania bez odpowiedzi, najstarsze czeka od 01.12.2026.'],
  ['pytania', 'błąd', { pytania: blad('Błąd pytań.') }, 'brak', 'Błąd pytań.'],

  ['sprzedaz', 'faktury z kwotą', {}, 'ok', '3 faktury na 3 000,00 zł netto, po dacie wystawienia.'],
  ['sprzedaz', 'faktura bez kwoty w złotych', { sprzedaz: sprzedaz(suma(100_050, 2, 1)) }, 'uwaga', '2 faktury na 1 000,50 zł netto, w tym 1 bez kwoty w złotych, poza sumą, po dacie wystawienia.'],
  ['sprzedaz', 'żadna kwota nie jest znana', { sprzedaz: sprzedaz(suma(0, 2, 2)) }, 'uwaga', '2 faktury bez kwoty w złotych, po dacie wystawienia.'],
  ['sprzedaz', 'faktura czeka na KSeF', { sprzedaz: sprzedaz(suma(100, 1, 0, 1)) }, 'uwaga', '1 faktura na 1,00 zł netto, po dacie wystawienia. Nie liczymy 1 faktury bez przyjęcia w KSeF.'],
  ['dokumenty', 'faktury czekają na KSeF', { sprzedaz: sprzedaz(suma(100, 1, 0, 2)) }, 'uwaga', '3 dokumenty, firma jest połączona z KSeF. Nie liczymy 2 faktur bez przyjęcia w KSeF.'],
  // Z-136: numery od początku roku; faktura wystawiona teraz, a ze sprzedażą z zeszłego roku, dalej ma samą liczbę.
  ['sprzedaz', 'faktura z marca bez przyjęcia w KSeF', { sprzedaz: zNieprzyjetymi(suma(100), marcowa) }, 'uwaga', '1 faktura na 1,00 zł netto, po dacie wystawienia. Bez przyjęcia w KSeF od początku roku, więc poza sumą: FV/7 z 10.03.2026.'],
  [
    'sprzedaz', 'faktury bez przyjęcia z tego miesiąca i z marca, szkic i jedna spoza roku', { sprzedaz: zNieprzyjetymi(suma(0, 0, 0, 2), marcowa, { ...marcowa, numer: 'FV/90', dataWystawienia: '2026-11-05' }, { ...marcowa, numer: 'FV/91', dataWystawienia: '2026-11-06', szkic: 'cofniety' }) },
    'uwaga', '0 faktur sprzedaży wystawionych w tym miesiącu. Nie liczymy 1 faktury bez przyjęcia w KSeF. Bez przyjęcia w KSeF od początku roku, więc poza sumą: FV/7 z 10.03.2026, FV/90 z 05.11.2026, FV/91 z 06.11.2026.',
  ],
  ['sprzedaz', 'bez faktur', pusto, 'uwaga', '0 faktur sprzedaży wystawionych w tym miesiącu.'],
  ['sprzedaz', 'błąd', { sprzedaz: blad('Błąd sprzedaży.') }, 'brak', 'Błąd sprzedaży.'],

  ['koszty', 'wszystkie opisane', {}, 'ok', '2 koszty na 246,00 zł brutto, wszystkie opisane.'],
  ['koszty', 'do opisania', { koszty: koszty([koszt(1, { opisany: false }), koszt(2)]) }, 'uwaga', '2 koszty na 246,00 zł brutto, 1 do opisania.'],
  [
    'koszty', 'do opisania i pytanie do klienta',
    { koszty: koszty([koszt(1, { opisany: false }), koszt(2, { opisany: false }), koszt(3)]), pytania: ok([pytanie(50, id(2))]) },
    'uwaga', '3 koszty na 369,00 zł brutto, 1 do opisania, 1 czeka na odpowiedź klienta.',
  ],
  ['koszty', 'tylko pytanie do klienta', { koszty: koszty([koszt(1, { opisany: false })]), pytania: ok([pytanie(50, id(1))]) }, 'uwaga', '1 koszt na 123,00 zł brutto, 1 czeka na odpowiedź klienta.'],
  // Z-162: czytelne zdjęcie z kategorią nie czeka na nikogo, ale wiersz mówi, ile ich jest.
  ['koszty', 'zdjęcie bez uwag', { koszty: koszty([koszt(1, { opisany: false, bezUwag: true }), koszt(2)]) }, 'ok', '2 koszty na 246,00 zł brutto, 1 czytelne zdjęcie bez uwag.'],
  [
    'koszty', 'zdjęcia bez uwag, koszt do opisania i pytanie',
    { koszty: koszty([koszt(1, { opisany: false, bezUwag: true }), koszt(2, { opisany: false, bezUwag: true }), koszt(3, { opisany: false }), koszt(4, { opisany: false })]), pytania: ok([pytanie(50, id(4))]) },
    'uwaga', '4 koszty na 492,00 zł brutto, 2 czytelne zdjęcia bez uwag, 1 do opisania, 1 czeka na odpowiedź klienta.',
  ],
  [
    'koszty', 'pytanie o auto przy zdjęciu bez uwag: liczy się raz, jako pytanie',
    { koszty: koszty([koszt(1, { opisany: false, bezUwag: true })]), pytania: ok([pytanie(50, id(1))]) },
    'uwaga', '1 koszt na 123,00 zł brutto, 1 czeka na odpowiedź klienta.',
  ],
  ['koszty', 'waluta bez kursu', { koszty: koszty([koszt(1), eur]) }, 'uwaga', '2 koszty na 123,00 zł brutto, w tym 1 bez kwoty w złotych, poza sumą, wszystkie opisane.'],
  ['koszty', 'żadna kwota nie jest znana', { koszty: koszty([eur]) }, 'uwaga', '1 koszt bez kwoty w złotych, wszystkie opisane.'],
  [
    'koszty', 'nieznane pytania', { koszty: koszty([koszt(1, { opisany: false })]), pytania: blad('Błąd pytań.') },
    'uwaga', '1 koszt na 123,00 zł brutto, 1 bez opisu. Nie wiemy, o ile z nich pytamy klienta: nie udało się odczytać pytań.',
  ],
  ['koszty', 'bez kosztów', pusto, 'uwaga', '0 kosztów w tym miesiącu.'],
  ['koszty', 'błąd', { koszty: blad('Błąd kosztów.') }, 'brak', 'Błąd kosztów.'],

  ['bank', 'wszystko sprawdzone', {}, 'ok', '0 wpływów do dopasowania, 4 wpływy z wyciągu sprawdzone.'],
  ['bank', 'jeden sprawdzony', { bank: bank(0, 1) }, 'ok', '0 wpływów do dopasowania, 1 wpływ z wyciągu sprawdzony.'],
  ['bank', 'sprawdzone, lista ucięta', { bank: bank(0, 4, true, false) }, 'ok', '0 wpływów do dopasowania, co najmniej 4 wpływy z wyciągu sprawdzone.'],
  ['bank', 'czeka', { bank: bank(2, 4) }, 'uwaga', '2 wpływy z wyciągu czekają na dopasowanie do faktury.'],
  ['bank', 'czeka, lista ucięta', { bank: bank(300, 0, false) }, 'uwaga', 'Co najmniej 300 wpływów z wyciągu czeka na dopasowanie do faktury.'],
  ['bank', 'miesiąc poza uciętą listą', { bank: bank(0, 4, false) }, 'uwaga', 'Na dopasowanie czeka za dużo wpływów, żeby sprawdzić tutaj ten miesiąc. Pełna lista jest na ekranie „Bank”.'],
  ['bank', 'nie wiadomo, czy jest wyciąg', { bank: bank(0, 0, true, false) }, 'uwaga', '0 wpływów do dopasowania. Nie wiemy, czy jest wyciąg za ten miesiąc: lista sprawdzonych wpływów sięga za krótko.'],
  ['bank', 'bez wyciągu', { bank: bank(0, 0) }, 'brak', '0 wpływów z wyciągu w tym miesiącu.'],
  ['bank', 'błąd', { bank: blad('Błąd banku.') }, 'brak', 'Błąd banku.'],

  [
    'zmiana', 'mała', {},
    'ok', 'Sprzedaż netto: 3 000,00 zł, o 500,00 zł więcej niż miesiąc wcześniej. ' + BEZ_ZMIAN,
  ],
  [
    'zmiana', 'dokładnie próg 50%', { sprzedaz: sprzedaz(suma(125_000)) },
    'ok', 'Sprzedaż netto: 1 250,00 zł, o 1 250,00 zł mniej niż miesiąc wcześniej. ' + BEZ_ZMIAN,
  ],
  [
    'zmiana', 'grosz ponad próg', { sprzedaz: sprzedaz(suma(124_999)) },
    'uwaga', 'Sprzedaż netto: 1 249,99 zł, o 1 250,01 zł mniej niż miesiąc wcześniej. ' + BEZ_ZMIAN,
  ],
  ['zmiana', 'koszt starszy niż poprzedni miesiąc', { koszty: koszty([], [koszt(3, { dataWystawienia: '2026-09-30' })]), sprzedaz: sprzedaz(suma(1), suma(0, 0)) }, 'brak', 'Nie ma z czym porównać: 0 dokumentów w poprzednim miesiącu.'],
  ['zmiana', 'suma niepełna', { koszty: koszty([eur]) }, 'brak', 'Sum nie porównujemy: 1 dokument bez kwoty w złotych.'],
  ['zmiana', 'błąd kosztów', { koszty: blad('Błąd kosztów.') }, 'brak', 'Błąd kosztów.'],

  // Z-037. 1 grudnia o 23:30 UTC to w Polsce już 2 grudnia.
  ['kontrola_jpk', 'zgodne', jpk(), 'ok', '3 z 3 zgodne, sprawdzono 2 grudnia 2026.'],
  ['kontrola_jpk', 'zgodne i same informacje', jpk({ faktur: 87, zgodnych: 85, informacji: 2 }), 'ok', '85 z 87 zgodne, sprawdzono 2 grudnia 2026. Informacje: 2.'],
  ['kontrola_jpk', 'błędy', jpk({ ...JPK_86, bledow: 1 }), 'uwaga', '86 z 87 zgodne, sprawdzono 2 grudnia 2026. Błędy: 1.'],
  ['kontrola_jpk', 'niezgodne kwoty', jpk({ ...JPK_86, niezgodnych_kwot: 1 }), 'uwaga', '86 z 87 zgodne, sprawdzono 2 grudnia 2026. Niezgodne kwoty: 1.'],
  ['kontrola_jpk', 'do sprawdzenia', jpk({ ...JPK_86, do_sprawdzenia: 1 }), 'uwaga', '86 z 87 zgodne, sprawdzono 2 grudnia 2026. Do sprawdzenia: 1.'],
  ['kontrola_jpk', 'wiersz pliku bez faktury firmy', jpk({ wierszy_do_sprawdzenia: 2 }), 'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Wiersze pliku do sprawdzenia: 2.'],
  [
    'kontrola_jpk', 'wszystko naraz', jpk({ faktur: 20, zgodnych: 10, bledow: 1, niezgodnych_kwot: 2, do_sprawdzenia: 3, informacji: 4 }),
    'uwaga', '10 z 20 zgodne, sprawdzono 2 grudnia 2026. Błędy: 1, niezgodne kwoty: 2, do sprawdzenia: 3, informacje: 4.',
  ],
  ['kontrola_jpk', 'faktura spoza wszystkich liczb', jpk(JPK_86), 'uwaga', '86 z 87 zgodne, sprawdzono 2 grudnia 2026.'],
  ['kontrola_jpk', 'działalność z samą informacją', jpk({ tryb: 'dopasowanie', zgodnych: 2, informacji: 1 }), 'uwaga', 'Bez różnic: 2 z 3, sprawdzono 2 grudnia 2026. Informacje: 1.'],
  ['kontrola_jpk', 'po kontroli doszła 1 faktura', jpk({}, 1), 'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Po kontroli doszła 1 faktura, wgraj plik jeszcze raz.'],
  ['kontrola_jpk', 'po kontroli doszły 2 faktury', jpk({}, 2), 'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Po kontroli doszły 2 faktury, wgraj plik jeszcze raz.'],
  ['kontrola_jpk', 'po kontroli doszło 5 faktur', jpk({}, 5), 'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Po kontroli doszło 5 faktur, wgraj plik jeszcze raz.'],
  ['kontrola_jpk', 'faktura wypadła z miesiąca', jpk({}, -1), 'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Po kontroli zmieniła się lista faktur tego miesiąca, wgraj plik jeszcze raz.'],
  ['kontrola_jpk', 'nie wiadomo, czy coś doszło', jpk({}, null), 'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Nie udało się sprawdzić, czy po kontroli doszły faktury.'],
  ['kontrola_jpk', 'bez faktur do porównania', jpk({ faktur: 0, zgodnych: 0 }), 'uwaga', 'Nie było faktur z KSeF do porównania, sprawdzono 2 grudnia 2026.'],
  ['kontrola_jpk', 'działalność bez różnic', jpk({ tryb: 'dopasowanie' }), 'ok', 'Bez różnic: 3 z 3, sprawdzono 2 grudnia 2026.'],
  ['kontrola_jpk', 'działalność z różnicą', jpk({ tryb: 'dopasowanie', zgodnych: 2, do_sprawdzenia: 1 }), 'uwaga', 'Bez różnic: 2 z 3, sprawdzono 2 grudnia 2026. Do sprawdzenia: 1.'],
  [
    'kontrola_jpk', 'działalność z kontrolą z czasu, gdy była spółką', { ...jpk({}, 1), rodzaj: 'dzialalnosc' },
    'uwaga', '3 z 3 zgodne, sprawdzono 2 grudnia 2026. Od tej kontroli zmienił się rodzaj klienta, wgraj plik jeszcze raz.',
  ],
  [
    'kontrola_jpk', 'spółka z kontrolą z czasu, gdy była działalnością', { ...jpk({ tryb: 'dopasowanie' }), rodzaj: 'spolka' },
    'uwaga', 'Bez różnic: 3 z 3, sprawdzono 2 grudnia 2026. Od tej kontroli zmienił się rodzaj klienta, wgraj plik jeszcze raz.',
  ],
  ['kontrola_jpk', 'bez kontroli', { kontrolaJpk: ok(null) }, 'brak', 'Pliku JPK_V7M za ten miesiąc nikt jeszcze nie sprawdzał.'],
  ['kontrola_jpk', 'błąd', { kontrolaJpk: blad('Błąd kontroli.') }, 'brak', 'Błąd kontroli.'],

  ['wyliczenie', 'obie składki', {}, 'ok', 'Policzone składki: 2 z 2.'],
  ['wyliczenie', 'jedna składka', { wyliczenie: ok(wyliczenie([SKLADKI[0], brakZdrowotnej])) }, 'uwaga', 'Policzone składki: 1 z 2.'],
  // Z-102: kwota silnika jest, ale biuro jej nie dostaje. Powód stoi w „Kwotach” (Z-169).
  [
    'wyliczenie', 'skala: zdrowotną zna tylko program biura', { wyliczenie: ok(wyliczenie(SKLADKI, { ...WYNIK_RYCZALTU, profil: { forma: 'skala' }, zdrowotna: null })) },
    'uwaga', 'Policzone składki: 1 z 2.',
  ],
  [
    'wyliczenie', 'ryczałt blisko progu', { wyliczenie: ok(wyliczenie(SKLADKI, { ...WYNIK_RYCZALTU, zdrowotna: { przychodNarastajacoGr: 6_500_000 } })) },
    'uwaga',
    'Policzone składki: 1 z 2.',
  ],
  // Z-103: kwota z programu biura zastępuje „brak” programu, ale tylko przy swojej składce.
  ['wyliczenie', 'zdrowotna z programu biura', { wyliczenie: ok(wyliczenie([SKLADKI[0], brakZdrowotnej])), kwotyBiura: ok([zBiura('zdrowotna')]) }, 'ok', 'Policzone składki: 2 z 2, w tym 1 z programu biura.'],
  ['wyliczenie', 'obie z programu biura', { wyliczenie: ok(wyliczenie([brakZus, brakZdrowotnej])), kwotyBiura: ok([zBiura('zdrowotna'), zBiura('zus_spoleczne')]) }, 'ok', 'Policzone składki: 2 z 2, w tym 2 z programu biura.'],
  ['wyliczenie', 'ZUS z programu biura, zdrowotna bez kwoty', { wyliczenie: ok(wyliczenie([brakZus, brakZdrowotnej])), kwotyBiura: ok([zBiura('zus_spoleczne')]) }, 'uwaga', 'Policzone składki: 1 z 2, w tym 1 z programu biura.'],
  ['wyliczenie', 'nieodczytane kwoty biura', { kwotyBiura: blad('Błąd kwot biura.') }, 'brak', 'Błąd kwot biura.'],
  ['wyliczenie', 'żadna', { wyliczenie: ok(wyliczenie([brakZus, brakZdrowotnej])) }, 'brak', 'Policzone składki: 0 z 2.'],
  ['wyliczenie', 'spółka', { rodzaj: 'spolka', wyliczenie: ok(null) }, 'brak', 'Składek właściciela nie liczymy dla spółki.'],
  ['wyliczenie', 'błąd', { wyliczenie: blad('Błąd wyliczenia.') }, 'brak', 'Błąd wyliczenia.'],

  ['zatwierdzenie', 'zatwierdzony', {}, 'ok', 'Miesiąc zatwierdzony 05.12.2026.'],
  // Z-144: miesiąc do ponownego zatwierdzenia nie jest „w porządku”, a powód jest ten sam co przy przycisku (`powodPonowienia`).
  ['zatwierdzenie', 'zmieniona kwota', zatwierdzone({ zdrowotnaGr: 40_000 }), 'uwaga', 'Miesiąc zatwierdzony 05.12.2026. Dane się zmieniły i kwoty są teraz inne niż zatwierdzone. Sprawdź je i zatwierdź ponownie.'],
  ['zatwierdzenie', 'kwoty poprzedniego biura', zatwierdzone({ biuro: id(999) }), 'uwaga', 'Miesiąc zatwierdzony 05.12.2026. Te kwoty zatwierdziło poprzednie biuro. Sprawdź je i zatwierdź ponownie.'],
  ['zatwierdzenie', 'brak kwoty po zatwierdzeniu', { ...zatwierdzone(), wyliczenie: ok(wyliczenie([SKLADKI[0], brakZdrowotnej])) }, 'uwaga', 'Miesiąc zatwierdzony 05.12.2026. Teraz nie mamy obu kwot, więc nie wiemy, czy zatwierdzone są nadal aktualne.'],
  ['zatwierdzenie', 'zatwierdzone kwoty bez zmian', zatwierdzone(), 'ok', 'Miesiąc zatwierdzony 05.12.2026.'],
  ['zatwierdzenie', 'bez zapisu', { zapis: ok(null) }, 'uwaga', 'Miesiąc nie jest jeszcze zatwierdzony.'],
  ['zatwierdzenie', 'nieodczytane kwoty', { zatwierdzone: blad('Błąd kwot.') }, 'brak', 'Błąd kwot.'],
  ['zatwierdzenie', 'błąd', { zapis: blad('Błąd zapisu.') }, 'brak', 'Błąd zapisu.'],
];

describe('listaKontrolna', () => {
  it('zawsze dziewięć wierszy w tej samej kolejności', () => {
    expect(listaKontrolna(dane()).map((w) => w.nazwa)).toEqual([
      'Dokumenty', 'Pytania do klienta', 'Sprzedaż', 'Koszty', 'Bank', 'Co się zmieniło', 'Z Twoim programem', 'Wyliczenie', 'Zatwierdzenie',
    ]);
  });

  it.each(PRZYPADKI)('%s: %s', (szukany, _opis, zmiana, stan, zdanie) => {
    expect(wiersz(szukany, dane(zmiana))).toEqual([stan, zdanie]);
  });

  it('tabela obejmuje każdy wiersz w każdym stanie', () => {
    const pary = new Set(PRZYPADKI.map(([w, , , stan]) => `${w} ${stan}`));
    expect(pary.size).toBe(9 * 3);
  });

  it('dokumenty: błąd każdej z trzech części to brak, a nie mniejsza liczba', () => {
    for (const czesc of ['koszty', 'sprzedaz', 'zapis']) expect(wiersz('dokumenty', dane({ [czesc]: blad('Awaria.') }))).toEqual(['brak', 'Awaria.']);
  });
});
