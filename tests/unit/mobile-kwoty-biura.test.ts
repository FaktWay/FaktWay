/**
 * „Do zapłaty” z kwotami od biura w aplikacji (Z-036): decyzje ekranu z odpowiedzi
 * `GET /biuro/kwoty`. Podłączenie ekranów sprawdza
 * `mobile-kwoty-biura-ekrany.test.ts`. Przed zmianą firma z biurem widziała tu własne wyliczenie aplikacji.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FirmaBezBiura, KwotaOdBiura, KwotyBiuraCzekaja, KwotyBiuraOdpowiedz, KwotyBiuraSpolki, KwotyBiuraWyslane, PodatekPoliczyBiuro, WczesniejszyMiesiac } from '../../mobile/src/lib/api/kontrakt-kwoty-biura';
import {
  drogaVat,
  miesiacDoDopytania,
  miesiaceKwot,
  miesiacPoLinku,
  nadchodzaceBiura,
  nazwaZBiurem,
  numerDotkniecia,
  poOdmowieZaplaty,
  poprzedniMiesiac,
  przyciskZaplaty,
  sciezkaKwot,
  skladkaZWidoku,
  wejscieVat,
  wiadomoscPrzelewu,
  widokKwot,
  zeZmienionaZaplata,
  type KwotyMiesiaca,
} from '../../mobile/src/lib/kwoty-biura';

const DZIS = '2026-12-15';
const PRZELEW = 'Rachunek składkowy ZUS 83 1010 1023 0000 2613 9510 0000.';

const zus = (z: Partial<KwotaOdBiura> = {}): KwotaOdBiura => ({
  stan: 'kwota', id: 'zus-1', rodzaj: 'zus_spoleczne', nazwa: 'Składki społeczne', kwotaGr: 164_681, termin: '2026-12-21', zaplaconoO: null, przelew: PRZELEW, poprzednia: null, ...z,
});
const zdrowotna = (z: Partial<KwotaOdBiura> = {}): KwotaOdBiura => zus({ id: 'zdr-1', rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna', kwotaGr: 49_835, ...z });
const PODATKI: PodatekPoliczyBiuro[] = [
  { stan: 'policzy_biuro', rodzaj: 'podatek_dochodowy', nazwa: 'Podatek dochodowy' },
  { stan: 'policzy_biuro', rodzaj: 'vat', nazwa: 'Podatek VAT' },
];
const wyslane = (skladki: KwotaOdBiura[] = [zus(), zdrowotna()], z: Partial<KwotyBiuraWyslane> = {}): KwotyBiuraWyslane => ({
  biuro: { nazwa: 'Rachunkowe Testowe' }, miesiac: '2026-11', mozeOznaczycZaplate: true, stan: 'wyslane',
  // 23:30 UTC to już 11 grudnia w Polsce.
  zatwierdzono: { o: '2026-12-10T23:30:00Z', przezObecneBiuro: true }, pozycje: [...skladki, ...PODATKI], ...z,
});
const CZEKA: KwotyBiuraCzekaja = { biuro: { nazwa: 'Rachunkowe Testowe' }, miesiac: '2026-11', mozeOznaczycZaplate: true, stan: 'czeka', pozycje: PODATKI };
const SPOLKA: KwotyBiuraSpolki = { biuro: { nazwa: 'Rachunkowe Testowe' }, stan: 'spolka', zdanie: 'Kwoty do zapłaty za spółkę biuro podaje poza aplikacją.' };
const BEZ_BIURA: FirmaBezBiura = { biuro: null };
const DAWNE: FirmaBezBiura = { biuro: null, wyslane: { miesiac: '2026-11', zatwierdzonoO: '2026-12-10T09:00:00Z', pozycje: [zus({ zaplaconoO: '2026-12-14T10:00:00Z' }), zdrowotna()] } };

/** Odczyt, na który odpowiedź przyszła po otwarciu ekranu. */
const gotowe = (dane: KwotyBiuraOdpowiedz, blad?: string) => ({ stan: 'gotowe' as const, dane, blad, swiezy: true });
/** Odpowiedź zapamiętana z poprzedniego ekranu, nowa jeszcze nie przyszła. */
const zapamietane = (dane: KwotyBiuraOdpowiedz, blad?: string) => ({ ...gotowe(dane, blad), swiezy: false });
const widok = (d: KwotyBiuraOdpowiedz, dzis = DZIS, wybrany?: string) => widokKwot(gotowe(d), null, wybrany, dzis);

function kwoty(d: KwotyBiuraOdpowiedz, dzis = DZIS, wybrany?: string): KwotyMiesiaca {
  const w = widok(d, dzis, wybrany);
  if (w.rodzaj !== 'kwoty') throw new Error(`oczekiwane kwoty, jest ${w.rodzaj}`);
  return w;
}

