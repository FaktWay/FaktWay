import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KADRY_KLUCZ_ENV } from '@/lib/kadry/dane-osobowe';

/**
 * I-14, I-17, I-9 (plan kadr i płac, K2) na warstwie zapisu `lib/kadry/osoby.ts`
 * z atrapą klienta bazy (tylko baza jest udawana; szyfrowanie i walidacja są prawdziwe).
 * Wpis w `audit_logs` robi wyzwalacz bazy (00298), co sprawdza `tests/rls-kadry-izolacja.test.ts`.
 */

const wlaczone = vi.hoisted(() => ({ wartosc: true as boolean | Error }));
vi.mock('@/lib/kadry/wylacznik', () => ({
  czyKadryWlaczone: async () => {
    if (wlaczone.wartosc instanceof Error) throw wlaczone.wartosc;
    return wlaczone.wartosc;
  },
}));

import { KadryOdmowaError, odczytajDaneOsoby, zapiszOsobe, zapiszUmowe } from '@/lib/kadry/osoby';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OSOBA = '22222222-2222-4222-8222-222222222222';
const kontekst = { tenantId: TENANT };

interface Wywolanie { tabela: string; operacja: string; wiersz?: Record<string, unknown> }

function atrapa(odpowiedz: { data?: unknown; error?: { code: string; message: string } | null } = {}) {
  const wywolania: Wywolanie[] = [];
  const klient = {
    from(tabela: string) {
      const rekord: Wywolanie = { tabela, operacja: '' };
      wywolania.push(rekord);
      const lancuch: Record<string, unknown> = {};
      const wynik = () => Promise.resolve({ data: odpowiedz.data ?? null, error: odpowiedz.error ?? null });
      Object.assign(lancuch, {
        insert: (wiersz: Record<string, unknown>) => { rekord.operacja = 'insert'; rekord.wiersz = wiersz; return lancuch; },
        update: (wiersz: Record<string, unknown>) => { rekord.operacja = 'update'; rekord.wiersz = wiersz; return lancuch; },
        select: () => { if (!rekord.operacja) rekord.operacja = 'select'; return lancuch; },
        eq: () => lancuch,
        maybeSingle: wynik,
        single: wynik,
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => wynik().then(ok, ko),
      });
      return lancuch;
    },
  };
  return { klient: klient as never, wywolania };
}

const wejscie = {
  imie: 'Jan',
  nazwisko: 'Testowynazwiskowski',
  dane: { pesel: '44051401359', adres: 'ul. Testowa 5, 00-001 Warszawa', rachunek: 'PL61109010140000071219812874' },
  oswiadczenia: { innyTytul: 'brak' as const, uczenStudent: false, emerytRencista: false },
};

beforeEach(() => {
  wlaczone.wartosc = true;
  process.env[KADRY_KLUCZ_ENV] = 'k'.repeat(40);
});

