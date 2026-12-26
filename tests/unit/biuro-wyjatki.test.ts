import { describe, expect, it } from 'vitest';

import type { DaneKlienta, KorektaBezPrzyczyny, KosztKlienta, NieWiem } from '@/lib/biuro/miesiac-klienta-dane';
import { BEZ_WYLICZENIA } from '@/lib/biuro/kwoty-miesiaca';
import { listaKontrolna } from '@/lib/biuro/lista-kontrolna';
import { kluczOpisanegoKosztu, sprzedazDoSprawdzenia, wyjatki } from '@/lib/biuro/wyjatki';
import { przeszkody } from '@/lib/biuro/zatwierdzenie';

import { blad, dane, id, koszt, ok, SKLADKI, wyliczenie, WYNIK_RYCZALTU, zapis } from './helpers/miesiac-klienta';

/** Z-029: wyjątki z powodem. */
const historia = (...kwotyGr: number[]) => kwotyGr.map((bruttoGr, i) => koszt(100 + i, { dataWystawienia: '2026-10-05', bruttoGr }));
/** Pięć kosztów z medianą 500,00 zł. */
const PIEC = historia(10_000, 50_000, 50_000, 60_000, 900_000);
const wynik = (miesiac: KosztKlienta[], h: KosztKlienta[] = PIEC, o: Partial<DaneKlienta> = {}) => wyjatki(dane({ koszty: ok({ miesiac, historia: h }), ...o }));
const nieWiem = (o: Partial<NieWiem> = {}): NieWiem => ({ kartaId: id(70), pytanie: 'Za co był ten przelew?', szczegoly: '200,00 zł, odbiorca: Jan Testowy, 03.11.2026', kosztId: null, ...o });

const korekta = (o: Partial<KorektaBezPrzyczyny> = {}): KorektaBezPrzyczyny => ({ id: id(80), numer: 'KOR/1/11/2026', dataWystawienia: '2026-11-12', nettoGr: -5_005, waluta: 'PLN', ...o });
const zKorekta = (k: KorektaBezPrzyczyny, o: Partial<DaneKlienta> = {}) => {
  const baza = dane();
  if (!baza.sprzedaz.ok) throw new Error('dane testu');
  return dane({ sprzedaz: ok({ ...baza.sprzedaz.dane, korektyBezPrzyczyny: [k] }), ...o });
};

describe('sprzedaż w wyjątkach (Z-035)', () => {
  it('korekta bez przyczyny nie jest wyjątkiem: ma brak z pytaniem w ewidencji i KPiR (Z-076), więc biuro nie dostaje dwóch sygnałów', () => {
    for (const o of [{}, { waluta: 'EUR' }, { nettoGr: null }, { nettoGr: 0 }]) expect(wyjatki(zKorekta(korekta(o)))).toEqual({ otwarte: [], bledy: [] });
    // Dawny sprawdzony wyjątek w zapisie miesiąca niczego nie psuje.
    expect(wyjatki(zKorekta(korekta(), { zapis: ok(zapis({ sprawdzone_wyjatki: [`korekta:${id(80)}:-5005`] })) }))).toEqual({ otwarte: [], bledy: [] });
  });

  it('faktura bez przyjęcia w KSeF: waluta i kwota nieznana nie udają złotych, a 0 zł, sprawdzona i ze spółki wyjątku nie daje', () => {
    const nieprzyjeta = (f: Partial<KorektaBezPrzyczyny>, o: Partial<DaneKlienta> = {}) => {
      const d = dane(o);
      if (!d.sprzedaz.ok) throw new Error('dane testu');
      return wyjatki({ ...d, sprzedaz: ok({ ...d.sprzedaz.dane, bezPrzyjeciaWRoku: [{ ...korekta({ nettoGr: 10_000, ...f }), szkic: null }] }) }).otwarte;
    };
    expect(nieprzyjeta({})[0]!.powod).toContain('z 12.11.2026 na 100,00 zł netto nie jest przyjęta');
    expect(nieprzyjeta({ waluta: 'EUR' })[0]!.powod).toContain('na 100,00 EUR netto');
    expect(nieprzyjeta({ nettoGr: null })[0]!.powod).toContain('z 12.11.2026 bez czytelnej kwoty nie jest');
    expect(nieprzyjeta({ nettoGr: 0 })).toEqual([]);
    expect(nieprzyjeta({}, { zapis: ok(zapis({ sprawdzone_wyjatki: [`nieprzyjeta:${id(80)}:10000`] })) })).toEqual([]);
    expect(nieprzyjeta({}, { rodzaj: 'spolka' })).toEqual([]);
  });

  it('nieodczytana sprzedaż działalności to błąd, a nie „nic do obejrzenia”', () => {
    expect(wyjatki(dane({ sprzedaz: blad('Błąd sprzedaży.') }))).toEqual({ otwarte: [], bledy: ['Błąd sprzedaży.'] });
    expect(wyjatki(dane({ rodzaj: 'spolka', sprzedaz: blad('Błąd sprzedaży.') })).bledy).toEqual([]);
  });
});

