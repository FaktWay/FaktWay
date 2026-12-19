import { describe, expect, it } from 'vitest';
import { policzRachunek } from '@/lib/kadry/rachunek/silnik';
import { REJESTR_PODPISANY, wejscie } from './pomocnicze';

/** I-3: brak danych do wyboru tytułu = brak wyliczenia, nie tytuł domyślny. */
function powod(w: ReturnType<typeof wejscie>) {
  const wynik = policzRachunek(w, REJESTR_PODPISANY);
  return wynik.ok ? 'ok' : wynik.odmowa.powod;
}

describe('tytuł ubezpieczenia (I-3)', () => {
  it('zlecenie bez tytułu: odmowa', () => {
    expect(powod(wejscie({ tytul: null }))).toBe('brak_tytulu');
  });
  it('inny tytuł bez podstawy: odmowa', () => {
    expect(powod(wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: null }))).toBe('brak_podstawy_innego_tytulu');
  });
  it('tytuł dający prawo do dobrowolnego chorobowego bez decyzji: odmowa', () => {
    expect(powod(wejscie({ tytul: 'jedyny', chorobowe: null }))).toBe('brak_decyzji_chorobowe');
    expect(powod(wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: 100_000, chorobowe: null }))).toBe('brak_decyzji_chorobowe');
  });
  it('tytuł bez chorobowego nie wymaga decyzji', () => {
    expect(powod(wejscie({ tytul: 'emeryt_rencista', chorobowe: null }))).toBe('ok');
    expect(powod(wejscie({ tytul: 'uczen_student', chorobowe: null }))).toBe('ok');
    expect(powod(wejscie({ tytul: 'inny_tytul', podstawaInnegoTytuluGr: 600_000, chorobowe: null }))).toBe('ok');
  });
  it('dzieło na rzecz własnego pracodawcy zmienia kwalifikację: brak kwoty do potwierdzenia', () => {
    const d = { typUmowy: 'dzielo' as const, tytul: null, chorobowe: null };
    expect(powod(wejscie({ ...d, naRzeczWlasnegoPracodawcy: true }))).toBe('wlasny_pracodawca');
    expect(powod(wejscie({ ...d, naRzeczWlasnegoPracodawcy: null }))).toBe('brak_informacji_o_pracodawcy');
    expect(powod(wejscie({ ...d, naRzeczWlasnegoPracodawcy: false }))).toBe('ok');
  });
});
