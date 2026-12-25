// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { LANDING_FAQ_ITEMS } from '@/lib/marketing/landing-faqs';

/**
 * Z-015: teksty o KSeF mówią to, co ustawa o VAT (t.j. Dz.U. 2026 poz. 1263,
 * zm. poz. 1745). Do 24.12.2026 podawały osobny termin dla zwolnionych z VAT,
 * fakturę „nieważną” poza KSeF, prawo nabywcy do odmowy zapłaty i grzywny.
 * Zdania i przepisy: docs/budowa/postep/Z-015.md.
 */

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const WPIS = 'content/blog/ksef-2026-co-musi-wiedziec-mikrofirma.mdx';
const POMOC = 'content/help/czym-jest-ksef.mdx';
const ZMIANY = 'content/help/zmiany-od-1-stycznia-2027.mdx';
const isap = (poz: string) => `https://isap.sejm.gov.pl/isap.nsf/DocDetails.xsp?id=WDU2026000${poz}`;

/** Twierdzenia, których w ustawie nie ma (pierwsze kryterium Z-015). */
const ZAKAZANE: Array<[nazwa: string, wzor: RegExp]> = [
  ['osobny termin 1 października 2026', /(?<!\d)(?:0?1 października|0?1\.10\.)\s*2026|2026-10-01|(?:od|w)\s+październik\p{L}*\s+2026/iu],
  ['faktura „nieważna”', /(?<![\p{L}])nieważn/iu],
  ['faktura „istnieje” dopiero z numerem KSeF', /istnieje["”]?\s+(?:dopiero|w obrocie)|nieważna w obrocie/i],
  ['odmowa zapłaty', /odm[óo]w\p{L}*\s+(?:\p{L}+\s+)?zapłaty/iu],
  ['grzywny', /grzyw/i],
  ['„paraliż sprzedaży”', /paraliż/i],
  ['KSeF dla wszystkich, bez wyjątków', /obowiązuje wszystkich|obowiązkow\p{L}*\s+dla\s+wszystkich/iu],
];

/** Z-109: e-mail o certyfikacie i baner na Pulpicie; oba leżą poza katalogami z treścią. */
const CERTYFIKAT = 'lib/email/templates/CertExpiry.tsx';
const BANER = 'components/dashboard/zmiany-2027-baner.tsx';

const PLIKI = execFileSync('git', ['ls-files', '--', 'content', 'lib/marketing', 'components/marketing', CERTYFIKAT, BANER], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split('\n')
  .filter((f) => /\.(tsx?|mdx?)$/.test(f));

describe('teksty o KSeF bez twierdzeń, których nie ma w ustawie', () => {
  it('wzory łapią stare zdania, a nie „unieważnić” token', () => {
    const lapie = (s: string) => ZAKAZANE.filter(([, w]) => w.test(s)).map(([n]) => n);
    expect(lapie('- **1 października 2026**: obowiązek dla zwolnionych')).toEqual(['osobny termin 1 października 2026']);
    expect(lapie('zwolnieni z VAT od października 2026')).toEqual(['osobny termin 1 października 2026']);
    expect(lapie('Twoja faktura jest nieważna.')).toEqual(['faktura „nieważna”']);
    expect(lapie('dokument oficjalnie istnieje w obrocie.')).toEqual(['faktura „istnieje” dopiero z numerem KSeF']);
    expect(lapie('poprawka z 21.10.2026')).toEqual([]);
    expect(lapie('może **odmówić zapłaty** do czasu')).toEqual(['odmowa zapłaty']);
    expect(lapie('od grzywien po ograniczenia')).toEqual(['grzywny']);
    expect(lapie('To oznacza paraliż sprzedaży')).toEqual(['„paraliż sprzedaży”']);
    expect(lapie('od 1 stycznia 2027 r. KSeF obowiązuje wszystkich')).toEqual(['KSeF dla wszystkich, bez wyjątków']);
    // W JSX zdanie łamie się między wierszami.
    expect(lapie('fakturowanie jest OBOWIĄZKOWE dla\n            wszystkich firm B2B')).toEqual(['KSeF dla wszystkich, bez wyjątków']);
    expect(lapie('Token portalu możesz unieważnić')).toEqual([]);
  });

  it.each(ZAKAZANE)('content/, lib/marketing/, components/marketing/, e-mail o certyfikacie i baner: %s', (_nazwa, wzor) => {
    expect(PLIKI).toEqual(expect.arrayContaining([WPIS, CERTYFIKAT, BANER]));
    expect(PLIKI.filter((f) => wzor.test(read(f)))).toEqual([]);
  });
});

describe.each([
  ['wpis na blogu', WPIS],
  ['pomoc „Czym jest KSeF”', POMOC],
])('%s: terminy i kary z przepisem i źródłem', (_nazwa, plik) => {
  const tekst = read(plik);
  const linia = (wzor: RegExp) => tekst.split('\n').find((l) => wzor.test(l)) ?? '';

  it('1 lutego 2026: sprzedaż powyżej 200 mln zł z podatkiem w 2024 r. (art. 145l)', () => {
    const l = linia(/^- \*\*Od 1 lutego 2026/);
    expect(l).toMatch(/z podatkiem/);
    expect(l).toMatch(/2024 r\./);
    expect(l).toMatch(/200 mln zł/);
    expect(l).toContain('art. 145l');
  });

  it('1 kwietnia 2026: pozostali podatnicy (art. 145l i 145m)', () => {
    const l = linia(/^- \*\*Od 1 kwietnia 2026/);
    expect(l).toMatch(/pozostali podatnicy/);
    expect(l).toContain('art. 145l i 145m');
  });

  it('31 grudnia 2026: próg 10 000 zł miesięcznie z podatkiem (art. 145m)', () => {
    const l = linia(/^- \*\*Do 31 grudnia 2026/);
    expect(l).toMatch(/z podatkiem/);
    expect(l).toMatch(/miesiącu/);
    expect(l).toMatch(/10 000 zł/);
    expect(l).toContain('art. 145m ust. 1');
  });

  it('kary dopiero od 1 stycznia 2028, w wysokości z art. 106ni ust. 1', () => {
    expect(tekst).toMatch(/karach pieniężnych za błędy związane z KSeF wchodzą w życie \*\*1 stycznia 2028 r\.\*\*/);
    // Pkt 3: każda faktura nieprzesłana w terminie, nie tylko niezgodna ze wzorem.
    expect(tekst).toMatch(/- nie prześle w terminie do KSeF faktury wystawionej w trybie offline, w czasie niedostępności KSeF albo awarii/);
    expect(tekst).toMatch(/do 100% (?:kwoty )?podatku/);
    // Dz.U. 2026 poz. 1263, s. 134, art. 106ni ust. 1: „karę pieniężną w wysokości do 18,7 % kwoty należności
    // ogółem”; cały przepis i zmiana z poz. 1745 dosłownie w docs/budowa/postep/Z-015.md.
    expect(tekst).toMatch(/do 18,7% kwoty należności ogółem/);
    expect(tekst).toContain('art. 106ni ust. 1');
    // Art. 106ni ust. 4: wymienione obowiązki, od 1.02.2026, nie od 2028 r.
    expect(linia(/art\. 106ni ust\. 4/)).toMatch(
      /od 1 lutego 2026 r\..*nie dopełni obowiązku wystawienia faktury w KSeF albo przesłania.*nie wszczyna się postępowania w sprawach o przestępstwa skarbowe lub wykroczenia skarbowe/,
    );
  });

  it('data wystawienia: dzień przesłania, a w trybie offline data z faktury (art. 106na i 106nda)', () => {
    expect(tekst).toMatch(/za wystawioną w dniu przesłania do KSeF.*art\. 106na ust\. 1/);
    expect(tekst).toMatch(/w trybie offline \(art\. 106nda ust\. 1\): tam za datę wystawienia uznaje się datę wpisaną na fakturze \(ust\. 10\)/);
  });

  it('odnośniki do ISAP i dopisek o poradzie', () => {
    expect(tekst).toContain(isap('1263'));
    expect(tekst).toContain(isap('1745'));
    expect(tekst).toMatch(/informacja ogólna, nie porada podatkowa/);
  });
});

describe('zmiany od 1 stycznia 2027: faktury z kasy', () => {
  it('ogłoszone rozporządzenie zamiast projektu', () => {
    const tekst = read(ZMIANY);
    expect(tekst).toContain('Dz.U. 2026 poz. 1659');
    expect(tekst).toContain(isap('1659'));
    expect(tekst).not.toMatch(/projekt/i);
    expect(tekst).toMatch(/Od 1\.01\.2027 faktur nie wystawia się przy użyciu kasy/);
    expect(tekst).toMatch(/Kary pieniężne[^\n]*wchodzą w życie 1\.01\.2028/);
  });
});

describe('FAQ: „Co to jest KSeF i czy muszę go używać?”', () => {
  const odpowiedz = LANDING_FAQ_ITEMS.find((i) => i.q.startsWith('Co to jest KSeF'))?.a ?? '';

  it('podaje terminy, próg i wyjątki z ustawy', () => {
    for (const fragment of ['1 lutego 2026', 'z podatkiem przekroczyła w 2024 r. 200 mln zł', '1 kwietnia 2026', '31 grudnia 2026', '10 000 zł', 'art. 106ga ust. 2']) {
      expect(odpowiedz).toContain(fragment);
    }
    expect(odpowiedz).toMatch(/nie porada podatkowa/);
  });

  it('komponent FAQ ma tę samą odpowiedź', () => {
    expect(read('components/marketing/faq-section.tsx')).toContain(odpowiedz);
  });
});

describe('e-mail o certyfikacie i baner na Pulpicie mówią o stałych wyjątkach (Z-109)', () => {
  it.each([CERTYFIKAT, BANER])('%s: przepis i przykład wyjątku', (plik) => {
    const tekst = read(plik).replace(/\s+/g, ' ');
    expect(tekst).toMatch(/stałe wyjątki/);
    // Art. 106ga ust. 2 pkt 4 ustawy o VAT, jak we wpisie i w pomocy.
    expect(tekst).toContain('faktury dla osób fizycznych, które nie prowadzą działalności gospodarczej');
    expect(tekst).toContain('art. 106ga ust. 2 ustawy o VAT');
  });
});
