/**
 * Podłączenie ekranów „Do zapłaty” z kwotami od biura (Z-036). Aplikacja jest w osobnym
 * workspace i test strony jej nie narysuje, więc sprawdza źródło; same decyzje sprawdza
 * `mobile-kwoty-biura.test.ts`, a wygląd zrzuty w `docs/mobile/zrzuty/z-036/`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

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

describe('własne wyliczenie', () => {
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

describe('VAT', () => {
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

describe('zapłata', () => {
  it('przycisk zapłaty tylko dla osoby z prawem zapisu', () => {
    expect(KOMPONENT).toContain('const przycisk = widok.mozeOznaczyc && ');
    expect(KOMPONENT).toMatch(/\{przycisk \? \(\s*<PrzyciskGlowny/);
  });

  it('zapis w magazynie tylko po zgodzie serwera, a 404 i 409 wczytują od nowa', () => {
    // Zapis w magazynie tylko po zgodzie serwera; po odmowie bez nowych kwot starej nie da się udostępnić.
    expect(KOMPONENT.match(/zapiszZaplateKwoty\(/g)).toHaveLength(1);
    expect(KOMPONENT).toMatch(/if \(w\.ok\) \{\s*if \(magazyn\) zapiszZaplateKwoty\(/);
    expect(KOMPONENT).toMatch(/if \(odmowa\.odNowa\) \{\s*setNieaktualne\(true\);\s*if \(magazyn\) oznaczKwotyNieaktualne\([^)]*\);\s*await odswiez\(\);/);
    expect(KOMPONENT).toContain('if (nieaktualne && widok.blad) {');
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
