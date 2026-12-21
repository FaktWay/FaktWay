import { describe, expect, it } from 'vitest';
import { TERMINY_KADR, type TerminyKadr } from '@/lib/kadry/terminy/rejestr';
import {
  DNI_PRZED_TERMINEM,
  przypomnijOTerminachKadr,
  type OczekujacaWyplata,
  type PrzypomnieniaDeps,
} from '@/lib/kadry/terminy/przypomnienia';

/**
 * I-13 i I-17 (plan kadr, K7): przypomnienia o terminach. Worker ponawia cały
 * handler od zera, więc każdy krok z efektem (zajęcie, wysyłka, zamknięcie)
 * ma klucz, a ponowienie po błędzie w dowolnym kroku nie dubluje wysyłki.
 */
const REJESTR: TerminyKadr = { ...TERMINY_KADR, sprawdzila: { kto: 'Księgowa Testowa', data: '2026-11-29' } };
// Zaliczka PIT za wypłatę z 10.06.2026: termin 20.07.2026 (poniedziałek); 5 dni wcześniej to 15.07.2026.
const DZIS_5 = '2026-07-15';
const DZIS_1 = '2026-07-19';
const WYPLATA: OczekujacaWyplata = { tenantId: 'firma-1', dataWyplaty: '2026-06-10', dataPostawieniaDoDyspozycji: null, platnikZus: 'osoba_prawna' };

type Zapis = { status: 'zajete' | 'sent' | 'failed'; blad?: string };

function sklep(opcje: { wlaczone?: boolean; wyplaty?: OczekujacaWyplata[]; padnij?: 'zajmij' | 'wyslij' | 'zamknij' | 'pobierz' | null } = {}) {
  const zapisy = new Map<string, Zapis>();
  const wyslane: { klucz: string; tytul: string; tresc: string; tenantId: string }[] = [];
  let padnij = opcje.padnij ?? null;
  const uderz = (krok: NonNullable<typeof padnij>) => {
    if (padnij === krok) {
      padnij = null;
      throw new Error(`awaria: ${krok}`);
    }
  };
  const wywolania = { czyWlaczone: 0, pobierz: 0, zajmij: 0, wyslij: 0, zamknij: 0 };
  const deps: PrzypomnieniaDeps = {
    czyWlaczone: async () => {
      wywolania.czyWlaczone++;
      return opcje.wlaczone ?? true;
    },
    pobierzWyplaty: async () => {
      wywolania.pobierz++;
      uderz('pobierz');
      return opcje.wyplaty ?? [WYPLATA];
    },
    zajmij: async (klucz) => {
      wywolania.zajmij++;
      uderz('zajmij');
      const stary = zapisy.get(klucz);
      // „sent” blokuje; „failed” i porzucone „zajete” wolno zająć ponownie (ponowienie zadania).
      if (stary?.status === 'sent') return 'duplikat';
      zapisy.set(klucz, { status: 'zajete' });
      return 'nowy';
    },
    wyslij: async (p) => {
      wywolania.wyslij++;
      uderz('wyslij');
      wyslane.push(p);
    },
    zamknij: async (klucz, status, blad) => {
      wywolania.zamknij++;
      uderz('zamknij');
      zapisy.set(klucz, { status, ...(blad ? { blad } : {}) });
    },
  };
  return { deps, zapisy, wyslane, wywolania };
}