describe('wysłane kwoty', () => {
  it('suma, najbliższy termin i kolejność, niezależnie od kolejności serwera', () => {
    const k = kwoty(wyslane([zdrowotna(), zus()]));
    expect(k.sumaGr).toBe(214_516);
    expect(k.najblizszy).toBe('2026-12-21');
    expect(k.status).toBe('Do zapłaty, najbliższy termin za 6 dni');
    expect(k.skladki.map((s) => [s.nazwa, s.kwotaGr, s.opis])).toEqual([
      ['Składki społeczne', 164_681, 'Termin 21 grudnia'],
      ['Składka zdrowotna', 49_835, 'Termin 21 grudnia'],
    ]);
    expect(kwoty(wyslane([zus({ termin: '2026-12-22' }), zdrowotna()])).skladki.map((s) => s.rodzaj)).toEqual(['zdrowotna', 'zus_spoleczne']);
  });

  it('zapłacona pozycja nie wchodzi do sumy ani do terminu', () => {
    const k = kwoty(wyslane([zus({ termin: '2026-12-18', zaplaconoO: '2026-12-14T23:30:00Z' }), zdrowotna()]));
    expect([k.sumaGr, k.najblizszy]).toEqual([49_835, '2026-12-21']);
    expect(k.skladki[0]?.zaplacono).toBe('2026-12-15');
    const obie = kwoty(wyslane([zus({ zaplaconoO: '2026-12-14T10:00:00Z' }), zdrowotna({ zaplaconoO: '2026-12-14T10:00:00Z' })]), '2026-12-28');
    expect([obie.sumaGr, obie.najblizszy, obie.status]).toEqual([0, null, 'Składki zapłacone']);
    expect(obie.skladki.some((s) => s.poTerminie)).toBe(false);
  });

  it('po terminie bez zapłaty mówi, kiedy minął; w dniu terminu jeszcze nie', () => {
    const po = kwoty(wyslane(), '2026-12-22');
    expect([po.status, po.statusKolor, po.skladki[0]?.opis]).toEqual(['Termin minął 21 grudnia', 'ostrzezenie', 'Termin minął 21 grudnia']);
    expect(JSON.stringify(po)).not.toMatch(/odsetk/i);
    expect(kwoty(wyslane(), '2026-12-21').skladki[0]).toMatchObject({ poTerminie: false, opis: 'Termin 21 grudnia' });
  });

  it('kwota 0 zł nie ma terminu do pilnowania', () => {
    const k = kwoty(wyslane([zus({ kwotaGr: 0 }), zdrowotna({ kwotaGr: 0 })]), '2026-12-28');
    expect([k.sumaGr, k.najblizszy, k.status, k.skladki[0]?.opis, k.zaplacono]).toEqual([0, null, 'Bez składek do zapłaty', 'Nic do zapłaty', undefined]);
  });

  it('podatki stoją bez kwoty i bez terminu', () => {
    const k = kwoty(wyslane());
    expect(k.podatki).toEqual(PODATKI);
    expect(k.skladki.map((s) => s.rodzaj)).toEqual(['zus_spoleczne', 'zdrowotna']);
  });

  it('kto zatwierdził: nazwa biura i dzień w Polsce; poprzedniego biura nie nazywa obecnym', () => {
    expect(kwoty(wyslane()).zatwierdzenie).toBe('Kwoty zatwierdziło Biuro Rachunkowe Testowe, 11 grudnia 2026.');
    const poprzednie = kwoty(wyslane(undefined, { zatwierdzono: { o: '2026-12-10T09:00:00Z', przezObecneBiuro: false } }));
    // Znak biura (Z-047) stoi tylko pod kwotami biura, które prowadzi firmę teraz.
    expect([kwoty(wyslane()).odBiura, poprzednie.odBiura, kwoty(DAWNE).odBiura]).toEqual(['Rachunkowe Testowe', null, null]);
    expect(poprzednie.zatwierdzenie).toBe('Kwoty zatwierdziło poprzednie biuro firmy, 10 grudnia 2026.');
    expect([nazwaZBiurem('Biuro Testowe'), nazwaZBiurem('Biurowiec')]).toEqual(['Biuro Testowe', 'Biuro Biurowiec']);
  });

  it('starszy miesiąc bez wyboru mówi, że na nowszy biuro jeszcze nie wysłało kwot', () => {
    const pazdziernik = wyslane(undefined, { miesiac: '2026-10' });
    expect(kwoty(pazdziernik).uwaga).toBe('Biuro jeszcze nie wysłało kwot za listopad 2026.');
    expect(kwoty(pazdziernik, DZIS, '2026-10').uwaga).toBeNull();
    expect(kwoty(wyslane()).uwaga).toBeNull();
  });
});

describe('kwota zmieniona po zapłacie', () => {
  const poprzednia = { kwotaGr: 150_000, zaplaconoO: '2026-12-12T10:00:00Z' };
  it.each([
    ['w górę', 164_681, '146,81'],
    ['w dół', 120_050, '299,50'],
  ])('%s: nowa, poprzednia z datą i zdanie o biurze, bez różnicy; w sumie cała nowa', (_, nowaGr, roznica) => {
    const k = kwoty(wyslane([zus({ kwotaGr: nowaGr, poprzednia }), zdrowotna()]));
    const s = k.skladki[0]!;
    expect(s.kwotaGr).toBe(nowaGr);
    expect(s.zmiana?.poprzednia.replace(/\s/g, ' ')).toBe('Poprzednia: 1500,00 zł, zapłacona 12 grudnia 2026');
    expect(s.zmiana?.zdanie).toBe('Biuro zmieniło tę kwotę. O dopłatę albo zwrot zapytaj biuro.');
    expect(k.sumaGr).toBe(nowaGr + 49_835);
    // Kto dostanie dane przelewu, nie zapłaci całej nowej kwoty drugi raz bez pytania.
    const wiadomosc = wiadomoscPrzelewu(s);
    for (const zdanie of [s.zmiana!.poprzednia, s.zmiana!.zdanie, s.przelew]) expect(wiadomosc).toContain(zdanie);
    expect(wiadomoscPrzelewu(k.skladki[1]!)).not.toContain('Poprzednia');
    // Cała nowa kwota nie stoi pod „do zapłaty” ani „termin minął”, także po terminie.
    for (const dzis of [DZIS, '2026-12-28']) {
      const w = kwoty(wyslane([zus({ kwotaGr: nowaGr, poprzednia }), zdrowotna()]), dzis);
      expect([w.status, w.statusKolor, w.skladki[0]?.poTerminie, w.skladki[0]?.opis]).toEqual(['Zmieniona kwota, zapytaj biuro', 'ostrzezenie', false, 'Termin 21 grudnia']);
    }
    const tresc = JSON.stringify(k);
    expect(tresc).not.toContain(roznica);
    expect(tresc).not.toContain(String(Math.abs(nowaGr - poprzednia.kwotaGr)));
  });
});

