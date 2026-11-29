import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Badania lekarskie i szkolenia BHP w kartotece pracownika (plan kadr i płac,
 * K11, R2; inwarianty I-1, I-4, I-9, I-11, I-15, I-17). Zapisujemy tylko
 * rodzaj, datę wykonania i datę ważności: żadnego wyniku ani orzeczenia (dane
 * o zdrowiu dopiero po pytaniu 11). Terminów ważności nie liczymy z przepisów:
 * wpisuje je klient z zaświadczenia. Czerwień przed K11: `lib/kadry/bhp` nie ma.
 */
const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { KadryOdmowaError } from '@/lib/kadry/osoby';
import { brakiWKartotece, ocenWpisBhp, trescPrzypomnieniaBhp, zapiszWpisBhp } from '@/lib/kadry/bhp/badania';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PRACOWNIK = '33333333-3333-4333-8333-333333333333';
const kontekst = { tenantId: TENANT };

function atrapa(error: { code: string; message: string } | null = null) {
  const wiersze: Record<string, unknown>[] = [];
  const klient = {
    from(tabela: string) {
      return {
        insert: (wiersz: Record<string, unknown>) => {
          wiersze.push({ tabela, ...wiersz });
          return Promise.resolve({ error });
        },
      };
    },
  };
  return { klient: klient as never, wiersze };
}

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('zapis wpisu BHP', () => {
  it('zapisuje rodzaj, daty i firmę; nie zapisuje niczego o wyniku', async () => {
    const a = atrapa();
    const w = await zapiszWpisBhp(a.klient, kontekst, {
      pracownikId: PRACOWNIK, rodzaj: 'badanie_okresowe', dataWykonania: '2026-03-02', wazneDo: '2029-03-02',
    });
    expect(w.wpisId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.wiersze[0]).toMatchObject({
      tabela: 'kadry_badania_bhp', tenant_id: TENANT, pracownik_id: PRACOWNIK, rodzaj: 'badanie_okresowe',
      data_wykonania: '2026-03-02', wazne_do: '2029-03-02',
    });
    expect(Object.keys(a.wiersze[0]).sort()).toEqual(['data_wykonania', 'id', 'pracownik_id', 'rodzaj', 'tabela', 'tenant_id', 'wazne_do']);
  });

  it('okresowe bez daty ważności to odmowa z wyjściem (I-9), wstępne bez daty przechodzi', async () => {
    const a = atrapa();
    const blad = (await zapiszWpisBhp(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'szkolenie_bhp_okresowe', dataWykonania: '2026-03-02' }).catch((e) => e)) as KadryOdmowaError;
    expect(blad).toBeInstanceOf(KadryOdmowaError);
    expect(blad.kod).toBe('brak_daty_waznosci');
    expect(blad.komunikat).toMatch(/szkolenia/i);
    expect(a.wiersze).toEqual([]);
    await expect(zapiszWpisBhp(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'badanie_wstepne', dataWykonania: '2026-03-02' })).resolves.toBeDefined();
  });

  it('złe daty i ważność przed wykonaniem to odmowa', async () => {
    const a = atrapa();
    for (const w of [
      { dataWykonania: '2026-02-30' },
      { dataWykonania: '2026-03-02', wazneDo: '2026-03-01' },
      { dataWykonania: '2026-03-02', wazneDo: 'jutro' },
    ]) {
      const blad = (await zapiszWpisBhp(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'badanie_okresowe', wazneDo: '2029-01-01', ...w }).catch((e) => e)) as KadryOdmowaError;
      expect(blad).toBeInstanceOf(KadryOdmowaError);
      expect(blad.kod).toBe('zle_daty');
    }
    expect(a.wiersze).toEqual([]);
  });

  it('wyłączony moduł nie zapisuje; błąd odczytu wyłącznika też nie (I-17)', async () => {
    const a = atrapa();
    wlaczone.wartosc = false;
    const blad = (await zapiszWpisBhp(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'badanie_wstepne', dataWykonania: '2026-03-02' }).catch((e) => e)) as KadryOdmowaError;
    expect(blad.kod).toBe('kadry_wylaczone');
    wlaczone.wartosc = new Error('baza padła');
    await expect(zapiszWpisBhp(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'badanie_wstepne', dataWykonania: '2026-03-02' })).rejects.toThrow('baza padła');
    expect(a.wiersze).toEqual([]);
  });

  it('błąd bazy to odmowa z wyjściem, bez surowego komunikatu', async () => {
    const a = atrapa({ code: '23514', message: 'pracownik spoza firmy' });
    const blad = (await zapiszWpisBhp(a.klient, kontekst, { pracownikId: PRACOWNIK, rodzaj: 'badanie_wstepne', dataWykonania: '2026-03-02' }).catch((e) => e)) as KadryOdmowaError;
    expect(blad.kod).toBe('blad_bazy');
    expect(blad.komunikat).not.toMatch(/spoza firmy|23514/);
    expect(blad.operator).toMatch(/kadry_badania_bhp/);
  });
});

describe('ocena wpisu (czysta funkcja, daty z wpisu klienta)', () => {
  const wpis = (wazneDo: string | null) => ({ id: 'w1', rodzaj: 'badanie_okresowe' as const, dataWykonania: '2026-01-01', wazneDo });

  it('ok, wkrótce, po terminie, bez terminu', () => {
    expect(ocenWpisBhp(wpis('2027-01-01'), '2026-03-02')).toMatchObject({ status: 'ok' });
    expect(ocenWpisBhp(wpis('2026-03-20'), '2026-03-02')).toMatchObject({ status: 'wkrotce', dniDoKonca: 18 });
    expect(ocenWpisBhp(wpis('2026-03-02'), '2026-03-02')).toMatchObject({ status: 'wkrotce', dniDoKonca: 0 });
    expect(ocenWpisBhp(wpis('2026-03-01'), '2026-03-02')).toMatchObject({ status: 'po_terminie', dniDoKonca: -1 });
    expect(ocenWpisBhp(wpis(null), '2026-03-02')).toMatchObject({ status: 'bez_terminu' });
  });

  it('brakiWKartotece wskazuje wpisy, których nie ma, bez twierdzenia o obowiązku', () => {
    expect(brakiWKartotece([])).toEqual(['badanie_wstepne', 'szkolenie_bhp_wstepne']);
    expect(brakiWKartotece([{ rodzaj: 'badanie_wstepne' }])).toEqual(['szkolenie_bhp_wstepne']);
    expect(brakiWKartotece([{ rodzaj: 'badanie_wstepne' }, { rodzaj: 'szkolenie_bhp_wstepne' }])).toEqual([]);
  });

  it('treść przypomnienia nie ma danych osobowych, porad ani długich myślników (I-11, I-15)', () => {
    for (const dni of [30, 7, 1, 0]) {
      const t = trescPrzypomnieniaBhp('badanie_okresowe', '2026-03-20', dni);
      expect(`${t.tytul} ${t.tresc}`).not.toMatch(/zapłać|zalecamy|radzimy|—|–|PESEL/i);
      expect(t.tresc).toContain('2026-03-20');
    }
  });
});
