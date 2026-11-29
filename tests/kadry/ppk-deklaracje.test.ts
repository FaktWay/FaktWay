import { beforeEach, describe, expect, it, vi } from 'vitest';

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { KadryOdmowaError } from '@/lib/kadry/osoby';
import { zapiszDeklaracjePpk } from '@/lib/kadry/ppk/deklaracje';

/**
 * K12: zapis deklaracji PPK pracownika (I-9, I-11, I-17). Tabela
 * `kadry_ppk_deklaracje` (00305) trzyma tylko status, daty i dodatkowe stopy:
 * żadnych danych osobowych, kwot ani nazwiska instytucji. Czerwień przed K12:
 * `lib/kadry/ppk/deklaracje` nie istnieje.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const PRACOWNIK = '33333333-3333-4333-8333-333333333333';
const kontekst = { tenantId: TENANT };

function atrapa(error: { code: string; message: string } | null = null) {
  const wiersze: Record<string, unknown>[] = [];
  const klient = {
    from(tabela: string) {
      return {
        upsert: (wiersz: Record<string, unknown>, opcje: unknown) => {
          wiersze.push({ tabela, opcje, ...wiersz });
          return Promise.resolve({ error });
        },
      };
    },
  };
  return { klient: klient as never, wiersze };
}

const poprawna = { pracownikId: PRACOWNIK, status: 'zapisany' as const, wplatyOd: '2026-04-01', dataRezygnacji: null, dodatkowaPracownikaPb: 50, dodatkowaPracodawcyPb: 0, obnizonaPracownikaPb: null };

beforeEach(() => {
  wlaczone.wartosc = true;
});

describe('zapis deklaracji PPK', () => {
  it('zapisuje status, daty i stopy; jeden wiersz na pracownika', async () => {
    const a = atrapa();
    await zapiszDeklaracjePpk(a.klient, kontekst, poprawna);
    expect(a.wiersze[0]).toMatchObject({ tabela: 'kadry_ppk_deklaracje', tenant_id: TENANT, pracownik_id: PRACOWNIK, status: 'zapisany', wplaty_od: '2026-04-01', wplata_dod_pracownika_pb: 50, wplata_dod_pracodawcy_pb: 0, obnizona_pracownika_pb: null });
    expect(a.wiersze[0].opcje).toEqual({ onConflict: 'pracownik_id' });
    expect(Object.keys(a.wiersze[0]).sort()).toEqual(['data_rezygnacji', 'obnizona_pracownika_pb', 'opcje', 'pracownik_id', 'status', 'tabela', 'tenant_id', 'wplata_dod_pracodawcy_pb', 'wplata_dod_pracownika_pb', 'wplaty_od']);
  });

  it('zły status, brak daty przystąpienia, rezygnacja bez daty i ułamkowa stopa to odmowa z wyjściem', async () => {
    for (const zle of [
      { status: 'chyba' },
      { wplatyOd: null },
      { status: 'zrezygnowal' as const, dataRezygnacji: null },
      { dodatkowaPracownikaPb: 0.5 },
      { wplatyOd: '2026-02-30' },
    ]) {
      const a = atrapa();
      const blad = (await zapiszDeklaracjePpk(a.klient, kontekst, { ...poprawna, ...zle } as never).catch((e) => e)) as KadryOdmowaError;
      expect(blad).toBeInstanceOf(KadryOdmowaError);
      expect(blad.komunikat).toMatch(/PPK/);
      expect(blad.operator.length).toBeGreaterThan(10);
      expect(a.wiersze).toEqual([]);
    }
  });

  it('błąd bazy to odmowa z wyjściem, wyłączony obszar nie zapisuje niczego', async () => {
    const blad = (await zapiszDeklaracjePpk(atrapa({ code: '23514', message: 'x' }).klient, kontekst, poprawna).catch((e) => e)) as KadryOdmowaError;
    expect(blad.kod).toBe('blad_bazy');
    wlaczone.wartosc = false;
    const a = atrapa();
    const wylaczone = (await zapiszDeklaracjePpk(a.klient, kontekst, poprawna).catch((e) => e)) as KadryOdmowaError;
    expect(wylaczone.kod).toBe('kadry_wylaczone');
    expect(a.wiersze).toEqual([]);
  });
});