describe('kwota poprawiona bez oznaczonej zapłaty (Z-139)', () => {
  const wczesniejsza = { kwotaGr: 112_274, wyslanoO: '2026-12-10T10:00:00Z', zaplaconoO: null };
  const zmieniona = (z: Partial<KwotaOdBiura> = {}) => zus({ kwotaGr: 122_274, wczesniejsza, ...z });
  const zdania = (z: Partial<KwotaOdBiura>) => {
    const { zmiana } = kwoty(wyslane([zmieniona(z)])).skladki[0]!;
    return zmiana && [zmiana.poprzednia, zmiana.zdanie].map((t) => t.replace(/\s/g, ' '));
  };

  it('wiersz i dane do przelewu mają obie kwoty; termin i „do zapłaty” zostają, bo zapłaty nikt nie oznaczył', () => {
    const k = kwoty(wyslane([zmieniona(), zdrowotna()]), '2026-12-28');
    expect([k.status, k.skladki[0]?.poTerminie, k.sumaGr]).toEqual(['Termin minął 21 grudnia', true, 122_274 + 49_835]);
    const wiadomosc = wiadomoscPrzelewu(k.skladki[0]!).replace(/\s/g, ' ');
    expect(wiadomosc).toContain('Biuro zmieniło tę kwotę z 1122,74 zł na 1222,74 zł. Jeśli z banku wyszedł już przelew za tę składkę, o dopłatę albo zwrot zapytaj biuro.');
    // Różnica to 100,00 zł.
    expect(JSON.stringify(k)).not.toMatch(/10000|100,00/);
  });

  it('po zapłaceniu nowej kwoty pyta już tylko o drugi przelew', () => {
    expect(zdania({ zaplaconoO: '2026-12-15T10:00:00Z' })?.[1]).toBe('Jeśli z banku wyszły dwa pełne przelewy, o zwrot zapytaj biuro.');
    // Wcześniej było 0 zł: drugiego przelewu być nie mogło.
    expect(zdania({ zaplaconoO: '2026-12-15T10:00:00Z', wczesniejsza: { ...wczesniejsza, kwotaGr: 0 } })).toBeNull();
  });

  it('obie kwoty oznaczone jako zapłacone, a obecną wysłano drugi raz: dzień zapłaty zamiast pytania o przelew', () => {
    expect(zdania({ zaplaconoO: '2026-12-15T10:00:00Z', wczesniejsza: { ...wczesniejsza, zaplaconoO: '2026-12-11T10:00:00Z' } })).toEqual([
      'Poprzednia: 1122,74 zł, zapłacona 11 grudnia 2026', 'Biuro zmieniło tę kwotę. O dopłatę albo zwrot zapytaj biuro.',
    ]);
  });

  it('zmiana na 0 zł mówi tylko o zwrocie', () => {
    expect(zdania({ kwotaGr: 0 })?.[1]).toBe('Jeśli z banku wyszedł już przelew za tę składkę, o zwrot zapytaj biuro.');
  });

  it('po zapłaconej kwocie biuro wysłało dwie następne: widać zapłaconą i zmianę ostatniej', () => {
    expect(zdania({ poprzednia: { kwotaGr: 100_000, zaplaconoO: '2026-12-08T10:00:00Z' } })).toEqual([
      'Poprzednia: 1000,00 zł, zapłacona 8 grudnia 2026', 'Biuro zmieniło tę kwotę z 1122,74 zł na 1222,74 zł. O dopłatę albo zwrot zapytaj biuro.',
    ]);
  });

  it('po odejściu biura ekran jest jak dotąd', () => {
    const poprzednia = { kwotaGr: 100_000, zaplaconoO: '2026-12-08T10:00:00Z' };
    const dawna = (z: Partial<KwotaOdBiura>) => kwoty({ biuro: null, wyslane: { ...DAWNE.wyslane!, pozycje: [zus({ poprzednia, ...z })] } });
    expect(dawna({ wczesniejsza })).toEqual(dawna({}));
  });
});