describe('sprzedaż jest do obejrzenia tylko wtedy, gdy zdrowotną ma podać program (Z-136)', () => {
  const nieprzyjeta = { ...korekta({ id: id(81), numer: 'FV/7', dataWystawienia: '2026-03-10', nettoGr: 10_000 }), szkic: null };
  const NIEPEWNY = { stan: 'niepewny', rok: '2026', odMiesiaca: '2026-06', klucz: 'przychod:2026' } as const;
  const klucze = (o: Partial<DaneKlienta>) => {
    const d = zKorekta(korekta(), o);
    if (!d.sprzedaz.ok) throw new Error('dane testu');
    d.sprzedaz.dane.bezPrzyjeciaWRoku = [nieprzyjeta];
    // Wysyłka pyta tą samą regułą (`sprzedazDoSprawdzenia`), tylko bez przychodu od stycznia.
    const lista = wyjatki(d).otwarte.map((w) => w.klucz);
    expect(sprzedazDoSprawdzenia(d).map((w) => w.klucz)).toEqual(lista.filter((k) => !k.startsWith('przychod')));
    return lista;
  };
  const OBIE = [`nieprzyjeta:${id(81)}:10000`];
  const zBiura = (...rodzaje: ('zus_spoleczne' | 'zdrowotna')[]) => ok(rodzaje.map((rodzaj) => ({ rodzaj, kwotaGr: 85_894, kto: 'Osoba Testowa', kiedy: '2026-12-05T10:00:00Z' })));
  const forma = (f: string) => ok(wyliczenie(SKLADKI, { ...WYNIK_RYCZALTU, profil: { forma: f }, zdrowotna: null }));
  const bezWyniku = (f?: 'ryczalt' | 'skala' | 'liniowy' | null, powod = 'Brak stawek.') =>
    ok({ ok: false as const, braki: [powod], rozliczenia: [], zaplatyReczne: [], ...(f === undefined ? {} : { forma: f }) });
  const bezZdrowotnej = ok(wyliczenie([SKLADKI[0], { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Brakuje przychodu.' }]));

  it.each<[string, Partial<DaneKlienta>, string[]]>([
    ['ryczałt z kwotą programu', {}, OBIE],
    ['ryczałt, program daje „brak”', { wyliczenie: bezZdrowotnej }, OBIE],
    ['ryczałt, cały miesiąc bez wyliczenia', { wyliczenie: bezWyniku('ryczalt') }, OBIE],
    ['ryczałt, biuro wpisało tylko składkę społeczną', { kwotyBiura: zBiura('zus_spoleczne') }, OBIE],
    ['ryczałt, biuro wpisało zdrowotną', { kwotyBiura: zBiura('zdrowotna') }, []],
    ['ryczałt bez wyliczenia, biuro wpisało zdrowotną', { wyliczenie: bezWyniku('ryczalt'), kwotyBiura: zBiura('zdrowotna') }, []],
    ['skala', { wyliczenie: forma('skala') }, []],
    ['skala, cały miesiąc bez wyliczenia', { wyliczenie: bezWyniku('skala') }, []],
    ['podatek liniowy', { wyliczenie: forma('liniowy') }, []],
    ['podatek liniowy, cały miesiąc bez wyliczenia', { wyliczenie: bezWyniku('liniowy') }, []],
    ['wyłączony moduł', { wyliczenie: bezWyniku(null, BEZ_WYLICZENIA) }, []],
    ['wyłączony moduł, obie kwoty biura', { wyliczenie: bezWyniku(null, BEZ_WYLICZENIA), kwotyBiura: zBiura('zus_spoleczne', 'zdrowotna') }, []],
    // Nie wiadomo, kto poda kwotę: pusta lista udawałaby, że nie ma czego obejrzeć.
    ['nieodczytane wyliczenie', { wyliczenie: blad('Awaria.') }, OBIE],
    ['nieodczytana forma', { wyliczenie: bezWyniku() }, OBIE],
    ['nieodczytane kwoty biura', { kwotyBiura: blad('Awaria.') }, OBIE],
  ])('%s', (_opis, o, oczekiwane) => expect(klucze(o)).toEqual(oczekiwane));

  it.each<[string, Partial<DaneKlienta>]>([
    ['kwota programu', {}],
    ['zdrowotna z programu biura', { kwotyBiura: zBiura('zdrowotna') }],
    ['obie kwoty biura przy wyłączonym module', { wyliczenie: bezWyniku(null, BEZ_WYLICZENIA), kwotyBiura: zBiura('zus_spoleczne', 'zdrowotna') }],
    ['skala', { wyliczenie: forma('skala') }],
  ])('koszt do opisania, nowy dostawca i nietypowa kwota są do obejrzenia przy każdym źródle kwot: %s', (_opis, o) => {
    const koszty = [koszt(1, { opisany: false }), koszt(2, { nip: '1234567890' }), koszt(3, { bruttoGr: 200_000 })];
    expect(wynik(koszty, PIEC, o).otwarte.map((w) => w.tytul.split(':')[0])).toEqual(['Koszt do opisania', 'Nowy dostawca', 'Nietypowa kwota']);
  });

  it('przychód od stycznia znika po wpisaniu zdrowotnej razem ze sprzedażą i razem z nią wraca po wycofaniu', () => {
    const w = wyliczenie();
    const niepewny = { wyliczenie: ok(w.ok ? { ...w, przychodOdStycznia: NIEPEWNY } : w) };
    expect(klucze(niepewny)).toEqual([...OBIE, NIEPEWNY.klucz]);
    expect(klucze({ ...niepewny, kwotyBiura: zBiura('zdrowotna') })).toEqual([]);
    expect(klucze({ ...niepewny, kwotyBiura: zBiura() })).toEqual([...OBIE, NIEPEWNY.klucz]);
  });

  it('tekst mówi, jak zamknąć pozycję, a nieodczytana sprzedaż to błąd także przy kwocie biura', () => {
    const d = zKorekta(korekta());
    if (!d.sprzedaz.ok) throw new Error('dane testu');
    d.sprzedaz.dane.bezPrzyjeciaWRoku = [nieprzyjeta];
    for (const w of wyjatki(d).otwarte) expect(w.powod).toContain('tylko wpisz przy składce zdrowotnej kwotę ze swojego programu. Ta pozycja wtedy zniknie.');
    expect(wyjatki(dane({ sprzedaz: blad('Błąd sprzedaży.'), kwotyBiura: zBiura('zdrowotna') })).bledy).toEqual(['Błąd sprzedaży.']);
  });
});

describe('wyjatki', () => {
  it('koszt opisany, od znanego dostawcy i o zwykłej kwocie nie jest wyjątkiem', () => {
    expect(wynik([koszt(1)])).toEqual({ otwarte: [], bledy: [] });
  });

  it('czytelne zdjęcie bez uwag nie jest „do opisania”, a „Nowy dostawca” i „Nietypowa kwota” działają przy nim jak dotąd (Z-162)', () => {
    const zdjecie = { opisany: false, bezUwag: true } as const;
    const koszty = [koszt(1, zdjecie), koszt(2, { ...zdjecie, nip: '1234567890' }), koszt(3, { ...zdjecie, bruttoGr: 200_000 })];
    expect(wynik(koszty).otwarte.map((w) => w.tytul.split(':')[0])).toEqual(['Nowy dostawca', 'Nietypowa kwota']);

    // Zakup powyżej 10 000 zł czeka na decyzję o środku trwałym (Z-106) i wstrzymuje zatwierdzenie, choć zdjęcie jest bez uwag.
    const d = dane({ koszty: ok({ miesiac: [koszt(4, { ...zdjecie, bruttoGr: 1_230_000, srodekTrwaly: { stan: 'czeka', korekta: false } })], historia: PIEC }) });
    expect(wyjatki(d).otwarte).toMatchObject([{ tytul: 'Czeka na decyzję: Hurtownia Testowa', czekaNaDecyzje: true }]);
    expect(przeszkody(d).join(' ')).toContain('1 pozycja z listy „Do obejrzenia”');
    expect(listaKontrolna(d).find((w) => w.id === 'koszty')!.zdanie).toBe('1 koszt na 12 300,00 zł brutto, 1 czytelne zdjęcie bez uwag.');
  });

  it('koszt do opisania', () => {
    expect(wynik([koszt(1, { opisany: false })]).otwarte).toEqual([
      {
        klucz: `koszt:${id(1)}:12300`, tytul: 'Koszt do opisania: Hurtownia Testowa',
        powod: 'Koszt 123,00 zł brutto z 10.11.2026 nie jest opisany.', link: `/expenses/${id(1)}`, doOpisania: true,
      },
    ]);
  });

  it('nowy dostawca: brak kosztu od tego NIP w historii', () => {
    const [w] = wynik([koszt(1, { nip: '1234567890' })]).otwarte;
    expect(w).toMatchObject({ tytul: 'Nowy dostawca: Hurtownia Testowa', powod: 'W 6 poprzednich miesiącach nie było kosztu od tego dostawcy (NIP 1234567890).' });
    expect(w!.klucz).not.toContain('1234567890');
    expect(wynik([koszt(1, { nip: null })]).otwarte).toEqual([]);
  });

  it.each([
    ['bez historii (nowy klient biura)', [], false],
    ['4 koszty z NIP-em', PIEC.slice(0, 4), false],
    ['5 kosztów, w tym jeden bez NIP-u', [...PIEC.slice(0, 4), koszt(120, { nip: null })], false],
    ['5 kosztów z NIP-em', PIEC, true],
  ])('nowy dostawca ma sens dopiero przy historii: %s', (_opis, h, nowy) => {
    expect(wynik([koszt(1, { nip: '1234567890' })], h).otwarte).toHaveLength(nowy ? 1 : 0);
  });

  it.each([
    ['tuż pod trzykrotnością i równo z nią', 150_000, PIEC, false],
    ['grosz ponad trzykrotność', 150_001, PIEC, true],
    ['999,99 zł przy małej medianie', 99_999, historia(100, 100, 100, 100, 100), false],
    ['1 000,00 zł przy małej medianie', 100_000, historia(100, 100, 100, 100, 100), true],
    ['historia z 4 kosztów', 900_000, historia(100, 100, 100, 100), false],
    ['parzysta historia, mediana 400,00 zł i pół grosza: równo pod', 120_001, historia(1, 40_000, 40_000, 40_001, 40_001, 90_000), false],
    ['parzysta historia, mediana 400,00 zł i pół grosza: nad', 120_002, historia(1, 40_000, 40_000, 40_001, 40_001, 90_000), true],
  ])('kwota nietypowa: %s', (_opis, bruttoGr, h, nietypowa) => {
    expect(wynik([koszt(1, { bruttoGr })], h).otwarte).toHaveLength(nietypowa ? 1 : 0);
  });

  it('powód kwoty nietypowej ma kwotę, medianę i wielkość historii; waluta bez kursu nie jest porównywana', () => {
    expect(wynik([koszt(1, { bruttoGr: 150_001 })]).otwarte[0]).toMatchObject({
      tytul: 'Nietypowa kwota: Hurtownia Testowa',
      powod: 'Kwota 1 500,01 zł brutto to ponad 3 razy więcej niż typowy koszt firmy: mediana z 5 kosztów z 6 poprzednich miesięcy to 500,00 zł. Od tego dostawcy jest to zwykle 500,00 zł.',
    });
    expect(wynik([koszt(1, { bruttoGr: 900_000, waluta: 'EUR' })]).otwarte).toEqual([]);
    const zEuro = [...historia(100, 100, 100, 100), koszt(120, { waluta: 'EUR' })];
    expect(wynik([koszt(1, { bruttoGr: 900_000 })], zEuro).otwarte).toEqual([]);
  });

  it('kilka powodów przy jednym koszcie to jeden wyjątek', () => {
    const { otwarte } = wynik([koszt(1, { opisany: false, nip: '1234567890', bruttoGr: 200_000 })]);
    expect(otwarte).toHaveLength(1);
    expect(otwarte[0]!.tytul).toBe('Koszt do opisania, nowy dostawca, nietypowa kwota: Hurtownia Testowa');
    expect(otwarte[0]!.powod).toMatch(/nie jest opisany\. W 6 poprzednich .* Kwota 2 000,00 zł/);
  });

  it('koszt, o który pytamy klienta, nie jest do opisania, ale inne powody zostają', () => {
    const pytania = ok([{ id: id(50), kosztId: id(1), utworzono: '2026-12-01T10:00:00Z' }]);
    expect(wynik([koszt(1, { opisany: false })], PIEC, { pytania }).otwarte).toEqual([]);
    expect(wynik([koszt(1, { opisany: false, nip: '1234567890' })], PIEC, { pytania }).otwarte[0]!.tytul).toBe('Nowy dostawca: Hurtownia Testowa');
  });

  it('sprawdzony wyjątek znika i nie wraca, a zmiana kwoty daje nowy klucz', () => {
    const doOpisania = koszt(1, { opisany: false });
    const { klucz } = wynik([doOpisania]).otwarte[0]!;
    const sprawdzony = { zapis: ok(zapis({ sprawdzone_wyjatki: [klucz] })) };
    expect(wynik([doOpisania], PIEC, sprawdzony).otwarte).toEqual([]);
    expect(wynik([{ ...doOpisania }], [...PIEC].reverse(), sprawdzony).otwarte).toEqual([]);
    const zmieniony = wynik([{ ...doOpisania, bruttoGr: 12_301 }], PIEC, sprawdzony).otwarte;
    expect(zmieniony).toHaveLength(1);
    expect(zmieniony[0]!.klucz).not.toBe(klucz);
  });

  it('„nie wiem” o przelewie to osobny wyjątek, o koszcie miesiąca dołącza do kosztu', () => {
    expect(wynik([koszt(1)], PIEC, { nieWiem: ok([nieWiem()]) }).otwarte).toEqual([
      {
        klucz: `pytanie:${id(70)}`, tytul: 'Klient nie zna odpowiedzi', link: null,
        powod: 'Na pytanie „Za co był ten przelew?” (200,00 zł, odbiorca: Jan Testowy, 03.11.2026) klient odpowiedział „Nie wiem, zapytaj biuro”.',
      },
    ]);
    const { otwarte } = wynik([koszt(1, { opisany: false })], PIEC, { nieWiem: ok([nieWiem({ kosztId: id(1), szczegoly: null })]) });
    expect(otwarte).toHaveLength(1);
    expect(otwarte[0]!.tytul).toBe('Koszt do opisania, klient nie zna odpowiedzi: Hurtownia Testowa');
  });

  it('„nie wiem” po sprawdzeniu kosztu wraca na listę', () => {
    const doOpisania = koszt(1, { opisany: false });
    const zapisany = ok(zapis({ sprawdzone_wyjatki: [wynik([doOpisania]).otwarte[0]!.klucz] }));
    expect(wynik([doOpisania], PIEC, { zapis: zapisany, nieWiem: ok([nieWiem({ kosztId: id(1) })]) }).otwarte).toHaveLength(1);
  });

  it('sprawdzony koszt z „nie wiem” nie wraca, gdy odpowiedzi nie da się już odczytać', () => {
    const doOpisania = koszt(1, { opisany: false });
    const odpowiedzi = ok([nieWiem({ kosztId: id(1) })]);
    const zapisany = ok(zapis({ sprawdzone_wyjatki: [wynik([doOpisania], PIEC, { nieWiem: odpowiedzi }).otwarte[0]!.klucz] }));
    for (const n of [odpowiedzi, ok([]), blad('Awaria.')]) expect(wynik([doOpisania], PIEC, { zapis: zapisany, nieWiem: n }).otwarte).toEqual([]);
    expect(wynik([{ ...doOpisania, bruttoGr: 1_230 }], PIEC, { zapis: zapisany }).otwarte).toHaveLength(1);
  });

  it.each([[70, 71], [71, 70]])('druga odpowiedź „nie wiem” o tym samym koszcie wraca na listę (karta %i, potem %i)', (pierwsza, druga) => {
    const odp = (...n: number[]) => ok(n.map((k) => nieWiem({ kartaId: id(k), kosztId: id(1) })));
    const zapisany = ok(zapis({ sprawdzone_wyjatki: [wynik([koszt(1)], PIEC, { nieWiem: odp(pierwsza) }).otwarte[0]!.klucz] }));
    const { otwarte } = wynik([koszt(1)], PIEC, { zapis: zapisany, nieWiem: odp(pierwsza, druga) });
    expect(otwarte).toHaveLength(1);
    expect(otwarte[0]!.klucz.length).toBeLessThanOrEqual(200);
  });

  it('awaria odczytu kosztów nie zmienia „nie wiem” o koszcie w osobny wyjątek z innym kluczem', () => {
    const o = { koszty: blad('Awaria.'), nieWiem: ok([nieWiem({ kosztId: id(1) }), nieWiem({ kartaId: id(71) })]) };
    expect(wyjatki(dane(o)).otwarte.map((w) => w.klucz)).toEqual([`pytanie:${id(71)}`]);
  });

  it('w kluczach, które idą do dziennika, nie ma nazwy dostawcy, NIP-u, numeru faktury ani treści pytania (Z-147)', () => {
    const d = zKorekta(korekta(), {
      koszty: ok({ miesiac: [koszt(1, { opisany: false, nip: '1234567890', bruttoGr: 200_000 })], historia: PIEC }), nieWiem: ok([nieWiem(), nieWiem({ kartaId: id(71), kosztId: id(1) })]),
    });
    if (!d.sprzedaz.ok) throw new Error('dane testu');
    d.sprzedaz.dane.bezPrzyjeciaWRoku = [{ ...korekta({ id: id(81), numer: 'FV/7' }), szkic: null }];
    const klucze = [...wyjatki(d).otwarte.map((w) => w.klucz), kluczOpisanegoKosztu(koszt(1))];
    expect(klucze.map((k) => k.split(':')[0])).toEqual(['koszt', 'pytanie', 'nieprzyjeta', 'koszt']);
    // Rodzaj, identyfikator, kwota dokumentu w groszach i końcówki kart; nic poza tym.
    for (const k of klucze) expect(k).toMatch(/^(koszt|pytanie|nieprzyjeta):[0-9a-f-]{36}(:-?\d+)?(:[0-9a-f]{8})*(:opis)?$/);
    expect(klucze.join(' ')).not.toMatch(/1234567890|Hurtownia|FV|KOR/);
  });

  it('klucz mieści się w granicy bazy (200 znaków) także przy wielu odpowiedziach, a sprawdzony znika', () => {
    const k = koszt(1, { opisany: false, bruttoGr: 999_999_999_999_999 });
    const wiele = ok(Array.from({ length: 40 }, (_, i) => nieWiem({ kartaId: crypto.randomUUID(), kosztId: id(1), pytanie: `Pytanie ${i}` })));
    const { klucz } = wynik([k], PIEC, { nieWiem: wiele }).otwarte[0]!;
    expect(klucz.length).toBeLessThanOrEqual(200);
    expect(wynik([k], PIEC, { nieWiem: wiele, zapis: ok(zapis({ sprawdzone_wyjatki: [klucz] })) }).otwarte).toEqual([]);
  });

  it.each(['koszty', 'pytania', 'nieWiem', 'bezKosztu', 'zapis'] as const)('błąd części „%s” jest w wyniku, więc pusta lista nie wygląda na czystą', (czesc) => {
    expect(wyjatki(dane({ [czesc]: blad('Awaria.') })).bledy).toEqual(['Awaria.']);
  });
});

describe('nietypowa kwota a ten sam dostawca (Z-147)', () => {
  const [CZYNSZ, WYNAJMUJACY] = [344_769, '1234567890'];
  const od = (nip: string | null, ...kwotyGr: number[]) => kwotyGr.map((bruttoGr, i) => koszt(200 + i, { dataWystawienia: `2026-${10 - i}-01`, nip, bruttoGr }));
  /** Zwykłe koszty po kilkaset złotych i czynsz od sierpnia do października; mediana z 13 kosztów to 500,00 zł. */
  const Z_CZYNSZEM = [...PIEC, ...od('5252241585', 50_000, 50_000, 50_000, 50_000, 50_000), ...od(WYNAJMUJACY, CZYNSZ, CZYNSZ, CZYNSZ)];
  const listopad = (bruttoGr: number, h = Z_CZYNSZEM, o: Partial<KosztKlienta> = {}) => wynik([koszt(1, { nip: WYNAJMUJACY, bruttoGr, ...o })], h).otwarte;

  it('stałego czynszu nie ma na liście, a czynsz 12 000,00 zł jest i ma zdanie, ile wynosi zwykle', () => {
    expect(listopad(CZYNSZ)).toEqual([]);
    expect(listopad(1_200_000)).toMatchObject([{
      tytul: 'Nietypowa kwota: Hurtownia Testowa',
      powod:
        'Kwota 12 000,00 zł brutto to ponad 3 razy więcej niż typowy koszt firmy: mediana z 13 kosztów z 6 poprzednich miesięcy to 500,00 zł. ' +
        'Od tego dostawcy jest to zwykle 3 447,69 zł.',
    }]);
  });

  it.each<[string, number, KosztKlienta[], Partial<KosztKlienta>, string[]]>([
    ['dostawca bez wcześniejszych kosztów', CZYNSZ, PIEC, {}, ['Nowy dostawca, nietypowa kwota']],
    ['koszt bez NIP, choć wcześniejsze bez NIP były takie same', CZYNSZ, [...PIEC, ...od(null, CZYNSZ, CZYNSZ)], { nip: null }, ['Nietypowa kwota']],
    ['wcześniejsze koszty dostawcy tylko w obcej walucie', CZYNSZ, [...PIEC, koszt(200, { nip: WYNAJMUJACY, bruttoGr: CZYNSZ, waluta: 'EUR' })], {}, ['Nietypowa kwota']],
    ['wcześniejszy koszt dostawcy bez czytelnej kwoty', CZYNSZ, [...PIEC, koszt(200, { nip: WYNAJMUJACY, bruttoGr: null })], {}, ['Nietypowa kwota']],
    ['koszt w obcej walucie', 1_200_000, Z_CZYNSZEM, { waluta: 'EUR' }, []],
    ['mniej niż 5 kosztów w historii', 1_200_000, od(WYNAJMUJACY, CZYNSZ, CZYNSZ, CZYNSZ, CZYNSZ), {}, []],
    ['kwota duża dla dostawcy, a zwykła dla firmy', 150_000, [...PIEC, ...od(WYNAJMUJACY, 10_000)], {}, []],
    ['jeden wcześniejszy koszt dostawcy wystarcza', CZYNSZ, [...PIEC, ...od(WYNAJMUJACY, CZYNSZ)], {}, []],
    ['równo trzykrotność u dostawcy', 3 * CZYNSZ, Z_CZYNSZEM, {}, []],
    ['grosz ponad trzykrotność u dostawcy', 3 * CZYNSZ + 1, Z_CZYNSZEM, {}, ['Nietypowa kwota']],
  ])('%s', (_opis, bruttoGr, h, o, tytuly) => {
    expect(listopad(bruttoGr, h, o).map((w) => w.tytul.split(':')[0])).toEqual(tytuly);
  });

  it('przy jednym wcześniejszym koszcie zdanie nie mówi „zwykle”, a przy samych korektach nie mówi o dostawcy nic', () => {
    const powod = (...kwotyGr: number[]) => listopad(1_200_000, [...PIEC, ...od(WYNAJMUJACY, ...kwotyGr)])[0]!.powod;
    expect(powod(CZYNSZ)).toMatch(/ Poprzedni koszt od tego dostawcy to 3 447,69 zł\.$/);
    expect(powod(-CZYNSZ, -CZYNSZ)).toMatch(/ to 500,00 zł\.$/);
  });
});

describe('zakup powyżej 10 000 zł (Z-106)', () => {
  const drogi = (o: Partial<KosztKlienta> = {}) => koszt(1, { bruttoGr: 1_476_000, srodekTrwaly: { stan: 'czeka', korekta: false }, ...o });
  const sprawdzony = { zapis: ok(zapis({ sprawdzone_wyjatki: [`koszt:${id(1)}:1476000`] })) };

  it('czekający koszt to jeden wyjątek z powodem, bez „nietypowa kwota” o tym samym', () => {
    expect(wynik([drogi()]).otwarte).toEqual([
      {
        klucz: `koszt:${id(1)}:1476000`, tytul: 'Czeka na decyzję: Hurtownia Testowa', link: `/expenses/${id(1)}`, czekaNaDecyzje: true,
        powod:
          'Koszt 14 760,00 zł brutto z 10.11.2026 to zakup powyżej 10 000 zł. Do decyzji, czy to środek trwały, nie ma go w KPiR, a miesiąc nie ma kwot. Decyzję zapisuje się przy tym koszcie.',
      },
    ]);
    // Bez progu ten sam koszt byłby „nietypową kwotą”.
    expect(wynik([drogi({ srodekTrwaly: undefined })]).otwarte[0]!.tytul).toBe('Nietypowa kwota: Hurtownia Testowa');
  });

  it('korekta ceny ma własny powód, a nie „zakup powyżej 10 000 zł”', () => {
    const powod = (bruttoGr: number) => wynik([drogi({ bruttoGr, srodekTrwaly: { stan: 'czeka', korekta: true } })]).otwarte[0]!.powod;
    expect(powod(-123_000)).toMatch(/^Korekta -1 230,00 zł brutto z 10\.11\.2026 może dotyczyć zakupu powyżej 10 000 zł od tego sprzedawcy/);
    // Korekta z KSeF, która sama jest większa niż próg.
    expect(powod(1_107_000)).toMatch(/^Korekta 11 070,00 zł brutto/);
  });

  it('zamyka go decyzja, a „Sprawdzone” i opisanie kosztu nie', () => {
    expect(wynik([drogi()], PIEC, sprawdzony).otwarte).toHaveLength(1);
    // „Zgadza się” klienta to is_reviewed (`lib/expenses/review.ts`), czyli koszt opisany.
    expect(wynik([drogi({ opisany: true })]).otwarte.map((w) => w.tytul)).toEqual(['Czeka na decyzję: Hurtownia Testowa']);
    expect(wynik([drogi({ opisany: false })]).otwarte.map((w) => w.tytul)).toEqual(['Czeka na decyzję, koszt do opisania: Hurtownia Testowa']);
    for (const stan of ['zwykly_koszt', 'srodek_trwaly'] as const) {
      const srodekTrwaly = { stan, korekta: false };
      expect(wynik([drogi({ srodekTrwaly })]).otwarte).toEqual([]);
      expect(wynik([drogi({ srodekTrwaly, nip: '1234567890' })]).otwarte).toEqual([]);
      expect(wynik([drogi({ srodekTrwaly, opisany: false })]).otwarte.map((w) => w.tytul)).toEqual(['Koszt do opisania: Hurtownia Testowa']);
    }
    expect(wynik([drogi({ nip: '1234567890' })]).otwarte.map((w) => w.tytul)).toEqual(['Czeka na decyzję, nowy dostawca: Hurtownia Testowa']);
  });
});

it('pytanie zamknięte przez operatora (Z-152): biuro czyta, że pytania wyłączono, a nie że klient nie odpowiedział w terminie', () => {
  const [w] = wynik([koszt(1)], PIEC, { nieWiem: ok([nieWiem({ brak: 'wylaczone' })]) }).otwarte;
  expect(w!.powod).toBe('Pytanie „Za co był ten przelew?” (200,00 zł, odbiorca: Jan Testowy, 03.11.2026) zamknęło się bez odpowiedzi, bo pytania do klienta zostały wyłączone. Wyjaśnij to z klientem i oznacz jako sprawdzone.');
  expect(w!.powod).not.toContain('w terminie');
});
