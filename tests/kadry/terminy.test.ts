import { describe, expect, it } from 'vitest';
import { TERMINY_KADR, brakujaceTerminy, type TerminyKadr } from '@/lib/kadry/terminy/rejestr';
import { terminyDlaWyplaty, type WejscieTerminow } from '@/lib/kadry/terminy/kalendarz';

/**
 * I-16 (plan kadr, K7): terminy zaliczki PIT, składek i dokumentów ZUS, PIT-4R i PIT-11
 * z kalendarza z dniami wolnymi, zawsze przesuwane do przodu. Dni z rejestru, nie z kodu.
 */
const PODPIS = { kto: 'Księgowa Testowa', data: '2026-11-29' };
const REJESTR: TerminyKadr = { ...TERMINY_KADR, sprawdzila: PODPIS };

function w(nadpisania: Partial<WejscieTerminow> = {}): WejscieTerminow {
  return { dataWyplaty: '2026-06-10', dataPostawieniaDoDyspozycji: null, platnikZus: 'osoba_prawna', ...nadpisania };
}

function terminy(wejscie: WejscieTerminow) {
  const wynik = terminyDlaWyplaty(wejscie, REJESTR);
  if (!wynik.ok) throw new Error(`oczekiwano terminów, jest odmowa ${wynik.odmowa.kod}`);
  return Object.fromEntries(wynik.terminy.map((t) => [t.rodzaj, t]));
}

describe('terminy kadr (I-16)', () => {
  it('wypłata w czerwcu: zaliczka i ZUS w lipcu, dokumenty roczne w następnym roku', () => {
    const t = terminy(w());
    expect(t.zaliczkaPit).toMatchObject({ okres: '2026-06', nominalny: '2026-07-20', faktyczny: '2026-07-20', przesuniety: false });
    expect(t.zusDraRca).toMatchObject({ okres: '2026-06', nominalny: '2026-07-15', faktyczny: '2026-07-15' });
    expect(t.pit4r).toMatchObject({ okres: '2026', nominalny: '2027-01-31', faktyczny: '2027-02-01', przesuniety: true });
    expect(t.pit11).toMatchObject({ okres: '2026', nominalny: '2027-02-28', faktyczny: '2027-03-01', przesuniety: true });
  });

  it('termin w sobotę przesuwa się na poniedziałek (do przodu)', () => {
    const t = terminy(w({ dataWyplaty: '2026-05-15' }));
    expect(t.zaliczkaPit).toMatchObject({ nominalny: '2026-06-20', faktyczny: '2026-06-22', przesuniety: true });
  });

  it('płatnik osoba fizyczna ma inny dzień ZUS niż osoba prawna (z rejestru)', () => {
    const t = terminy(w({ platnikZus: 'osoba_fizyczna' }));
    expect(t.zusDraRca.nominalny).toBe('2026-07-20');
  });

  it('I-2: miesiąc terminu wyznacza data przychodu, czyli wcześniejsza z wypłaty i postawienia do dyspozycji', () => {
    const t = terminy(w({ dataWyplaty: '2027-01-05', dataPostawieniaDoDyspozycji: '2026-12-30' }));
    expect(t.zaliczkaPit).toMatchObject({ okres: '2026-12', faktyczny: '2027-01-20' });
    expect(t.pit11.okres).toBe('2026');
  });

  it('przełom roku: wypłata w grudniu daje termin w styczniu następnego roku', () => {
    const t = terminy(w({ dataWyplaty: '2026-12-28' }));
    expect(t.zaliczkaPit.faktyczny).toBe('2027-01-20');
  });

  it('koniec lutego w roku przestępnym to 29 lutego', () => {
    const t = terminy(w({ dataWyplaty: '2027-03-10' }));
    expect(t.pit11).toMatchObject({ nominalny: '2028-02-29', faktyczny: '2028-02-29' });
  });

  it('jednostka budżetowa i brak rodzaju płatnika: odmowa z wyjściem, bez terminów', () => {
    for (const platnikZus of ['jednostka_budzetowa', null] as const) {
      const wynik = terminyDlaWyplaty(w({ platnikZus }), REJESTR);
      expect(wynik.ok).toBe(false);
      if (!wynik.ok) {
        expect(wynik.odmowa.kod).toBe('platnik_zus');
        expect(wynik.odmowa.komunikat).toMatch(/ZUS/);
        expect(wynik.odmowa.operator).not.toBe('');
      }
    }
  });

  it('fail-closed: rejestr bez podpisu księgowej albo z brakującą liczbą nie daje terminów', () => {
    const bezPodpisu = terminyDlaWyplaty(w());
    expect(bezPodpisu.ok).toBe(false);
    if (!bezPodpisu.ok) expect(bezPodpisu.odmowa.kod).toBe('niesprawdzone');
    expect(brakujaceTerminy(TERMINY_KADR)).toEqual({ powod: 'niesprawdzone' });

    const bezLiczby: TerminyKadr = {
      ...REJESTR,
      liczby: { ...REJESTR.liczby, zaliczkaPitDzien: { ...REJESTR.liczby.zaliczkaPitDzien, wartosc: null } },
    };
    const wynik = terminyDlaWyplaty(w(), bezLiczby);
    expect(wynik.ok).toBe(false);
    if (!wynik.ok) expect(wynik.odmowa.kod).toBe('brak_liczby');
  });

  it('zła data wejściowa to błąd, nie zgadywanie', () => {
    expect(() => terminyDlaWyplaty(w({ dataWyplaty: '2026-02-30' }), REJESTR)).toThrow();
  });
});
