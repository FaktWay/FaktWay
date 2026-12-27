import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Z-179: każde pole liczby w przeglądarce idzie przez wspólny `Input`, bo tam pierwsze wejście
 * zaznacza całą liczbę. Pole zbudowane obok niego znowu dopisywałoby wpisaną kwotę do zera.
 * Skan czyta atrybuty wpisane wprost w JSX; typu podanego zmienną nie rozpozna (dziś takiego pola liczby nie ma).
 */

const KATALOG = join(__dirname, '../..');
const WSPOLNE = new Set(['Input', 'InputGroupInput', 'PoleZakresu']);
/** Oś wykresu ma `type="number"`, a nie jest polem. */
const NIE_POLA = new Set(['XAxis', 'YAxis']);
/** Cyfry, które się czyta i poprawia, a nie zastępuje: numery i kody. Pole z ilością dostaje `zaznaczaj`. */
const NUMERY = /nip|nrs|pesel|kod|code|otp|regon|rachun/i;
const CZEKAJA = new Set([
  // Nadwyżka VAT z poprzedniej deklaracji: `zaznaczaj` dochodzi w drugim PR Z-179, razem z innymi plikami podatkowymi.
  'components/ksiegowosc/vat-akcje.tsx',
]);
/** Pole z samym NIP-em, któremu `id` nadaje formularz. */
const POLE_NIP = 'components/validation/nip-validated-input.tsx';
/** Pola kart FLO mają własny wygląd i zawsze startują puste (`useState('')`), więc nie ma czego zaznaczać. */
const PUSTE_NA_START = new Set(['components/flo/variants/input-card.tsx', 'components/flo/variants/choice-card.tsx']);

interface PoleLiczby { plik: string; linia: number; problem: string | null }

function pola(plik: string, kod: string): PoleLiczby[] {
  const zrodlo = ts.createSourceFile(plik, kod, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const wynik: PoleLiczby[] = [];
  const odwiedz = (n: ts.Node): void => {
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
      const znacznik = n.tagName.getText();
      const atrybuty = new Map<string, string>();
      let rejestr = '';
      for (const a of n.attributes.properties) {
        if (ts.isJsxAttribute(a)) atrybuty.set(a.name.getText(), a.initializer?.getText() ?? 'true');
        else rejestr += a.getText();
      }
      const typ = atrybuty.get('type') ?? '';
      const tryb = atrybuty.get('inputMode') ?? '';
      const liczba = /^\{?['"]number['"]\}?$/.test(typ) || tryb.includes('decimal');
      const cyfry = tryb.includes('numeric') && !liczba;
      const zFormularza = rejestr.includes('valueAsNumber: true');
      if (!NIE_POLA.has(znacznik) && (liczba || cyfry || zFormularza || znacznik === 'PoleZakresu')) {
        const linia = zrodlo.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        const wspolne = WSPOLNE.has(znacznik);
        // Tylko to, co nazywa pole: ścieżka pliku i obsługa zdarzeń mogą mieć w sobie „kod” albo „nip” przypadkiem.
        const opis = ['id', 'name', 'aria-label', 'placeholder', 'autoComplete'].map((a) => atrybuty.get(a) ?? '').join(' ');
        let problem: string | null = null;
        if (cyfry && !zFormularza) {
          if (!atrybuty.has('zaznaczaj') && !NUMERY.test(opis) && !CZEKAJA.has(plik) && plik !== POLE_NIP) problem = 'liczba jako tekst bez `zaznaczaj`';
          else if (atrybuty.has('zaznaczaj') && !wspolne) problem = `<${znacznik}> zamiast wspólnego pola`;
          else if (!atrybuty.has('zaznaczaj')) { ts.forEachChild(n, odwiedz); return; }
        } else if (!wspolne) {
          if (!PUSTE_NA_START.has(plik)) problem = `<${znacznik}> zamiast wspólnego pola`;
        } else if (zFormularza && !liczba) {
          problem = '`valueAsNumber` bez type="number"';
        }
        wynik.push({ plik, linia, problem });
      }
    }
    ts.forEachChild(n, odwiedz);
  };
  odwiedz(zrodlo);
  return wynik;
}

function pliki(katalog: string): string[] {
  return readdirSync(join(KATALOG, katalog), { recursive: true, encoding: 'utf8' })
    .filter((p) => p.endsWith('.tsx'))
    .map((p) => relative(KATALOG, join(KATALOG, katalog, p)))
    .filter((p) => p !== 'components/ui/input.tsx');
}

const wszystkie = ['app', 'components', 'lib'].flatMap(pliki).flatMap((p) => pola(p, readFileSync(join(KATALOG, p), 'utf8')));

describe('pola liczb idą przez wspólne pole', () => {
  it('żadne pole liczby nie omija wspólnego `Input`', () => {
    expect(wszystkie.filter((p) => p.problem).map((p) => `${p.plik}:${p.linia} ${p.problem}`)).toEqual([]);
  });

  // Pola, w które program sam wstawia liczbę (lista z opisu Z-179). Liczba pól pilnuje, że skan je widzi.
  it.each([
    ['components/invoices/invoice-form-parts/line-items-section.tsx', 4],
    ['components/invoices/final-form.tsx', 2],
    ['components/invoices/correction-form.tsx', 7],
    ['components/invoices/advance-form.tsx', 2],
    ['app/(dashboard)/proformy/_components/quote-form.tsx', 2],
    ['components/expenses/manual-expense-form.tsx', 4],
    // Netto, VAT i brutto to jeden element w pętli `POLA_KWOT`, drugi to VAT do odliczenia.
    ['components/expenses/expense-edit-form.tsx', 2],
    ['components/settings/invoice-numbering-form.tsx', 1],
    ['components/settings/invoice-defaults-form.tsx', 1],
    ['components/settings/accountant-list.tsx', 1],
    ['components/reminders/reminder-settings-form.tsx', 3],
    ['components/exports/co-pilot-settings-form.tsx', 1],
    ['app/(dashboard)/(faktury)/invoices/recurring/_components/recurring-invoice-sheet.tsx', 1],
  ])('%s: %i', (plik, ile) => {
    expect(wszystkie.filter((p) => p.plik === plik)).toHaveLength(ile);
  });

  it.each([
    ['goły element', '<input type="number" />'],
    ['goły element z kwotą jako tekstem', '<input inputMode="decimal" />'],
    ['pole z innej biblioteki', "<NumberField type={'number'} />"],
    ['liczba z formularza bez typu', "<Input {...register('cena', { valueAsNumber: true })} />"],
    ['ilość dni jako tekst', '<Input id="dni" inputMode="numeric" />'],
    ['ilość dni przy obsłudze kodu', '<Input id="dni" inputMode="numeric" onChange={ustawKod} />'],
  ])('nowe pole obok wspólnego zatrzymuje test: %s', (_nazwa, jsx) => {
    expect(pola('nowe.tsx', `const x = ${jsx};`).filter((p) => p.problem)).toHaveLength(1);
  });

  it('NIP nie jest liczbą do zastąpienia', () => {
    expect(pola('nowe.tsx', 'const x = <Input id="nip" inputMode="numeric" />;')).toEqual([]);
  });
});
