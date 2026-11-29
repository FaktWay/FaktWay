import { describe, expect, it, vi } from 'vitest';

import { przypomnijOBhp, type OczekujacyWpisBhp, type PrzypomnieniaBhpDeps } from '@/lib/kadry/bhp/przypomnienia';

/**
 * I-13 i I-17 dla przypomnień o badaniach i szkoleniach BHP (plan kadr, K11):
 * worker wykonuje handler od zera, więc każdy krok z efektem ma klucz, a
 * ponowienie po każdym kroku wysyła przypomnienie dokładnie raz. Czerwień przed
 * K11: `lib/kadry/bhp/przypomnienia` nie ma.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const WPIS = '44444444-4444-4444-8444-444444444444';
const wpis = (extra: Partial<OczekujacyWpisBhp> = {}): OczekujacyWpisBhp => ({
  tenantId: TENANT, wpisId: WPIS, rodzaj: 'badanie_okresowe', wazneDo: '2026-03-09', ...extra,
});

function srodowisko(opcje: { wpisy?: OczekujacyWpisBhp[]; zajmijPada?: boolean; wyslijPada?: boolean; zamknijPada?: boolean } = {}) {
  const stan = new Map<string, 'zajete' | 'sent' | 'failed'>();
  const wyslane: { klucz: string; tresc: string; tytul: string }[] = [];
  const awarie = { zajmij: opcje.zajmijPada ?? false, wyslij: opcje.wyslijPada ?? false, zamknij: opcje.zamknijPada ?? false };
  const deps: PrzypomnieniaBhpDeps = {
    czyWlaczone: async () => true,
    pobierzWpisy: async () => opcje.wpisy ?? [wpis()],
    zajmij: async (klucz) => {
      if (awarie.zajmij) { awarie.zajmij = false; throw new Error('zajmij padło'); }
      if (stan.get(klucz) === 'sent') return 'duplikat';
      stan.set(klucz, 'zajete');
      return 'nowy';
    },
    wyslij: async (p) => {
      if (awarie.wyslij) { awarie.wyslij = false; throw new Error('wysylka padla'); }
      // Dostawca wysyłki deduplikuje po kluczu idempotencji.
      if (!wyslane.some((w) => w.klucz === p.klucz)) wyslane.push({ klucz: p.klucz, tresc: p.tresc, tytul: p.tytul });
    },
    zamknij: async (klucz, status) => {
      if (awarie.zamknij) { awarie.zamknij = false; throw new Error('zamknij padło'); }
      stan.set(klucz, status);
    },
  };
  return { deps, wyslane, stan };
}

describe('przypomnienia BHP', () => {
  it('na 7 dni przed końcem ważności wysyła jedno przypomnienie bez danych osobowych', async () => {
    const s = srodowisko();
    const w = await przypomnijOBhp('2026-03-02', s.deps);
    expect(w).toMatchObject({ wlaczone: true, wyslane: 1, duplikaty: 0 });
    expect(s.wyslane).toHaveLength(1);
    expect(s.wyslane[0].klucz).toBe(`kadry/${TENANT}/bhp:${WPIS}/2026-03-09/przed-7`);
    expect(s.wyslane[0].tresc).toContain('2026-03-09');
  });

  it('w dniu bez progu (np. 5 dni przed) nic nie wysyła', async () => {
    const s = srodowisko();
    const w = await przypomnijOBhp('2026-03-04', s.deps);
    expect(w.wyslane).toBe(0);
    expect(s.wyslane).toEqual([]);
  });

  it('drugie uruchomienie tego samego dnia nie dubluje (unikalny klucz wpisu)', async () => {
    const s = srodowisko();
    await przypomnijOBhp('2026-03-02', s.deps);
    const drugi = await przypomnijOBhp('2026-03-02', s.deps);
    expect(drugi).toMatchObject({ wyslane: 0, duplikaty: 1 });
    expect(s.wyslane).toHaveLength(1);
  });

  it('odnowienie (nowa data ważności) dostaje nowy klucz', async () => {
    const s = srodowisko({ wpisy: [wpis(), wpis({ wazneDo: '2029-03-09' })] });
    await przypomnijOBhp('2026-03-02', s.deps);
    expect(new Set(s.wyslane.map((w) => w.klucz)).size).toBe(s.wyslane.length);
  });

  it.each(['zajmijPada', 'wyslijPada', 'zamknijPada'] as const)('ponowienie po awarii kroku (%s) kończy się dokładnie jednym przypomnieniem', async (awaria) => {
    const s = srodowisko({ [awaria]: true });
    await expect(przypomnijOBhp('2026-03-02', s.deps)).rejects.toThrow();
    const ponowienie = await przypomnijOBhp('2026-03-02', s.deps);
    expect(ponowienie.wyslane + ponowienie.duplikaty).toBe(1);
    expect(s.wyslane).toHaveLength(1);
  });

  it('wyłącznik wyłączony: nic nie czyta ani nie wysyła; błąd odczytu przerywa zadanie (I-17)', async () => {
    const s = srodowisko();
    const pobierz = vi.fn(s.deps.pobierzWpisy);
    const wyl = await przypomnijOBhp('2026-03-02', { ...s.deps, czyWlaczone: async () => false, pobierzWpisy: pobierz });
    expect(wyl).toMatchObject({ wlaczone: false, wyslane: 0 });
    expect(pobierz).not.toHaveBeenCalled();
    await expect(przypomnijOBhp('2026-03-02', { ...s.deps, czyWlaczone: async () => { throw new Error('baza'); } })).rejects.toThrow('baza');
    expect(s.wyslane).toEqual([]);
  });
});
