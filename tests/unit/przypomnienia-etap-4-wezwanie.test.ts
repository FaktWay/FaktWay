import { describe, expect, it } from 'vitest';

import { demandLetterDeadline, demandLetterHeading } from '@/lib/reminders/pdf-demand-letter';
import { DEFAULT_TEMPLATES } from '@/lib/reminders/templates';

/**
 * Drugi czytelnik 2.9: mail „OSTATECZNE wezwanie” mówił o 3 dniach roboczych,
 * a załączony PDF był pismem z etapu 3 (7 dni). Dwa terminy w jednym wezwaniu.
 * Tu: mail stage_4 i PDF stage_4 mają ten sam termin i ostateczny nagłówek.
 * Że prepare-delivery przekazuje etap do PDF, sprawdza reminder-delivery.test.ts.
 */
describe('wezwanie etapu 4: mail i PDF zgodne', () => {
  it('mail i pismo mówią o 3 dniach roboczych, bez terminu 7 dni', () => {
    expect(DEFAULT_TEMPLATES.stage_4.body).toMatch(/3 dni roboczych od otrzymania tego wezwania/);
    expect(demandLetterDeadline('stage_4')).toMatch(/^3 dni robocze od daty otrzymania/);
    expect(demandLetterDeadline('stage_4')).not.toMatch(/7 dni/);
    expect(DEFAULT_TEMPLATES.stage_4.body).not.toMatch(/7 dni/);
  });
  it('nagłówek etapu 4 jest ostateczny, etapu 3 bez zmian (7 dni)', () => {
    expect(demandLetterHeading('stage_4')).toBe('OSTATECZNE PRZEDSĄDOWE WEZWANIE DO ZAPŁATY');
    expect(demandLetterHeading('stage_3')).toBe('PRZEDSĄDOWE WEZWANIE DO ZAPŁATY');
    expect(demandLetterHeading(undefined)).toBe('PRZEDSĄDOWE WEZWANIE DO ZAPŁATY');
    expect(demandLetterDeadline('stage_3')).toMatch(/^7 dni od daty otrzymania/);
  });
});