describe('zapis osoby (K2)', () => {
  it('do bazy idzie szyfrogram, bez jawnego PESEL, adresu i rachunku', async () => {
    const { klient, wywolania } = atrapa({ data: { id: OSOBA } });
    const wynik = await zapiszOsobe(klient, kontekst, wejscie);
    expect(wynik.osobaId).toMatch(/^[0-9a-f-]{36}$/);
    const wiersz = wywolania.find((w) => w.operacja === 'insert')!.wiersz!;
    expect(wiersz.tenant_id).toBe(TENANT);
    expect(wiersz.id).toBe(wynik.osobaId);
    const tekst = JSON.stringify(wiersz);
    for (const jawne of ['44051401359', 'ul. Testowa', 'PL61109010140000071219812874']) expect(tekst).not.toContain(jawne);
    expect(typeof wiersz.dane_osobowe_enc).toBe('string');
  });

  it('osoba bez oświadczeń zapisuje się z NULL (brak oświadczenia to brak kwoty dopiero w rachunku, K3)', async () => {
    const { klient, wywolania } = atrapa({ data: { id: OSOBA } });
    await zapiszOsobe(klient, kontekst, { ...wejscie, oswiadczenia: undefined });
    const wiersz = wywolania.find((w) => w.operacja === 'insert')!.wiersz!;
    expect(wiersz).toMatchObject({ inny_tytul: null, uczen_student: null, emeryt_rencista: null });
  });

  it('wyłącznik wyłączony: żadnego dotknięcia bazy, komunikat z wyjściem (I-17)', async () => {
    wlaczone.wartosc = false;
    const { klient, wywolania } = atrapa();
    await expect(zapiszOsobe(klient, kontekst, wejscie)).rejects.toMatchObject({ kod: 'kadry_wylaczone' });
    await expect(zapiszUmowe(klient, kontekst, { osobaId: OSOBA, typ: 'zlecenie', dataZawarcia: '2026-03-01', dataOd: '2026-03-01' })).rejects.toBeInstanceOf(KadryOdmowaError);
    await expect(odczytajDaneOsoby(klient, kontekst, OSOBA)).rejects.toBeInstanceOf(KadryOdmowaError);
    expect(wywolania).toHaveLength(0);
  });

  it('błąd odczytu wyłącznika to odmowa, nie zapis (nie wiem, to nie tak)', async () => {
    wlaczone.wartosc = new Error('baza niedostępna');
    const { klient, wywolania } = atrapa();
    await expect(zapiszOsobe(klient, kontekst, wejscie)).rejects.toThrow();
    expect(wywolania).toHaveLength(0);
  });

  it('I-9: brak klucza szyfrowania, zły PESEL i brak oświadczeń to odmowa z nazwą dokumentu i wyjściem, bez zapisu', async () => {
    const { klient, wywolania } = atrapa();
    delete process.env[KADRY_KLUCZ_ENV];
    await expect(zapiszOsobe(klient, kontekst, wejscie)).rejects.toMatchObject({ kod: 'brak_klucza' });
    process.env[KADRY_KLUCZ_ENV] = 'k'.repeat(40);
    await expect(zapiszOsobe(klient, kontekst, { ...wejscie, dane: { ...wejscie.dane, pesel: '44051401358' } })).rejects.toMatchObject({ kod: 'zly_pesel' });
    await expect(zapiszOsobe(klient, kontekst, { ...wejscie, dane: { adres: 'x' } })).rejects.toMatchObject({ kod: 'brak_identyfikatora' });
    const blad = (await zapiszOsobe(klient, kontekst, { ...wejscie, dane: { ...wejscie.dane, pesel: '1' } }).catch((e) => e)) as KadryOdmowaError;
    expect(blad.komunikat).toMatch(/zleceniobiorc/i);
    expect(blad.komunikat).not.toContain('44051401359');
    expect(wywolania.filter((w) => w.operacja === 'insert')).toHaveLength(0);
  });

  it('komunikat odmowy nie zawiera danych osobowych, a ma ścieżkę operatora przy braku klucza', async () => {
    const { klient } = atrapa();
    delete process.env[KADRY_KLUCZ_ENV];
    const blad = (await zapiszOsobe(klient, kontekst, wejscie).catch((e) => e)) as KadryOdmowaError;
    expect(blad.komunikat).not.toContain('Testowynazwiskowski');
    expect(blad.operator).toContain(KADRY_KLUCZ_ENV);
  });
});

describe('zapis umowy (K2)', () => {
  it('zapisuje umowę w groszach i bez danych osoby', async () => {
    const { klient, wywolania } = atrapa({ data: { id: 'u1' } });
    await zapiszUmowe(klient, kontekst, { osobaId: OSOBA, typ: 'dzielo', dataZawarcia: '2026-03-01', dataOd: '2026-03-01', kwotaUstalonaGr: 123456, prawaAutorskie: true });
    const wiersz = wywolania.find((w) => w.operacja === 'insert')!.wiersz!;
    expect(wiersz).toMatchObject({ tenant_id: TENANT, osoba_id: OSOBA, typ: 'dzielo', kwota_ustalona_gr: 123456, prawa_autorskie: true });
  });

  it('kwota z ułamkiem, ujemna i prawa autorskie przy zleceniu to odmowa przed bazą (I-1)', async () => {
    const { klient, wywolania } = atrapa();
    const baza = { osobaId: OSOBA, typ: 'zlecenie' as const, dataZawarcia: '2026-03-01', dataOd: '2026-03-01' };
    await expect(zapiszUmowe(klient, kontekst, { ...baza, kwotaUstalonaGr: 10.5 })).rejects.toMatchObject({ kod: 'zla_kwota' });
    await expect(zapiszUmowe(klient, kontekst, { ...baza, kwotaUstalonaGr: -1 })).rejects.toMatchObject({ kod: 'zla_kwota' });
    await expect(zapiszUmowe(klient, kontekst, { ...baza, prawaAutorskie: true })).rejects.toMatchObject({ kod: 'prawa_autorskie_tylko_dzielo' });
    await expect(zapiszUmowe(klient, kontekst, { ...baza, dataDo: '2026-02-01' })).rejects.toMatchObject({ kod: 'zle_daty' });
    expect(wywolania).toHaveLength(0);
  });
});