describe('przypomnienia o terminach kadr (I-13, I-17, I-15)', () => {
  it('dni przed terminem to pięć i jeden', () => {
    expect([...DNI_PRZED_TERMINEM]).toEqual([5, 1]);
  });

  it('wysyła przypomnienie 5 dni przed terminem, raz na firmę, rodzaj i okres', () => {
    const s = sklep({ wyplaty: [WYPLATA, { ...WYPLATA, dataWyplaty: '2026-06-25' }] });
    return przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR).then((wynik) => {
      // 15.07: ZUS (osoba prawna) ma termin 15.07 (0 dni), zaliczka PIT 20.07 (5 dni): jedno przypomnienie.
      expect(s.wyslane).toHaveLength(1);
      expect(s.wyslane[0].tenantId).toBe('firma-1');
      expect(s.wyslane[0].tresc).toContain('2026-07-20');
      expect(wynik).toMatchObject({ wlaczone: true, wyslane: 1, duplikaty: 0 });
    });
  });

  it('dzień przed terminem: drugie przypomnienie ma inny klucz niż pierwsze', async () => {
    const s = sklep();
    await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    await przypomnijOTerminachKadr(DZIS_1, s.deps, REJESTR);
    expect(s.wyslane).toHaveLength(2);
    expect(new Set(s.wyslane.map((p) => p.klucz)).size).toBe(2);
  });

  it('ponowienie tego samego dnia po sukcesie nie wysyła drugi raz', async () => {
    const s = sklep();
    await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    const drugi = await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    expect(s.wyslane).toHaveLength(1);
    expect(drugi).toMatchObject({ wyslane: 0, duplikaty: 1 });
  });

  it.each(['zajmij', 'wyslij', 'zamknij'] as const)('awaria w kroku %s: ponowienie od zera kończy przypomnienie z tym samym kluczem', async (krok) => {
    const s = sklep({ padnij: krok });
    await expect(przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR)).rejects.toThrow();
    await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    expect(new Set(s.wyslane.map((p) => p.klucz)).size).toBe(1);
    expect([...s.zapisy.values()].every((z) => z.status === 'sent')).toBe(true);
    // Po awarii „zamknij” wysyłka mogła pójść dwa razy, ale pod tym samym kluczem idempotencji dostawcy.
    if (krok !== 'zamknij') expect(s.wyslane).toHaveLength(1);
  });

  it('błąd wysyłki zapisuje status failed z komunikatem', async () => {
    const s = sklep({ padnij: 'wyslij' });
    await expect(przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR)).rejects.toThrow('awaria: wyslij');
    expect([...s.zapisy.values()]).toEqual([{ status: 'failed', blad: 'awaria: wyslij' }]);
  });

  it('I-17: wyłączony obszar kadry: nic nie czyta, nie zajmuje i nie wysyła', async () => {
    const s = sklep({ wlaczone: false });
    const wynik = await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    expect(wynik).toMatchObject({ wlaczone: false, wyslane: 0 });
    expect(s.wywolania).toEqual({ czyWlaczone: 1, pobierz: 0, zajmij: 0, wyslij: 0, zamknij: 0 });
  });

  it('I-17: błąd odczytu wyłącznika to błąd zadania, nie „włączone” ani cicha odmowa', async () => {
    const s = sklep();
    s.deps.czyWlaczone = async () => {
      throw new Error('baza nie odpowiada');
    };
    await expect(przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR)).rejects.toThrow('baza nie odpowiada');
    expect(s.wywolania.wyslij).toBe(0);
  });

  it('I-9: rejestr bez podpisu księgowej: żadnych przypomnień, a wypłata nie jest tracona', async () => {
    const s = sklep();
    const wynik = await przypomnijOTerminachKadr(DZIS_5, s.deps, TERMINY_KADR);
    expect(s.wyslane).toHaveLength(0);
    expect(wynik).toMatchObject({ wlaczone: true, wyslane: 0, bezTerminow: 1 });
  });

  it('płatnik bez rodzaju: odmowa terminów, żadnych przypomnień (nie zgadujemy dnia ZUS)', async () => {
    const s = sklep({ wyplaty: [{ ...WYPLATA, platnikZus: null }] });
    const wynik = await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    expect(wynik.bezTerminow).toBe(1);
    expect(s.wyslane).toHaveLength(0);
  });

  it('I-11 i I-15: treść bez danych osobowych, bez nakazu zapłaty i bez długich myślników', async () => {
    const s = sklep();
    await przypomnijOTerminachKadr(DZIS_5, s.deps, REJESTR);
    for (const p of s.wyslane) {
      const tekst = `${p.tytul} ${p.tresc}`;
      expect(tekst).not.toMatch(/zapłać|zaplac|zalecamy|radzimy|—|–/i);
      expect(tekst).not.toMatch(/\d{11}/);
    }
  });
});