describe('wcześniejsze miesiące (Z-139)', () => {
  const zaplaconoO = '2026-12-14T10:00:00Z';
  const ZAPLACONE = [zus({ zaplaconoO }), zdrowotna({ zaplaconoO })];
  const m = (miesiac: string, termin: string, z: Partial<WczesniejszyMiesiac> = {}): WczesniejszyMiesiac => ({ miesiac, doZaplatyGr: 86_516, termin, zmiana: null, ...z });
  const TRZY = [m('2026-08', '2026-09-21'), m('2026-09', '2026-10-20', { zmiana: 'po_zaplacie' }), m('2026-10', '2026-12-31')];
  const pulpit = (w: KwotyMiesiaca) => nadchodzaceBiura(w) as Extract<ReturnType<typeof nadchodzaceBiura>, { rodzaj: 'terminy' }>;

  it('każdy ma swoją kwotę i swoje zdanie, w kolejności serwera; sumy z różnych miesięcy nie ma nigdzie', () => {
    const k = kwoty(wyslane(ZAPLACONE, { wczesniejsze: TRZY }));
    expect(k.wczesniejsze.map((w) => [w.tytul, w.kwotaGr, w.opis])).toEqual([
      ['Sierpień 2026', 86_516, 'Termin minął 21 września'],
      ['Wrzesień 2026', 86_516, 'Biuro zmieniło kwotę po zapłacie. O dopłatę albo zwrot zapytaj biuro.'],
      ['Październik 2026', 86_516, 'Termin 31 grudnia'],
    ]);
    expect([k.sumaGr, k.status]).toEqual([0, 'Składki za listopad 2026 zapłacone']);
    for (const suma of [2 * 86_516, 3 * 86_516]) expect(JSON.stringify([k, pulpit(k)])).not.toContain(String(suma));
    expect(kwoty(wyslane([zus({ kwotaGr: 0 })], { wczesniejsze: TRZY })).status).toBe('Bez składek do zapłaty za listopad 2026');
    // Coś do zapłaty w pokazanym miesiącu: napis jak bez wcześniejszych.
    expect(kwoty(wyslane(undefined, { wczesniejsze: TRZY })).status).toBe(kwoty(wyslane()).status);
  });

  it('Pulpit zaczyna od najstarszego i mówi, ile jeszcze czeka', () => {
    const p = pulpit(kwoty(wyslane(undefined, { wczesniejsze: TRZY })));
    expect(p.terminy.map((t) => [t.termin, t.pozycje.map((x) => [x.nazwa, x.miesiac])])).toEqual([
      ['2026-09-21', [['Składki za sierpień 2026', '2026-08']]],
      ['2026-12-21', [['Składki społeczne', undefined], ['Składka zdrowotna', undefined]]],
    ]);
    expect(p.zdanie).toBe('Czekają jeszcze 2 wcześniejsze miesiące z listy w „Ten miesiąc”. Podatek dochodowy i VAT policzy biuro.');
    expect(pulpit(kwoty(wyslane(undefined, { wczesniejsze: TRZY.slice(1) }))).zdanie).toContain('Czeka jeszcze 1 wcześniejszy miesiąc z listy');
  });

  it('jeden miesiąc i zapłacony pokazany: Pulpit mówi, za który miesiąc składki są zapłacone, a o zmianie po zapłacie każe czytać dalej', () => {
    const p = pulpit(kwoty(wyslane(ZAPLACONE, { wczesniejsze: [TRZY[1]!] })));
    expect(p.terminy).toEqual([{ termin: '2026-10-20', pozycje: [{ rodzaj: '2026-09', nazwa: 'Składki za wrzesień 2026, kwota zmieniona', kwotaGr: 86_516, miesiac: '2026-09' }] }]);
    expect(p.zdanie).toBe('Biuro zmieniło kwotę, którą oznaczono jako zapłaconą: szczegóły są w „Ten miesiąc”. Składki za listopad 2026 zapłacone. Podatek dochodowy i VAT policzy biuro.');
  });

  it('miesiąc poprawiony bez oznaczonej zapłaty mówi o zmianie obok terminu, w liście i na Pulpicie', () => {
    const k = kwoty(wyslane(ZAPLACONE, { wczesniejsze: [m('2026-10', '2026-11-20', { zmiana: 'bez_oznaczenia' })] }));
    expect(k.wczesniejsze[0]?.opis).toBe('Termin minął 20 listopada. Biuro zmieniło tę kwotę.');
    expect(pulpit(k)).toMatchObject({ terminy: [{ pozycje: [{ nazwa: 'Składki za październik 2026, kwota zmieniona' }] }], zdanie: expect.stringContaining('Biuro zmieniło wysłaną wcześniej kwotę') });
  });

  it('odpowiedź bez nowego pola i pusta lista dają ekran jak dotąd', () => {
    const bez = kwoty(wyslane(ZAPLACONE));
    expect([bez.wczesniejsze, bez.status]).toEqual([[], 'Składki zapłacone']);
    expect(kwoty(wyslane(ZAPLACONE, { wczesniejsze: [] }))).toEqual(bez);
    expect(kwoty(DAWNE).wczesniejsze).toEqual([]);
    expect(nadchodzaceBiura(bez)).toEqual({ rodzaj: 'zdanie', tytul: 'Składki zapłacone', opis: 'Podatek dochodowy i VAT policzy biuro.' });
  });

  it('nieudane pierwsze pytanie to błąd z ponowieniem, a po nieudanym odświeżeniu lista zostaje', () => {
    expect(widokKwot({ stan: 'blad', blad: 'Awaria.' }, null, undefined, DZIS)).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    const w = widokKwot(gotowe(wyslane(ZAPLACONE, { wczesniejsze: TRZY }), 'Awaria.'), null, undefined, DZIS);
    expect(w).toMatchObject({ rodzaj: 'kwoty', blad: 'Awaria.', wczesniejsze: [{}, {}, {}] });
  });

  it('termin mija dopiero dzień po nim', () => {
    const opis = (dzis: string) => kwoty(wyslane(ZAPLACONE, { wczesniejsze: [m('2026-10', '2026-12-31')] }), dzis).wczesniejsze[0]?.opis;
    expect([opis('2026-12-31'), opis('2027-01-01')]).toEqual(['Termin 31 grudnia', 'Termin minął 31 grudnia']);
  });

  it('otwarty i zapłacony wcześniejszy miesiąc mówi, który jest zapłacony: późniejszy może czekać', () => {
    expect(widokKwot(gotowe(wyslane()), gotowe(wyslane(ZAPLACONE, { miesiac: '2026-09' })), '2026-09', DZIS)).toMatchObject({ status: 'Składki za wrzesień 2026 zapłacone' });
  });

  it('wejście z Pulpitu: karta otwiera swój miesiąc, zwykłe wejście ostatni, a po zmianie firmy stare dotknięcie się nie liczy', () => {
    const karta = { miesiac: '2026-09', firma: 'A', klik: '1' };
    let o = miesiacPoLinku(null, {}, 'A');
    const wejdz = (link: Parameters<typeof miesiacPoLinku>[1], firma = 'A') => (o = miesiacPoLinku(o, link, firma)).miesiac;
    expect(wejdz(karta)).toBe('2026-09');
    // Karta bieżących kwot albo „Ten miesiąc” po karcie września, dwa razy.
    expect(wejdz({ firma: 'A', klik: '2' })).toBeUndefined();
    expect(wejdz({ firma: 'A', klik: '3' })).toBeUndefined();
    // Router po nowych parametrach przywraca stare: spóźnione dotknięcie września niczego nie zmienia.
    expect(wejdz(karta)).toBeUndefined();
    expect(wejdz({ ...karta, klik: '4' })).toBe('2026-09');
    // Miesiąc z menu zostaje przy ponownym rysowaniu i po powrocie bez parametrów (sam pasek zakładek).
    o = { ...o, miesiac: '2026-07' };
    expect(miesiacPoLinku(o, { ...karta, klik: '4' }, 'A')).toBe(o);
    expect(wejdz({})).toBe('2026-07');
    // Ta sama karta drugi raz otwiera znów swój miesiąc.
    expect(wejdz({ ...karta, klik: '5' })).toBe('2026-09');
    expect([wejdz({ ...karta, klik: '5' }, 'B'), wejdz({ ...karta, klik: '5' }, 'A')]).toEqual([undefined, undefined]);
    expect(Number(numerDotkniecia())).toBeLessThan(Number(numerDotkniecia()));
    // Zakładka otwarta pierwszy raz właśnie kartą.
    expect(miesiacPoLinku(null, karta, 'A').miesiac).toBe('2026-09');
  });

  it('miesiąc z listy otwiera się z jego własnej odpowiedzi', () => {
    const glowny = gotowe(wyslane(ZAPLACONE, { wczesniejsze: TRZY }));
    expect(miesiacDoDopytania(glowny.dane, '2026-09', DZIS)).toBe('2026-09');
    const w = widokKwot(glowny, gotowe(wyslane(undefined, { miesiac: '2026-09', wczesniejsze: TRZY.slice(0, 1) })), '2026-09', DZIS);
    expect(w).toMatchObject({ rodzaj: 'kwoty', miesiac: '2026-09', wczesniejsze: [{ miesiac: '2026-08' }] });
  });
});

