/**
 * „Do zapłaty” z kwotami od biura w aplikacji (Z-036): decyzje ekranu z odpowiedzi
 * `GET /biuro/kwoty`. Ekrany są w osobnym workspace, więc to, czego używają, sprawdza
 * odczyt źródła. Przed zmianą firma z biurem widziała tu własne wyliczenie aplikacji.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { FirmaBezBiura, KwotaOdBiura, KwotyBiuraCzekaja, KwotyBiuraOdpowiedz, KwotyBiuraSpolki, KwotyBiuraWyslane, PodatekPoliczyBiuro } from '../../mobile/src/lib/api/kontrakt-kwoty-biura';
import {
  drogaVat,
  miesiacDoDopytania,
  miesiaceKwot,
  nadchodzaceBiura,
  nazwaZBiurem,
  poOdmowieZaplaty,
  poprzedniMiesiac,
  sciezkaKwot,
  skladkaZWidoku,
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

const gotowe = (dane: KwotyBiuraOdpowiedz, blad?: string) => ({ stan: 'gotowe' as const, dane, blad });
const widok = (d: KwotyBiuraOdpowiedz, dzis = DZIS, wybrany?: string) => widokKwot(gotowe(d), null, wybrany, dzis);

function kwoty(d: KwotyBiuraOdpowiedz, dzis = DZIS, wybrany?: string): KwotyMiesiaca {
  const w = widok(d, dzis, wybrany);
  if (w.rodzaj !== 'kwoty') throw new Error(`oczekiwane kwoty, jest ${w.rodzaj}`);
  return w;
}

const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');
const INDEX = plik('app/(zakladki)/ksiegowosc/index.tsx');
const PRZELEW_EKRAN = plik('app/(zakladki)/ksiegowosc/przelew.tsx');
const VAT_EKRAN = plik('app/(zakladki)/ksiegowosc/vat.tsx');
const KOMPONENT = plik('komponenty/kwoty-biura.tsx');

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
    expect([po.status, po.statusKolor, po.skladki[0]?.opis]).toEqual(['Do zapłaty, termin minął 21 grudnia', 'ostrzezenie', 'Termin minął 21 grudnia']);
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
    const inne = kwoty(wyslane(undefined, { zatwierdzono: { o: '2026-12-10T09:00:00Z', przezObecneBiuro: false } })).zatwierdzenie;
    expect(inne).toBe('Kwoty zatwierdziło poprzednie biuro firmy, 10 grudnia 2026.');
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
    const tresc = JSON.stringify(k);
    expect(tresc).not.toContain(roznica);
    expect(tresc).not.toContain(String(Math.abs(nowaGr - poprzednia.kwotaGr)));
  });

  it('wiersz i arkusz rysują obie kwoty', () => {
    expect(KOMPONENT.match(/<ZmianaKwoty /g)).toHaveLength(2);
    expect(KOMPONENT).toMatch(/\{zmiana\.poprzednia\}[\s\S]*\{zmiana\.zdanie\}/);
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

  it('nieudane odświeżenie zostawia kwoty biura i mówi o tym', () => {
    const w = widokKwot(gotowe(wyslane(), 'Brak sieci.'), null, undefined, DZIS);
    expect(w).toMatchObject({ rodzaj: 'kwoty', sumaGr: 214_516, blad: 'Brak sieci.' });
  });

  it('inny miesiąc: do odpowiedzi ładowanie, przy błędzie błąd, nigdy kwoty innego miesiąca', () => {
    const glowny = gotowe(wyslane());
    expect(miesiacDoDopytania(glowny.dane, '2026-10', DZIS)).toBe('2026-10');
    expect(miesiacDoDopytania(glowny.dane, '2026-11', DZIS)).toBeNull();
    expect(widokKwot(glowny, { stan: 'ladowanie' }, '2026-10', DZIS)).toEqual({ rodzaj: 'ladowanie' });
    expect(widokKwot(glowny, { stan: 'blad', blad: 'Awaria.' }, '2026-10', DZIS)).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    expect(widokKwot(glowny, gotowe({ ...CZEKA, miesiac: '2026-10' }), '2026-10', DZIS)).toMatchObject({ rodzaj: 'czeka', miesiac: '2026-10' });
  });

  it('ekrany wchodzą do własnego wyliczenia jedną drogą, a nagłówki mówią „nie pokazujemy”', () => {
    expect(INDEX).toContain("if (widok.rodzaj === 'bez-biura') return <EkranKsiegowosciZBazy ");
    expect(INDEX.match(/<EkranKsiegowosciZBazy /g)).toHaveLength(1);
    expect(PRZELEW_EKRAN).toContain("if (widok.rodzaj === 'bez-biura') return <EkranPrzelewuZBazy ");
    expect(PRZELEW_EKRAN.match(/<EkranPrzelewuZBazy /g)).toHaveLength(1);
    expect(INDEX).toContain("? 'Kwot nie pokazujemy'");
    expect(INDEX).toContain('naglowek={`Kwot za ${nazwaMiesiaca(d.miesiac)} nie pokazujemy`}');
    expect(INDEX).not.toMatch(/Kwot.*nie liczymy/);
    // Ekran biura nie zna własnego wyliczenia.
    expect(KOMPONENT).not.toMatch(/useTenMiesiac|ksiegowosc\/zatwierdz|nadwyzka/i);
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
    for (const d of [wyslane(), CZEKA, SPOLKA]) expect(drogaVat(gotowe(d))).toEqual({ rodzaj: 'ten-miesiac' });
    expect(drogaVat({ stan: 'blad', blad: 'Awaria.', swiezy: true })).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    expect(drogaVat({ ...gotowe(BEZ_BIURA, 'Awaria.'), swiezy: true })).toEqual({ rodzaj: 'blad', zdanie: 'Awaria.' });
    for (const d of [BEZ_BIURA, DAWNE]) {
      expect(drogaVat({ ...gotowe(d), swiezy: true })).toEqual({ rodzaj: 'vat' });
      // „Bez biura” zapamiętane z poprzedniego ekranu: biuro mogło dojść od tego czasu.
      expect(drogaVat({ ...gotowe(d), swiezy: false })).toEqual({ rodzaj: 'ladowanie' });
    }
  });

  it('o GET /ksiegowosc/vat pyta tylko ekran za tą bramką, a lista firmy z biurem nie ma wejścia', () => {
    expect(VAT_EKRAN).toContain("if (droga.rodzaj === 'vat') return <EkranVatZBazy ");
    expect(VAT_EKRAN.match(/<EkranVatZBazy /g)).toHaveLength(1);
    const bramka = VAT_EKRAN.slice(VAT_EKRAN.indexOf('function VatKonta'), VAT_EKRAN.indexOf('function EkranVatZBazy'));
    expect(bramka).toContain("dismissTo('/ksiegowosc')");
    expect(bramka).not.toContain('useOdczyt');
    expect(KOMPONENT.match(/\/ksiegowosc\/vat/g)).toHaveLength(1);
    expect(KOMPONENT).toMatch(/\{vat \? \(\s*<Wiersz[^>]*VAT i JPK_V7M/);
    expect(KOMPONENT).toContain("vat={widok.rodzaj === 'kwoty' && widok.dawne}");
  });
});

describe('arkusz przelewu i zapłata', () => {
  it('bierze kwotę, termin i rachunek z tej samej odpowiedzi; pozycji spoza kwot biura nie ma', () => {
    expect(skladkaZWidoku(widok(wyslane()), 'zdrowotna')).toMatchObject({ id: 'zdr-1', kwotaGr: 49_835, termin: '2026-12-21', przelew: PRZELEW });
    for (const id of ['vat', 'pit', 'ryczalt', 'podatek_dochodowy', undefined]) expect(skladkaZWidoku(widok(wyslane()), id)).toBeNull();
    for (const d of [CZEKA, SPOLKA, BEZ_BIURA]) expect(skladkaZWidoku(widok(d), 'zdrowotna')).toBeNull();
  });

  it('osoba bez prawa zapisu, także pracownik biura we własnej firmie, widzi kwoty i powód zamiast przycisku', () => {
    const k = kwoty(wyslane(undefined, { mozeOznaczycZaplate: false }));
    expect([k.sumaGr, k.mozeOznaczyc, k.bezPrzycisku]).toEqual([214_516, false, 'Zapłatę oznacza właściciel albo administrator firmy, a nie pracownik jej biura.']);
    expect(kwoty(wyslane()).bezPrzycisku).toBeNull();
    expect(KOMPONENT).toContain('const przycisk = widok.mozeOznaczyc && ');
    expect(KOMPONENT).toMatch(/\{przycisk \? \(\s*<PrzyciskGlowny/);
  });

  it('odmowa zostawia stan i zdanie serwera, a 404 i 409 wczytują kwoty od nowa', () => {
    expect(poOdmowieZaplaty({ status: 403, komunikat: 'Zapłatę oznacza właściciel.' })).toEqual({ zdanie: 'Zapłatę oznacza właściciel.', odNowa: false });
    expect(poOdmowieZaplaty({ status: 0, komunikat: 'Brak sieci.' })).toEqual({ zdanie: 'Brak sieci.', odNowa: false });
    for (const status of [404, 409]) {
      const o = poOdmowieZaplaty({ status, komunikat: 'Odśwież „Ten miesiąc”.' });
      expect(o.odNowa).toBe(true);
      expect(o.zdanie).toContain('nieaktualne');
    }
    // Zapis w magazynie tylko po zgodzie serwera; po odmowie bez nowych kwot starej nie da się udostępnić.
    expect(KOMPONENT.match(/zapiszZaplateKwoty\(/g)).toHaveLength(1);
    expect(KOMPONENT).toMatch(/if \(w\.ok\) \{\s*if \(magazyn\) zapiszZaplateKwoty\(/);
    expect(KOMPONENT).toMatch(/if \(odmowa\.odNowa\) \{\s*setNieaktualne\(true\);\s*if \(magazyn\) oznaczKwotyNieaktualne\([^)]*\);\s*await odswiez\(\);/);
    expect(KOMPONENT).toContain('if (nieaktualne && widok.blad) {');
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

  it('brak wysłanych kwot to zdanie, a po zapłacie sekcji nie ma', () => {
    const zaplaconoO = '2026-12-14T10:00:00Z';
    expect(pulpit(CZEKA)).toEqual({ rodzaj: 'zdanie', tytul: 'Biuro jeszcze nie wysłało kwot za listopad 2026', opis: 'Biuro Rachunkowe Testowe' });
    expect(pulpit(SPOLKA)).toEqual({ rodzaj: 'zdanie', tytul: 'Kwoty i terminy podaje Twoje biuro', opis: SPOLKA.zdanie });
    expect(pulpit(wyslane([zus({ zaplaconoO }), zdrowotna({ zaplaconoO })]))).toEqual({ rodzaj: 'pusto' });
    // Październik zapłacony, a listopada biuro jeszcze nie wysłało: pusta sekcja znaczyłaby „nic do zapłaty”.
    for (const s of [zus({ zaplaconoO }), zus({ kwotaGr: 0 })]) {
      expect(pulpit(wyslane([s], { miesiac: '2026-10' }))).toEqual({
        rodzaj: 'zdanie',
        tytul: 'Biuro jeszcze nie wysłało kwot za listopad 2026',
        opis: 'Z ostatnich wysłanych kwot nie zostało nic do zapłaty.',
      });
    }
  });
});

describe('odświeżanie', () => {
  it('Pulpit: kwoty biura przed własnymi terminami, z tego samego odczytu', () => {
    const pulpit = plik('komponenty/pulpit-konta.tsx');
    expect(pulpit).toMatch(/kwotyBiura\.widok\.rodzaj !== 'bez-biura' \? \(\s*<NadchodzaceOdBiura /);
    expect(pulpit.match(/kwotyBiura\.odswiez\(\)/g)).toHaveLength(2);
    expect(plik('stan/kwoty-biura.tsx').match(/sciezkaKwot\(\)\)/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('zakładka pyta o biuro po powrocie i przy pociągnięciu w dół, także na własnym wyliczeniu', () => {
    expect(INDEX).toContain('useSwiezyPoPowrocie(() => void odswiez(), dane.bezSieci);');
    expect(INDEX).toContain('Promise.all([ten.odswiez(), odswiezBiuro()])');
  });

  it('arkusz z linku przy zimnym starcie zapamiętuje firmę, gdy ją pozna', () => {
    expect(KOMPONENT).toContain('if (firmaEkranu === null && konto.firma) setFirmaEkranu(konto.firma.id);');
  });
});

describe('miesiące', () => {
  it('ścieżka, poprzedni miesiąc i lista jak w „Ten miesiąc”', () => {
    expect([sciezkaKwot(), sciezkaKwot('2026-10')]).toEqual(['biuro/kwoty', 'biuro/kwoty?miesiac=2026-10']);
    expect([poprzedniMiesiac('2027-01-05'), poprzedniMiesiac(DZIS)]).toEqual(['2026-12', '2026-11']);
    expect(miesiaceKwot('2026-03-01')).toEqual(['2026-03', '2026-02', '2026-01']);
    expect(miesiaceKwot('2027-06-01')).toHaveLength(12);
  });
});
