import { describe, expect, it } from 'vitest';

import { BEZ_WYLICZENIA } from '@/lib/biuro/kwoty-miesiaca';
import type { DaneKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { przeszkody, skrotMiesiaca } from '@/lib/biuro/zatwierdzenie';

import { blad, dane, ok, SKLADKI, wyliczenie } from './helpers/miesiac-klienta';

/**
 * Z-169: przeszkody od brakujących kwot. Kolumna „można” to ta sama odpowiedź co przed skróceniem zdań
 * (te wiersze przeszły też na kodzie sprzed zmiany), a kolumna z powodami to nowe zdania.
 */

const NA_10_GRUDNIA = new Date('2026-12-10T12:00:00Z');
const brak = (rodzaj: string) => ({ ok: false, rodzaj, termin: null, brak: 'Powód z modułu.' });
const wpisane = (...rodzaje: ('zus_spoleczne' | 'zdrowotna')[]) => ok(rodzaje.map((rodzaj) => ({ rodzaj, kwotaGr: 0, kto: 'Osoba Testowa', kiedy: '2026-12-05T10:00:00Z' })));
const ZUS = 'Wpisz kwotę: składki społeczne ZUS.';
const ZDROWOTNA = 'Wpisz kwotę: składka zdrowotna.';
const OBIE = 'Wpisz kwoty: składki społeczne ZUS i składka zdrowotna.';
const osobno = (powod: string) => [`Składki społeczne ZUS: brak kwoty. ${powod}`, `Składka zdrowotna: brak kwoty. ${powod}`];

const LICZY = ok(wyliczenie());
const BEZ_ZUS = ok(wyliczenie([brak('zus_spoleczne'), SKLADKI[1]]));
const BEZ_ZDROWOTNEJ = ok(wyliczenie([SKLADKI[0], brak('zdrowotna')]));
const BEZ_OBU = ok(wyliczenie([brak('zus_spoleczne'), brak('zdrowotna')]));
const BEZ_MODULU = ok({ ok: false as const, braki: [BEZ_WYLICZENIA], rozliczenia: [], zaplatyReczne: [], forma: null });
const NIEODCZYTANE = blad('Błąd wyliczenia.');

const TABELA: [string, Partial<DaneKlienta>, string[]][] = [
  ['program liczy obie', { wyliczenie: LICZY }, []],
  ['program liczy obie, biuro wpisało jedną', { wyliczenie: LICZY, kwotyBiura: wpisane('zdrowotna') }, []],
  ['brak społecznych', { wyliczenie: BEZ_ZUS }, [ZUS]],
  ['brak społecznych, wpisana zdrowotna', { wyliczenie: BEZ_ZUS, kwotyBiura: wpisane('zdrowotna') }, [ZUS]],
  ['brak społecznych, wpisane 0,00 zł społecznych', { wyliczenie: BEZ_ZUS, kwotyBiura: wpisane('zus_spoleczne') }, []],
  ['brak zdrowotnej', { wyliczenie: BEZ_ZDROWOTNEJ }, [ZDROWOTNA]],
  ['brak zdrowotnej, wpisana', { wyliczenie: BEZ_ZDROWOTNEJ, kwotyBiura: wpisane('zdrowotna') }, []],
  ['brak obu', { wyliczenie: BEZ_OBU }, [OBIE]],
  ['brak obu, wpisane społeczne', { wyliczenie: BEZ_OBU, kwotyBiura: wpisane('zus_spoleczne') }, [ZDROWOTNA]],
  ['brak obu, wpisane obie', { wyliczenie: BEZ_OBU, kwotyBiura: wpisane('zus_spoleczne', 'zdrowotna') }, []],
  ['wyłączony moduł', { wyliczenie: BEZ_MODULU }, [OBIE]],
  ['wyłączony moduł, wpisana zdrowotna', { wyliczenie: BEZ_MODULU, kwotyBiura: wpisane('zdrowotna') }, [ZUS]],
  ['wyłączony moduł, wpisane obie', { wyliczenie: BEZ_MODULU, kwotyBiura: wpisane('zus_spoleczne', 'zdrowotna') }, []],
  // Wpisanie kwoty tych nie usuwa, więc zostają ze swoim zdaniem.
  ['nieodczytane wyliczenie', { wyliczenie: NIEODCZYTANE }, osobno('Błąd wyliczenia.')],
  ['nieodczytane wyliczenie, wpisana jedna', { wyliczenie: NIEODCZYTANE, kwotyBiura: wpisane('zdrowotna') }, ['Błąd wyliczenia.', 'Składki społeczne ZUS: brak kwoty. Błąd wyliczenia.']],
  ['nieodczytane wyliczenie, wpisane obie', { wyliczenie: NIEODCZYTANE, kwotyBiura: wpisane('zus_spoleczne', 'zdrowotna') }, ['Błąd wyliczenia.']],
  ['nieodczytane kwoty biura', { wyliczenie: LICZY, kwotyBiura: blad('Błąd kwot biura.') }, osobno('Błąd kwot biura.')],
  ['wyłączony moduł i nieodczytane kwoty biura', { wyliczenie: BEZ_MODULU, kwotyBiura: blad('Błąd kwot biura.') }, osobno('Błąd kwot biura.')],
  ['działalność bez wyliczenia', { wyliczenie: ok(null) }, osobno('Nie udało się jej policzyć.')],
  // Kalendarz nie zna terminu składek za ten miesiąc, więc wpisana kwota też nie idzie do zatwierdzenia.
  ['miesiąc bez terminu', { miesiac: '2025-10', wyliczenie: BEZ_OBU }, osobno('Powód z modułu.')],
  ['miesiąc bez terminu, wpisane obie', { miesiac: '2025-10', wyliczenie: BEZ_OBU, kwotyBiura: wpisane('zus_spoleczne', 'zdrowotna') }, osobno('BEZ_TERMINU')],
];

describe('brakujące kwoty a zatwierdzenie (Z-169)', () => {
  it.each(TABELA)('%s: zatwierdzić można dokładnie wtedy, gdy przed zmianą', (_opis, o, powody) => {
    const d = dane(o);
    const mozna = przeszkody(d, NA_10_GRUDNIA).length === 0 && skrotMiesiaca(d) !== null;
    expect(mozna).toBe(powody.length === 0);
  });

  it.each(TABELA)('%s: powody', (_opis, o, powody) => {
    const zdania = przeszkody(dane(o), NA_10_GRUDNIA);
    if (powody.some((p) => p.includes('BEZ_TERMINU'))) {
      expect(zdania).toEqual([expect.stringMatching(/^Składki społeczne ZUS: brak kwoty\. .*termin/i), expect.stringMatching(/^Składka zdrowotna: brak kwoty\. .*termin/i)]);
    } else expect(zdania).toEqual(powody);
  });
});
