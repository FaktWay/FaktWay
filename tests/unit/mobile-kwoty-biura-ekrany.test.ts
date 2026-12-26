/**
 * Podłączenie ekranów „Do zapłaty” z kwotami od biura (Z-036). Aplikacja jest w osobnym
 * workspace i test strony jej nie narysuje, więc sprawdza źródło; same decyzje sprawdza
 * `mobile-kwoty-biura.test.ts`, a wygląd zrzuty w `docs/mobile/zrzuty/z-036/`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { kluczOdczytu, numerOdpowiedzi, oznaczNieaktualne, pobierzOdczyt, wpiszOdczyt, wpisOdczytu, zmienOdczyt } from '../../mobile/src/lib/odczyty';

const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');
const INDEX = plik('app/(zakladki)/ksiegowosc/index.tsx');
const PRZELEW_EKRAN = plik('app/(zakladki)/ksiegowosc/przelew.tsx');
const VAT_EKRAN = plik('app/(zakladki)/ksiegowosc/vat.tsx');
const KOMPONENT = plik('komponenty/kwoty-biura.tsx');

describe('kwota zmieniona po zapłacie', () => {
  it('wiersz i arkusz rysują obie kwoty', () => {
    expect(KOMPONENT.match(/<ZmianaKwoty /g)).toHaveLength(2);
    expect(KOMPONENT).toMatch(/\{zmiana\.poprzednia\}[\s\S]*\{zmiana\.zdanie\}/);
  });
});

describe('wcześniejsze miesiące (Z-139)', () => {
  it('„Ten miesiąc” rysuje je pod kwotami, a dotknięcie otwiera tamten miesiąc', () => {
    const lista = KOMPONENT.indexOf('<Sekcja naglowek="Wcześniejsze miesiące">');
    expect(lista).toBeGreaterThan(KOMPONENT.indexOf('naglowek="Do zapłaty"'));
    expect(KOMPONENT.slice(lista, lista + 900)).toMatch(/naPoczatek\(\);\s*onMiesiac\(m\.miesiac\);/);
  });

  it('każde dotknięcie w „Nadchodzących” niesie firmę i `klik`, a miesiąc wybiera `miesiacPoLinku`', () => {
    expect(KOMPONENT).toContain("params: { ...(miesiac && { miesiac }), firma, klik: numerDotkniecia() }");
    // „Nadchodzące” nie ma innej drogi do zakładki niż ta z `klik`.
    expect(KOMPONENT.match(/pathname: '\/ksiegowosc'/g)).toHaveLength(1);
    expect(KOMPONENT).not.toContain("push('/ksiegowosc')");
    expect(plik('komponenty/pulpit-konta.tsx')).toContain('firma={konto.firma?.id}');
    expect(INDEX).toContain('const otwarty = miesiacPoLinku(zapisany, link, firma);');
    expect(plik('komponenty/karty-terminow.tsx')).toContain('onPress={() => onPress(p.klucz)}');
  });
});

describe('własne wyliczenie', () => {
  it('ekrany wchodzą do własnego wyliczenia jedną drogą, a nagłówki mówią „nie pokazujemy”', () => {
    expect(INDEX).toContain("if (widok.rodzaj === 'bez-biura') return <EkranKsiegowosciZBazy ");
    expect(INDEX.match(/<EkranKsiegowosciZBazy /g)).toHaveLength(1);
    expect(PRZELEW_EKRAN).toContain("if (widok.rodzaj === 'bez-biura') return <EkranPrzelewuZBazy ");
    expect(PRZELEW_EKRAN.match(/<EkranPrzelewuZBazy /g)).toHaveLength(1);
    expect(INDEX).toContain("? 'Kwot nie pokazujemy'");
    expect(INDEX).toContain('naglowek={`Kwot za ${nazwaMiesiaca(d.miesiac)} nie pokazujemy`}');
    expect(INDEX).not.toMatch(/Kwot.*nie liczymy/);
    // Wpisana nadwyżka VAT jest nad bramką, więc nie ginie, gdy odczyt biura raz się nie uda.
    expect(INDEX.indexOf('const [nadwyzka, setNadwyzka]')).toBeLessThan(INDEX.indexOf('function EkranKsiegowosciZBazy'));
    // Ekran biura nie zna własnego wyliczenia.
    expect(KOMPONENT).not.toMatch(/useTenMiesiac|ksiegowosc\/zatwierdz|nadwyzka/i);
  });
});

describe('VAT', () => {
  it('o GET /ksiegowosc/vat pyta tylko ekran za tą bramką, a lista firmy z biurem nie ma wejścia', () => {
    expect(VAT_EKRAN).toContain("if (droga.rodzaj === 'vat') return <EkranVatZBazy ");
    expect(VAT_EKRAN.match(/<EkranVatZBazy /g)).toHaveLength(1);
    const bramka = VAT_EKRAN.slice(VAT_EKRAN.indexOf('function VatKonta'), VAT_EKRAN.indexOf('function EkranVatZBazy'));
    expect(bramka).toContain("dismissTo('/ksiegowosc')");
    expect(bramka).not.toContain('useOdczyt');
    expect(KOMPONENT.match(/\/ksiegowosc\/vat/g)).toHaveLength(1);
    expect(KOMPONENT).toMatch(/\{vat \? \(\s*<Wiersz[^>]*VAT i JPK_V7M/);
    expect(KOMPONENT).toContain('vat={wejscieVat(widok, modul.wlaczony)}');
  });
});

describe('wyłączony moduł księgowości', () => {
  it('kwoty biura idą przed pytaniem o moduł w „Ten miesiąc”, w arkuszu i na Pulpicie', () => {
    // Zdanie „Księgowość nie jest jeszcze włączona” rysuje tylko ekran firmy bez biura.
    const wejscie = INDEX.slice(INDEX.indexOf('function KsiegowoscKonta'), INDEX.indexOf('function EkranKsiegowosciZBazy'));
    expect(wejscie).not.toMatch(/wlaczona|useTenMiesiac/);
    expect(INDEX.indexOf('if (!d.wlaczona)')).toBeGreaterThan(INDEX.indexOf('function EkranKsiegowosciZBazy'));
    const arkusz = PRZELEW_EKRAN.slice(PRZELEW_EKRAN.indexOf('function PrzelewKonta'), PRZELEW_EKRAN.indexOf('function EkranPrzelewuZBazy'));
    expect(arkusz).not.toMatch(/wlaczona|useTenMiesiac/);
    const pulpit = plik('komponenty/pulpit-konta.tsx');
    expect(pulpit.indexOf('<NadchodzaceOdBiura ')).toBeLessThan(pulpit.indexOf('terminy.length > 0 ?'));
  });

  it('moduł decyduje tylko o wejściach, które bez niego odmawiają, a nie o kwotach', () => {
    expect(KOMPONENT.match(/useModulKsiegowosci\(\)/g)).toHaveLength(1);
    expect(KOMPONENT.match(/modul\.wlaczony/g)).toHaveLength(2);
    expect(KOMPONENT).toContain('<RejestryFirmyZBiurem modul={modul.wlaczony} ');
    for (const tytul of ['Ewidencja i księga', 'Ustawienia podatkowe']) expect(KOMPONENT).toContain(`{modul ? <Wiersz tytul="${tytul}"`);
  });
});

describe('zapłata', () => {
  it('przycisk zapłaty tylko dla osoby z prawem zapisu', () => {
    expect(KOMPONENT).toContain('const przycisk = przyciskZaplaty(widok, s);');
    expect(KOMPONENT).toMatch(/\{przycisk \? \(\s*<PrzyciskGlowny/);
  });

  it('zapis w magazynie tylko po zgodzie serwera, a 404 i 409 wczytują od nowa', () => {
    // Zapis w magazynie tylko po zgodzie serwera; po odmowie bez nowych kwot starej nie da się udostępnić.
    expect(KOMPONENT.match(/zapiszZaplateKwoty\(/g)).toHaveLength(1);
    expect(KOMPONENT).toMatch(/if \(w\.ok\) \{\s*if \(magazyn\) zapiszZaplateKwoty\(/);
    expect(KOMPONENT).toMatch(/if \(odmowa\.odNowa\) \{\s*setNieaktualna\(s\.id\);\s*if \(magazyn\) oznaczKwotyNieaktualne\([^)]*\);\s*await odswiez\(\);/);
    expect(KOMPONENT).toContain('if (nieaktualna === s.id && widok.blad) {');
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
    // Po nieudanym odczycie modułu pociągnięcie przywraca „Ewidencję i księgę”.
    expect(KOMPONENT).toContain('Promise.all([odswiez(), modul.odswiez(), biuro.odswiez()])');
  });

  it('arkusz z linku przy zimnym starcie zapamiętuje firmę, gdy ją pozna', () => {
    expect(KOMPONENT).toContain('if (firmaEkranu === null && konto.firma) setFirmaEkranu(konto.firma.id);');
  });
});

describe('świeża odpowiedź (`swiezy` w useOdczyt)', () => {
  it('liczy się odpowiedź i odmowa serwera po otwarciu ekranu, a nie zapis w telefonie ani żądanie, które nie wyszło', async () => {
    const co = { konto: 'k', firma: 'f', sciezka: 'biuro/kwoty' };
    const numer = () => wpisOdczytu(kluczOdczytu(co.konto, co.firma, co.sciezka)).odebrano ?? 0;
    await pobierzOdczyt(co, async () => ({ ok: true, status: 200, dane: { biuro: null } }));
    const otwarto = numerOdpowiedzi();
    expect(numer()).toBe(otwarto);

    await pobierzOdczyt(co, async () => ({ ok: false, blad: { rodzaj: 'odmowa', status: 0, komunikat: 'Inna firma.' } }));
    zmienOdczyt(co.konto, co.firma, co.sciezka, (d) => d);
    expect(numer()).toBe(otwarto);

    await pobierzOdczyt(co, async () => ({ ok: false, blad: { rodzaj: 'odmowa', status: 403, komunikat: 'Brak prawa.' } }));
    expect(numer()).toBeGreaterThan(otwarto);
  });
});

describe('409 w trakcie wolnego odczytu', () => {
  it('odświeżenie czeka na trwające pytanie i kończy się z nowymi kwotami, a nie ze starymi', async () => {
    const co = { konto: 'k2', firma: 'f', sciezka: 'biuro/kwoty' };
    const gotowe: ((dane: string) => void)[] = [];
    const zapytaj = () => new Promise<{ ok: true; status: number; dane: unknown }>((r) => gotowe.push((dane) => r({ ok: true, status: 200, dane })));
    const pierwsze = pobierzOdczyt(co, zapytaj);
    oznaczNieaktualne(co.konto, co.firma, () => true);
    const drugie = pobierzOdczyt(co, zapytaj).then(() => wpisOdczytu(kluczOdczytu(co.konto, co.firma, co.sciezka)).dane);
    wpiszOdczyt(co.konto, co.firma, co.sciezka, 'stare');
    gotowe[0]!('stare');
    await vi.waitFor(() => expect(gotowe).toHaveLength(2));
    gotowe[1]!('nowe');
    expect(await drugie).toBe('nowe');
    await pierwsze;
  });
});