describe('bez wysłanych kwot', () => {
  it('„czeka” nie daje żadnej liczby', () => {
    const w = widok(CZEKA);
    expect(w).toEqual({ rodzaj: 'czeka', biuro: 'Biuro Rachunkowe Testowe', miesiac: '2026-11', zdanie: 'Biuro jeszcze nie wysłało kwot za listopad 2026', dopisek: 'Kwoty i terminy pojawią się tutaj, gdy biuro je wyśle.', podatki: PODATKI, blad: undefined });
    expect(JSON.stringify(w)).not.toMatch(/Gr"|zł/);
  });

  it('starszy miesiąc, może sprzed współpracy: bez „jeszcze” i bez obietnicy', () => {
    const w = widokKwot(gotowe(wyslane()), gotowe({ ...CZEKA, miesiac: '2026-01' }), '2026-01', DZIS);
    expect(w).toMatchObject({ rodzaj: 'czeka', zdanie: 'Biuro nie wysłało kwot za styczeń 2026', dopisek: null });
  });

  it('spółka widzi zdanie serwera, a nie „jeszcze nie wysłało”', () => {
    expect(widok(SPOLKA)).toEqual({ rodzaj: 'spolka', biuro: 'Biuro Rachunkowe Testowe', zdanie: SPOLKA.zdanie, blad: undefined });
    expect(miesiacDoDopytania(SPOLKA, '2026-10', DZIS)).toBeNull();
  });
});

describe('własne wyliczenie tylko w firmie bez biura', () => {
  it('przed odpowiedzią ładowanie, a błąd odczytu to błąd, także przy starej odpowiedzi „bez biura”', () => {
    expect(widokKwot({ stan: 'ladowanie' }, null, undefined, DZIS)).toEqual({ rodzaj: 'ladowanie' });
    expect(widokKwot({ stan: 'blad', blad: 'Brak sieci.' }, null, undefined, DZIS)).toEqual({ rodzaj: 'blad', zdanie: 'Brak sieci.' });
    expect(widokKwot(gotowe(BEZ_BIURA, 'Brak sieci.'), null, undefined, DZIS)).toEqual({ rodzaj: 'blad', zdanie: 'Brak sieci.' });
    expect(widok(BEZ_BIURA)).toEqual({ rodzaj: 'bez-biura' });
  });

  it('zapamiętane „bez biura” i kwoty dawnego biura czekają na nową odpowiedź, także przy starym błędzie', () => {
    for (const d of [BEZ_BIURA, DAWNE]) {
      expect(widokKwot(zapamietane(d), null, undefined, DZIS)).toEqual({ rodzaj: 'ladowanie' });
      expect(widokKwot(zapamietane(d, 'Awaria.'), null, undefined, DZIS)).toEqual({ rodzaj: 'ladowanie' });
    }
    // Miesiąc świeży, ale ostatni odczyt jeszcze nie.
    expect(widokKwot(zapamietane(DAWNE), gotowe(BEZ_BIURA), '2026-12', DZIS)).toEqual({ rodzaj: 'ladowanie' });
    // Kwoty obecnego biura widać od razu: to nie jest własne wyliczenie.
    expect(widokKwot(zapamietane(wyslane()), null, undefined, DZIS)).toMatchObject({ rodzaj: 'kwoty', sumaGr: 214_516 });
  });

  it('stara odpowiedź „bez biura” za inny miesiąc nie włącza własnego wyliczenia, gdy biuro już jest', () => {
    expect(widokKwot(gotowe(wyslane()), zapamietane(BEZ_BIURA), '2026-10', DZIS)).toEqual({ rodzaj: 'ladowanie' });
    // Obie świeże, a sprzeczne: ponowienie zamiast wiecznego ładowania.
    expect(widokKwot(gotowe(wyslane()), gotowe(BEZ_BIURA), '2026-10', DZIS)).toMatchObject({ rodzaj: 'blad' });
  });

  it('nieudane odświeżenie zostawia kwoty biura i mówi o tym', () => {
    const w = widokKwot(gotowe(wyslane(), 'Brak sieci.'), null, undefined, DZIS);
    expect(w).toMatchObject({ rodzaj: 'kwoty', sumaGr: 214_516, blad: 'Brak sieci.' });
    // Błąd odczytu innego miesiąca nie dotyczy świeżych kwot tego miesiąca.
    const pazdziernik = widokKwot(gotowe(wyslane(), 'Brak sieci.'), gotowe(wyslane(undefined, { miesiac: '2026-10' })), '2026-10', DZIS);
    expect(pazdziernik).toMatchObject({ rodzaj: 'kwoty', miesiac: '2026-10', blad: undefined });
  });

  it('inny miesiąc: do odpowiedzi ładowanie, przy błędzie błąd, nigdy kwoty innego miesiąca', () => {
    const glowny = gotowe(wyslane());
    expect(miesiacDoDopytania(glowny.dane, '2026-10', DZIS)).toBe('2026-10');
    expect(miesiacDoDopytania(glowny.dane, '2026-11', DZIS)).toBeNull();
    expect(widokKwot(glowny, { stan: 'ladowanie' }, '2026-10', DZIS)).toEqual({ rodzaj: 'ladowanie' });
    expect(widokKwot(glowny, { stan: 'blad', blad: 'Awaria.' }, '2026-10', DZIS)).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    expect(widokKwot(glowny, gotowe({ ...CZEKA, miesiac: '2026-10' }), '2026-10', DZIS)).toMatchObject({ rodzaj: 'czeka', miesiac: '2026-10' });
  });
});

describe('firma, której biuro już nie ma', () => {
  it('miesiąc z wysłanymi kwotami: kwoty, terminy i dzień zapłaty bez przycisku', () => {
    const k = kwoty(DAWNE);
    expect(k.skladki.map((s) => [s.kwotaGr, s.termin, s.zaplacono])).toEqual([[164_681, '2026-12-21', '2026-12-14'], [49_835, '2026-12-21', null]]);
    expect([k.mozeOznaczyc, k.dawne, k.sumaGr]).toEqual([false, true, 49_835]);
    expect(k.zatwierdzenie).toBe('Kwoty zatwierdziło biuro, które wcześniej prowadziło firmę, 10 grudnia 2026.');
    // Nie ma już biura, które można by zapytać.
    const zmieniona: FirmaBezBiura = { biuro: null, wyslane: { ...DAWNE.wyslane!, pozycje: [zus({ poprzednia: { kwotaGr: 1, zaplaconoO: '2026-12-12T10:00:00Z' } })] } };
    expect(kwoty(zmieniona).skladki[0]?.zmiana?.zdanie).not.toContain('zapytaj');
  });

  it('pozostałe miesiące jak bez biura, po sprawdzeniu właśnie tego miesiąca', () => {
    expect(miesiacDoDopytania(DAWNE, '2026-12', DZIS)).toBe('2026-12');
    // W lutym domyślny jest styczeń, a ostatnie wysłane kwoty są za listopad.
    expect(miesiacDoDopytania(DAWNE, undefined, '2027-02-03')).toBe('2027-01');
    expect(widokKwot(gotowe(DAWNE), { stan: 'ladowanie' }, '2026-12', DZIS)).toEqual({ rodzaj: 'ladowanie' });
    expect(widokKwot(gotowe(DAWNE), { stan: 'blad', blad: 'Awaria.' }, '2026-12', DZIS)).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    expect(widokKwot(gotowe(DAWNE), gotowe(BEZ_BIURA), '2026-12', DZIS)).toEqual({ rodzaj: 'bez-biura' });
    // Firma, której żadne biuro nic nie wysłało, nie płaci drugim pytaniem.
    expect(miesiacDoDopytania(BEZ_BIURA, '2026-10', DZIS)).toBeNull();
  });
});

describe('VAT', () => {
  it('otwiera się tylko, gdy ostatni odczyt mówi, że firma nie ma biura', () => {
    expect(drogaVat({ stan: 'ladowanie' })).toEqual({ rodzaj: 'ladowanie' });
    // Zapamiętane biuro mogło w tym czasie odejść.
    expect(drogaVat(zapamietane(wyslane()))).toEqual({ rodzaj: 'ladowanie' });
    for (const d of [wyslane(), CZEKA, SPOLKA]) expect(drogaVat(gotowe(d))).toEqual({ rodzaj: 'ten-miesiac' });
    expect(drogaVat({ stan: 'blad', blad: 'Awaria.', swiezy: true })).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    expect(drogaVat(gotowe(BEZ_BIURA, 'Awaria.'))).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    for (const d of [BEZ_BIURA, DAWNE]) {
      expect(drogaVat(gotowe(d))).toEqual({ rodzaj: 'vat' });
      // „Bez biura” zapamiętane z poprzedniego ekranu: biuro mogło dojść od tego czasu.
      expect(drogaVat(zapamietane(d))).toEqual({ rodzaj: 'ladowanie' });
    }
  });
});

describe('wejście do VAT na liście', () => {
  it('firma z biurem go nie ma; po odejściu biura miesiąc z jego składkami ma VAT jak firma bez biura, bez kwoty VAT od biura', () => {
    for (const d of [wyslane(), CZEKA, SPOLKA]) expect(wejscieVat(widok(d), true)).toBe(false);
    const dawny = kwoty(DAWNE);
    expect(dawny.podatki).toEqual([]);
    expect([wejscieVat(dawny, true), wejscieVat(dawny, false)]).toEqual([true, false]);
    expect(drogaVat(gotowe(DAWNE))).toEqual({ rodzaj: 'vat' });
  });

  it('błąd odczytu biura nie otwiera ani wejścia, ani własnego wyliczenia', () => {
    const blad = widokKwot({ stan: 'blad', blad: 'Awaria.', swiezy: true }, null, undefined, DZIS);
    expect(blad).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    expect(wejscieVat(blad, true)).toBe(false);
  });
});

describe('arkusz przelewu i zapłata', () => {
  it.each([
    ['niezapłacona', {}, true, 'oznacz'],
    ['zapłacona', { zaplaconoO: '2026-12-14T10:00:00Z' }, true, 'cofnij'],
    ['0 zł', { kwotaGr: 0 }, true, null],
    ['zapłacone 0 zł', { kwotaGr: 0, zaplaconoO: '2026-12-14T10:00:00Z' }, true, 'cofnij'],
    ['niezapłacona, pracownik biura', {}, false, null],
    ['zapłacona, pracownik biura', { zaplaconoO: '2026-12-14T10:00:00Z' }, false, null],
  ])('przycisk: %s', (_, z, mozeOznaczycZaplate, przycisk) => {
    const k = kwoty(wyslane([zus(z)], { mozeOznaczycZaplate }));
    expect(przyciskZaplaty(k, k.skladki[0]!)).toBe(przycisk);
  });

  it('bierze kwotę, termin i rachunek z tej samej odpowiedzi; pozycji spoza kwot biura nie ma', () => {
    expect(skladkaZWidoku(widok(wyslane()), 'zdrowotna')).toMatchObject({ id: 'zdr-1', kwotaGr: 49_835, termin: '2026-12-21', przelew: PRZELEW });
    for (const id of ['vat', 'pit', 'ryczalt', 'podatek_dochodowy', undefined]) expect(skladkaZWidoku(widok(wyslane()), id)).toBeNull();
    for (const d of [CZEKA, SPOLKA, BEZ_BIURA]) expect(skladkaZWidoku(widok(d), 'zdrowotna')).toBeNull();
  });

  it('wyłączony moduł księgowości: te same kwoty, terminy i prawo zapłaty, inne tylko zdanie o rachunku', () => {
    // Trasa oddaje wtedy samo wskazanie PUE ZUS (`RACHUNEK_BEZ_MODULU`); kwoty mają własną flagę.
    const przelew = 'Numer rachunku składkowego jest w PUE ZUS.';
    const bez = kwoty(wyslane([zus({ przelew }), zdrowotna({ przelew })]));
    const z = kwoty(wyslane());
    expect(bez).toEqual({ ...z, skladki: z.skladki.map((s) => ({ ...s, przelew })) });
    expect([bez.sumaGr, bez.mozeOznaczyc, bez.bezPrzycisku]).toEqual([214_516, true, null]);
  });

  it('osoba bez prawa zapisu, także pracownik biura we własnej firmie, widzi kwoty i powód zamiast przycisku', () => {
    const k = kwoty(wyslane(undefined, { mozeOznaczycZaplate: false }));
    expect([k.sumaGr, k.mozeOznaczyc, k.bezPrzycisku]).toEqual([214_516, false, 'Zapłatę oznacza właściciel albo administrator firmy, a nie pracownik jej biura.']);
    expect(kwoty(wyslane()).bezPrzycisku).toBeNull();
  });

  it('odmowa zostawia stan i zdanie serwera, a 404 i 409 wczytują kwoty od nowa', () => {
    expect(poOdmowieZaplaty({ status: 403, komunikat: 'Zapłatę oznacza właściciel.' })).toEqual({ zdanie: 'Zapłatę oznacza właściciel.', odNowa: false });
    expect(poOdmowieZaplaty({ status: 0, komunikat: 'Brak sieci.' })).toEqual({ zdanie: 'Brak sieci.', odNowa: false });
    for (const status of [404, 409]) {
      const o = poOdmowieZaplaty({ status, komunikat: 'Odśwież „Ten miesiąc”.' });
      expect(o.odNowa).toBe(true);
      expect(o.zdanie).toContain('nieaktualne');
    }
  });

  it('udany zapis widać od razu: suma i dzień zapłaty zmienia tylko ta kwota', () => {
    const po = kwoty(zeZmienionaZaplata(wyslane(), 'zus-1', '2026-12-15T08:00:00Z'));
    expect([po.sumaGr, po.zaplacono, po.skladki.map((s) => s.zaplacono)]).toEqual([49_835, 'Zapłacono 1 z 2', ['2026-12-15', null]]);
    expect(zeZmienionaZaplata(zeZmienionaZaplata(wyslane(), 'zus-1', '2026-12-15T08:00:00Z'), 'zus-1', null)).toEqual(wyslane());
    for (const d of [CZEKA, SPOLKA, DAWNE]) expect(zeZmienionaZaplata(d, 'zus-1', null)).toBe(d);
  });
});

describe('„Nadchodzące” na Pulpicie', () => {
  const pulpit = (d: KwotyBiuraOdpowiedz) => {
    const w = widok(d);
    if (w.rodzaj === 'ladowanie' || w.rodzaj === 'blad' || w.rodzaj === 'bez-biura') throw new Error(w.rodzaj);
    return nadchodzaceBiura(w);
  };

  it('te same niezapłacone kwoty co w „Ten miesiąc”, po terminie', () => {
    const w = kwoty(wyslane([zus({ termin: '2026-12-22' }), zdrowotna()]));
    const p = pulpit(wyslane([zus({ termin: '2026-12-22' }), zdrowotna()]));
    expect(p).toEqual({
      rodzaj: 'terminy',
      terminy: [
        { termin: '2026-12-21', pozycje: [{ rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna', kwotaGr: 49_835 }] },
        { termin: '2026-12-22', pozycje: [{ rodzaj: 'zus_spoleczne', nazwa: 'Składki społeczne', kwotaGr: 164_681 }] },
      ],
      zdanie: 'Podatek dochodowy i VAT policzy biuro.',
    });
    expect(w.sumaGr).toBe(49_835 + 164_681);
  });

  it('brak wysłanych kwot to zdanie, a po zapłacie składek zostaje zdanie o podatkach', () => {
    const zaplaconoO = '2026-12-14T10:00:00Z';
    expect(pulpit(CZEKA)).toEqual({ rodzaj: 'zdanie', tytul: 'Biuro jeszcze nie wysłało kwot za listopad 2026', opis: 'Biuro Rachunkowe Testowe' });
    expect(pulpit(SPOLKA)).toEqual({ rodzaj: 'zdanie', tytul: 'Kwoty i terminy podaje Twoje biuro', opis: SPOLKA.zdanie });
    expect(pulpit(wyslane([zus({ zaplaconoO }), zdrowotna({ zaplaconoO })]))).toEqual({ rodzaj: 'zdanie', tytul: 'Składki zapłacone', opis: 'Podatek dochodowy i VAT policzy biuro.' });
    expect(pulpit(wyslane([zus({ kwotaGr: 0 })]))).toEqual({ rodzaj: 'zdanie', tytul: 'Bez składek do zapłaty', opis: 'Podatek dochodowy i VAT policzy biuro.' });
    // Październik zapłacony, a listopada biuro jeszcze nie wysłało: pusta sekcja znaczyłaby „nic do zapłaty”.
    for (const s of [zus({ zaplaconoO }), zus({ kwotaGr: 0 })]) {
      expect(pulpit(wyslane([s], { miesiac: '2026-10' }))).toEqual({
        rodzaj: 'zdanie',
        tytul: 'Biuro jeszcze nie wysłało kwot za listopad 2026',
        opis: 'Z ostatnich wysłanych składek nie zostało nic do zapłaty.',
      });
    }
  });

  it('po odejściu biura mówi, że kwoty nie obejmują podatków, także gdy składki są zapłacone', () => {
    const uwaga = 'To same składki, bez podatku dochodowego i VAT.';
    expect(kwoty(DAWNE).uwaga).toBe(uwaga);
    expect(pulpit(DAWNE)).toMatchObject({ rodzaj: 'terminy', zdanie: uwaga });
    const zaplacone: FirmaBezBiura = { biuro: null, wyslane: { ...DAWNE.wyslane!, pozycje: [zus({ zaplaconoO: '2026-12-14T10:00:00Z' })] } };
    expect(pulpit(zaplacone)).toEqual({ rodzaj: 'zdanie', tytul: 'Składki zapłacone', opis: uwaga });
  });

  it('kwota zmieniona po zapłacie: Pulpit mówi o zmianie, żeby nikt nie zapłacił drugi raz całości', () => {
    const zmieniona = zus({ kwotaGr: 120_050, poprzednia: { kwotaGr: 150_000, zaplaconoO: '2026-12-12T10:00:00Z' } });
    expect(pulpit(wyslane([zmieniona]))).toMatchObject({ rodzaj: 'terminy', terminy: [{ pozycje: [{ nazwa: 'Składki społeczne, kwota zmieniona' }] }], zdanie: expect.stringContaining('Biuro zmieniło kwotę, którą oznaczono jako zapłaconą') });
    expect(pulpit(wyslane())).toMatchObject({ zdanie: 'Podatek dochodowy i VAT policzy biuro.' });
  });
});

describe('miesiące', () => {
  it('lista zaczyna się w tym samym miesiącu co w API strony', () => {
    const strona = readFileSync(join(__dirname, '../../lib/api/mobile/ksiegowosc-vat.ts'), 'utf8');
    expect(strona).toContain(`const PIERWSZY_MIESIAC = '${miesiaceKwot('2026-05-01').at(-1)}';`);
  });

  it('ścieżka, poprzedni miesiąc i lista jak w „Ten miesiąc”', () => {
    expect([sciezkaKwot(), sciezkaKwot('2026-10')]).toEqual(['biuro/kwoty', 'biuro/kwoty?miesiac=2026-10']);
    expect([poprzedniMiesiac('2027-01-05'), poprzedniMiesiac(DZIS)]).toEqual(['2026-12', '2026-11']);
    expect(miesiaceKwot('2026-03-01')).toEqual(['2026-03', '2026-02', '2026-01']);
    expect(miesiaceKwot('2027-06-01')).toHaveLength(12);
  });
});
