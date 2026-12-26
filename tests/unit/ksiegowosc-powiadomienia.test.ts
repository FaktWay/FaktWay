import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JobContext } from '@/lib/jobs/registry';
import { BLAD_ODCZYTU_VAT } from '@/lib/ksiegowosc/vat-dane';

/**
 * Crony modułu księgowości (plan księgowości JDG, K5, sekcja 9): push
 * „rozliczenie wyliczone” i przypomnienia o terminach. Atrapy dla bazy,
 * pusha, maila, wyłącznika i odczytu miesiąca; idempotencja
 * (`tax_notifications`, 00169), plan terminów i treści są prawdziwe.
 * UNIQUE i RLS tabeli sprawdza `tests/rls-ksiegowosc-powiadomienia.test.ts`.
 */

const mocks = vi.hoisted(() => ({
  dzis: '2026-11-02',
  pilot: ['t1'] as string[],
  wlaczony: true,
  dane: null as unknown,
  profil: [] as unknown[],
  wpisy: new Map<string, Record<string, unknown>>(),
  pushe: [] as { tenantId: string; type: string; payload: Record<string, unknown> }[],
  maile: [] as { email: string; payload: Record<string, unknown>; opcje: Record<string, unknown> }[],
  bladPusha: null as Error | null,
  odczytyFirm: 0,
  zwolnienie: null as string | null,
  vatWKodzie: true,
  // Dzwonek w aplikacji (krok 8.1 planu kompletnej aplikacji, część 2, 00188).
  dzwonek: [] as { fn: string; args: Record<string, unknown> }[],
  bladDzwonka: null as { message: string } | null,
  // F11-B5: wysyłki JPK_V7M (jpk_submissions) w atrapie bazy; `bladJpk` = błąd odczytu.
  wysylkiJpk: [] as Record<string, unknown>[],
  bladJpk: null as { message: string } | null,
  odczytyJpk: 0,
}));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/format/warsaw-date', async (orig) => ({
  ...(await orig<typeof import('@/lib/format/warsaw-date')>()),
  todayInWarsaw: () => mocks.dzis,
}));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({
  czyKsiegowoscWlaczona: async () => ({ wlaczony: mocks.wlaczony }),
  statusObszaru: (obszar: string) => ({ wlaczony: obszar !== 'vat' || mocks.vatWKodzie }),
}));
vi.mock('@/lib/invoices/vat-exemption', async (orig) => ({
  ...(await orig<typeof import('@/lib/invoices/vat-exemption')>()),
  readTenantVatExemption: async () => mocks.zwolnienie,
}));
vi.mock('@/lib/ksiegowosc/ten-miesiac-dane', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/ten-miesiac-dane')>()),
  czytajTenMiesiac: async () => mocks.dane,
}));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => mocks.profil,
}));
// Firma bez biura; miesiąc, który prowadzi biuro, sprawdza tests/unit/biuro-widok-kwot.test.tsx (Z-112).
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<typeof import('@/lib/biuro/widok-kwot')>()), miesiacProwadziBiuro: async () => false }));
vi.mock('@/lib/push/sender', () => ({
  sendPushToTenant: async (tenantId: string, type: string, payload: Record<string, unknown>) => {
    if (mocks.bladPusha) throw mocks.bladPusha;
    mocks.pushe.push({ tenantId, type, payload });
    return { sent: 1, failed: 0 };
  },
}));
vi.mock('@/lib/email/send', () => ({
  sendTerminRozliczeniaEmail: async (email: string, payload: Record<string, unknown>, opcje: Record<string, unknown>) => {
    mocks.maile.push({ email, payload, opcje });
    return { sent: true, messageId: 'm1' };
  },
}));

const klucz = (w: Record<string, unknown>) => `${w.tenant_id}|${w.rozliczenie}|${w.etap}`;

/** Atrapa bazy: tax_notifications z UNIQUE (tenant_id, rozliczenie, etap) w pamięci. */
const baza = {
  from: (tabela: string) => {
    if (tabela === 'tenant_feature_flags') {
      mocks.odczytyFirm++;
      const l = { select: () => l, eq: () => l, limit: async () => ({ data: mocks.pilot.map((tenant_id) => ({ tenant_id })), error: null }) };
      return l;
    }
    if (tabela === 'memberships') {
      // Z-154: lista właścicieli i administratorów, a potem firmy odbiorcy; w obu jest jeden wiersz.
      const l: Record<string, unknown> = {};
      let dalsza = false;
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) l[m] = () => l;
      l.gt = () => ((dalsza = true), l);
      l.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: dalsza ? [] : [{ id: 'm1', user_id: 'u1', role: 'owner', joined_at: '2026-01-01T00:00:00Z', organization_id: 'f1' }], error: null }).then(ok);
      return l;
    }
    if (tabela === 'jpk_submissions') {
      mocks.odczytyJpk++;
      const l: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'order']) l[m] = () => l;
      l.limit = async () => (mocks.bladJpk ? { data: null, error: mocks.bladJpk } : { data: mocks.wysylkiJpk, error: null });
      return l;
    }
    if (tabela === 'global_feature_flags') {
      // Flaga `biuroEnabled` bez wiersza, czyli wyłączona: firmy z biurem sprawdza ksiegowosc-terminy-klient-biura.test.ts (Z-138).
      const l = { select: () => l, eq: () => l, maybeSingle: async () => ({ data: null, error: null }) };
      return l;
    }
    if (tabela !== 'tax_notifications') throw new Error(`nieoczekiwana tabela ${tabela}`);
    return {
      insert: async (w: Record<string, unknown>) => {
        if (mocks.wpisy.has(klucz(w))) return { error: { code: '23505', message: 'duplicate key' } };
        mocks.wpisy.set(klucz(w), { ...w });
        return { error: null };
      },
      update: (zmiana: Record<string, unknown>) => {
        const filtry: Record<string, unknown> = {};
        let statusy: string[] | null = null;
        const wykonaj = () => {
          const wpis = mocks.wpisy.get(klucz(filtry));
          if (!wpis || (statusy && !statusy.includes(String(wpis.status)))) return [];
          Object.assign(wpis, zmiana);
          return [{ id: klucz(filtry) }];
        };
        const b: Record<string, unknown> = {
          eq: (k: string, v: unknown) => ((filtry[k] = v), b),
          in: (_k: string, l: string[]) => ((statusy = l), b),
          select: async () => ({ data: wykonaj(), error: null }),
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: (wykonaj(), null), error: null }).then(ok),
        };
        return b;
      },
    };
  },
  auth: { admin: { getUserById: async () => ({ data: { user: { email: 'wlasciciel@faktway.test' } }, error: null }) } },
  // Zapis w dzwonku (00188): UNIQUE i ON CONFLICT sprawdza test na bazie, tu tylko wywołanie.
  rpc: async (fn: string, args: Record<string, unknown>) => {
    mocks.dzwonek.push({ fn, args });
    return mocks.bladDzwonka ? { data: null, error: mocks.bladDzwonka } : { data: 1, error: null };
  },
};
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => baza }));

const { runKsiegowoscMiesiac } = await import('@/lib/jobs/runners/ksiegowosc-miesiac');
const { PONOWIENIA_TERMINOW, runKsiegowoscTerminy } = await import('@/lib/jobs/runners/ksiegowosc-terminy');

const ctx = { step: { run: (_n: string, fn: () => unknown) => fn() }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as JobContext;

const PROFIL = { id: 'p1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'pelny', zusOd: null, chorobowe: true, nrsZus: null, najem: false };
const H = 'a'.repeat(64);
const pozycja = (rodzaj: string, kwotaGr: number) => ({ ok: true, rodzaj, kwotaGr, termin: null, wejscia: {}, wejsciaHash: H });
const POLICZONE = {
  ok: true,
  wynik: { profil: PROFIL },
  pozycje: [pozycja('ryczalt', 153_600), pozycja('zus_spoleczne', 192_676), pozycja('zdrowotna', 83_058)],
  parametryWersja: 'x',
  rozliczenia: [],
};

beforeEach(() => {
  mocks.dzis = '2026-11-02';
  mocks.pilot = ['t1'];
  mocks.wlaczony = true;
  mocks.dane = POLICZONE;
  mocks.profil = [PROFIL];
  mocks.wpisy = new Map();
  mocks.pushe = [];
  mocks.maile = [];
  mocks.bladPusha = null;
  mocks.odczytyFirm = 0;
  mocks.zwolnienie = null;
  mocks.vatWKodzie = true;
  mocks.dzwonek = [];
  mocks.bladDzwonka = null;
  mocks.wysylkiJpk = [];
  mocks.bladJpk = null;
  mocks.odczytyJpk = 0;
  process.env.JPK_MF_ENV = 'test';
});

describe('F11-B1: składki społeczne po końcu ulgi na start', () => {
  // Profil bez nowej wersji: „ulga na start” od 1.01.2026 trwa 6 miesięcy
  // (art. 18 ust. 1 Prawa przedsiębiorców), więc za lipiec silnik daje brak
  // składek społecznych. Przypomnienie nie może ich wtedy pominąć po cichu.
  const brak = { ok: false, rodzaj: 'zus_spoleczne', brak: 'Etap „Ulga na start” trwał do 30.06.2026. Dodaj nową wersję ustawień ZUS.' };

  it('lipiec po uldze: przypomnienie wymienia składki społeczne (bez kwoty), a nie tylko ryczałt i zdrowotną', async () => {
    mocks.dzis = '2026-08-15';
    mocks.profil = [{ ...PROFIL, zusEtap: 'ulga_na_start', zusOd: '2026-01-01' }];
    mocks.dane = { ...POLICZONE, pozycje: [pozycja('ryczalt', 120_000), brak, pozycja('zdrowotna', 49_835)], brakSkladekSpolecznych: true };
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ terminy: 1, wyslane: 1 });
    expect(mocks.pushe[0].payload.body).toContain('składki społeczne');
  });

  it('w trakcie ulgi silnik liczy 0 zł: bez przypomnienia o składkach społecznych (jak dotąd)', async () => {
    mocks.dzis = '2026-03-15';
    mocks.profil = [{ ...PROFIL, zusEtap: 'ulga_na_start', zusOd: '2026-01-01' }];
    mocks.dane = { ...POLICZONE, pozycje: [pozycja('ryczalt', 120_000), pozycja('zus_spoleczne', 0), pozycja('zdrowotna', 49_835)] };
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
    expect(mocks.pushe[0].payload.body).not.toContain('składki społeczne');
  });
});

describe('Z-021: podpis pod składką zdrowotną za styczeń, przez oba zadania', () => {
  const wyslane = async (forma: string) => {
    mocks.profil = [{ ...PROFIL, forma, stawkaDomyslna: forma === 'ryczalt' ? 1200 : null }];
    mocks.dane = { ...POLICZONE, wynik: { profil: { forma } }, pozycje: [pozycja('zdrowotna', 49_835)] };
    mocks.dzis = '2027-02-02';
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ miesiac: '2027-01', wyslane: 1 });
    mocks.dzis = '2027-02-17';
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
    expect([mocks.pushe.length, mocks.maile.length, mocks.dzwonek.length]).toEqual([2, 1, 1]);
    return [...mocks.pushe.map((p) => p.payload), mocks.maile[0].payload, mocks.dzwonek[0].args].map((x) => JSON.stringify(x));
  };

  it('ryczałt: stawki nowego roku, bez roku składkowego', async () => {
    for (const t of await wyslane('ryczalt')) {
      expect(t).toContain('stawek na 2027 r.');
      expect(t).not.toContain('roku składkowego');
    }
  });

  it.each(['skala', 'liniowy'])('%s: rok składkowy od lutego 2026 r. do stycznia 2027 r.', async (forma) => {
    for (const t of await wyslane(forma)) expect(t).toContain('roku składkowego od lutego 2026 r. do stycznia 2027 r.');
  });
});

describe('FZ-030: brak w szkicu po zatwierdzeniu, przez cały runner', () => {
  // Ryczałt za październik zatwierdzony (1536 zł), potem bieżące dane dają przy nim brak: push, mail i dzwonek
  // wymieniają ryczałt bez kwoty zatwierdzonej wersji, bo „Ten miesiąc” pokazuje brak.
  const zatwierdzona = {
    id: 'r1', miesiac: '2026-10', rodzaj: 'ryczalt', wersja: 1, kwotaGr: 153_600, termin: '2026-11-20', status: 'zatwierdzone',
    wejsciaHash: H, zatwierdzoneO: '2026-11-02T10:00:00Z', zaplaconeO: null, spoleczneBezFpGr: 0, reczna: false,
  };
  const brak = { ok: false, rodzaj: 'ryczalt', termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' };

  it('push, mail i dzwonek wymieniają ryczałt bez kwoty zatwierdzonej wersji', async () => {
    mocks.dzis = '2026-11-15';
    mocks.dane = { ...POLICZONE, pozycje: [brak, pozycja('zus_spoleczne', 192_676), pozycja('zdrowotna', 83_058)], rozliczenia: [zatwierdzona] };
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
    expect(mocks.pushe[0].payload.body).toContain('ryczałt');
    // Treść maila i wpisu w dzwonku sprawdzamy niżej, więc najpierw to, że oba wyszły.
    expect(mocks.maile).toHaveLength(1);
    expect(mocks.dzwonek).toHaveLength(1);
    const teksty = [JSON.stringify(mocks.pushe[0].payload), JSON.stringify(mocks.maile.map((m) => m.payload)), JSON.stringify(mocks.dzwonek.map((d) => d.args))];
    for (const t of teksty) expect(t).not.toMatch(/1[\s\u00a0\u202f]?536,00/);
  });

  describe('D32: błąd odczytu danych VAT', () => {
    const bladVat = { ok: false, rodzaj: 'vat', termin: null, brak: BLAD_ODCZYTU_VAT };
    const zBledemVat = { ...POLICZONE, pozycje: [...POLICZONE.pozycje, bladVat], rozliczenia: [] };

    it('20.11 (VAT za październik, termin 25.11): bez przypomnienia bez kwoty, zadanie do ponowienia; po udanym odczycie jedno przypomnienie z kwotą', async () => {
      mocks.dzis = '2026-11-20';
      mocks.dane = zBledemVat;
      await expect(runKsiegowoscTerminy(ctx)).rejects.toThrow('do ponowienia');
      expect([mocks.pushe, mocks.maile, mocks.dzwonek, mocks.wpisy.size]).toEqual([[], [], [], 0]);

      mocks.dane = { ...POLICZONE, pozycje: [...POLICZONE.pozycje, pozycja('vat', 374_500)] };
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
      expect([mocks.pushe.length, mocks.maile.length, [...mocks.wpisy.keys()]]).toEqual([1, 1, ['t1|2026-10|termin-5:2026-11-25']]);
      expect(String(mocks.pushe[0].payload.body)).toMatch(/VAT 3\s?745,00 zł/);
    });

    it('15.11 (ryczałt i ZUS, termin 20.11): błąd odczytu VAT niczego nie zatrzymuje', async () => {
      mocks.dzis = '2026-11-15';
      mocks.dane = zBledemVat;
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
      expect(String(mocks.pushe[0].payload.body)).toContain('ryczałt');
      expect(String(mocks.pushe[0].payload.body)).not.toContain('VAT');
    });

    it('ostatnia próba (stały błąd odczytu): przypomnienie o VAT bez kwoty i wpis w Sentry, nie utrata etapu', async () => {
      const Sentry = await import('@sentry/nextjs');
      vi.mocked(Sentry.captureException).mockClear();
      mocks.dzis = '2026-11-20';
      mocks.dane = zBledemVat;
      expect(await runKsiegowoscTerminy({ ...ctx, attempt: PONOWIENIA_TERMINOW })).toMatchObject({ wyslane: 1 });
      expect(String(mocks.pushe[0].payload.body)).toContain('Bez oznaczonej zapłaty: VAT.');
      expect(mocks.wpisy.get('t1|2026-10|termin-5:2026-11-25')).toMatchObject({ status: 'sent' });
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('po ponowieniach') }),
        expect.objectContaining({ extra: expect.objectContaining({ krok: 'vat-ostatnia-proba' }) }),
      );
      // Przedostatnia próba nadal czeka na ponowienie.
      mocks.wpisy = new Map();
      await expect(runKsiegowoscTerminy({ ...ctx, attempt: PONOWIENIA_TERMINOW - 1 })).rejects.toThrow('do ponowienia');
    });

    it('ostatnia próba przy VAT oznaczonym jako zapłacony: bez zdania po zapłacie (błąd odczytu to nie brak z danych), wpis w Sentry', async () => {
      const Sentry = await import('@sentry/nextjs');
      vi.mocked(Sentry.captureException).mockClear();
      mocks.dzis = '2026-11-20';
      const zaplaconyVat = {
        id: 'v1', miesiac: '2026-10', rodzaj: 'vat', wersja: 1, kwotaGr: 374_500, termin: '2026-11-25', status: 'zaplacone',
        wejsciaHash: H, zatwierdzoneO: '2026-11-02T10:00:00Z', zaplaconeO: '2026-11-03', spoleczneBezFpGr: 0, reczna: false,
      };
      mocks.dane = { ...zBledemVat, rozliczenia: [zaplaconyVat] };
      expect(await runKsiegowoscTerminy({ ...ctx, attempt: PONOWIENIA_TERMINOW })).toMatchObject({ wyslane: 0, pominiete: 1 });
      expect([mocks.pushe, mocks.maile, mocks.dzwonek, mocks.wpisy.size]).toEqual([[], [], [], 0]);
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('po ponowieniach') }),
        expect.objectContaining({ extra: expect.objectContaining({ krok: 'vat-ostatnia-proba' }) }),
      );
    });
  });

  it('D31: miesiąc się nie liczy w ogóle: push, mail i dzwonek wymieniają ryczałt bez kwoty zatwierdzonej wersji', async () => {
    mocks.dzis = '2026-11-15';
    mocks.dane = { ok: false, braki: ['Brak ustawień firmy w module.'], rozliczenia: [zatwierdzona] };
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
    expect([mocks.pushe.length, mocks.maile.length, mocks.dzwonek.length]).toEqual([1, 1, 1]);
    expect(String(mocks.pushe[0].payload.body)).toContain('ryczałt');
    const teksty = [JSON.stringify(mocks.pushe[0].payload), JSON.stringify(mocks.maile.map((m) => m.payload)), JSON.stringify(mocks.dzwonek.map((d) => d.args))];
    for (const t of teksty) expect(t).not.toMatch(/1\s?536,00/);
  });
});

describe('cron.ksiegowosc-miesiac', () => {
  it('push o wyliczonym październiku raz, mimo trzech dni uruchomień', async () => {
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ miesiac: '2026-10', wyslane: 1 });
    mocks.dzis = '2026-11-03';
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ wyslane: 0, duplikaty: 1 });
    expect(mocks.pushe).toHaveLength(1);
    expect(mocks.pushe[0]).toMatchObject({
      tenantId: 't1',
      type: 'ksiegowosc',
      payload: {
        title: 'Rozliczenie za październik 2026 jest wyliczone',
        url: '/reports/ten-miesiac?month=10&year=2026',
        // Z-129: tag ma firmę, więc powiadomienia dwóch firm stoją obok siebie.
        tag: 'ksiegowosc-t1-2026-10-wyliczone',
      },
    });
    expect(mocks.wpisy.get('t1|2026-10|wyliczone')).toMatchObject({ status: 'sent', wynik: { push: 1 } });
  });

  it('bez kwot (parametry czekają na księgową) i poza pilotażem: nic nie wychodzi', async () => {
    mocks.dane = { ok: false, braki: ['Stawki czekają na sprawdzenie.'], rozliczenia: [] };
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ pominiete: 1 });
    mocks.dane = POLICZONE;
    mocks.wlaczony = false;
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ pominiete: 1 });
    expect(mocks.pushe).toEqual([]);
    expect(mocks.wpisy.size).toBe(0);
  });

  it('błąd pusha: wpis „failed” i zadanie do ponowienia; ponowienie przejmuje wpis i wysyła raz', async () => {
    mocks.bladPusha = new Error('push padł');
    await expect(runKsiegowoscMiesiac(ctx)).rejects.toThrow('1 firm do ponowienia');
    expect(mocks.wpisy.get('t1|2026-10|wyliczone')).toMatchObject({ status: 'failed', blad: 'push padł' });
    mocks.bladPusha = null;
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ wyslane: 1 });
    expect(mocks.pushe).toHaveLength(1);
    expect(mocks.wpisy.get('t1|2026-10|wyliczone')).toMatchObject({ status: 'sent' });
  });
});

describe('cron.ksiegowosc-terminy', () => {
  it('5 dni przed terminem: jedno przypomnienie o ryczałcie i składkach, push i mail do właściciela, potem już nic', async () => {
    mocks.dzis = '2026-11-15';
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ terminy: 1, wyslane: 1 });
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 0, duplikaty: 1 });
    expect(mocks.pushe).toHaveLength(1);
    expect(mocks.pushe[0].payload).toMatchObject({
      title: 'Termin 20.11.2026: rozliczenie za październik 2026',
      body: 'Za 5 dni, 20.11.2026, mija termin za październik 2026. Bez oznaczonej zapłaty: ryczałt 1536,00 zł, składki społeczne 1926,76 zł, składka zdrowotna 830,58 zł. Według Twoich danych i stawek na 2026 r.',
    });
    expect(mocks.maile).toEqual([
      {
        email: 'wlasciciel@faktway.test',
        payload: { tytul: 'Termin 20.11.2026: rozliczenie za październik 2026', tresc: mocks.pushe[0].payload.body, adres: '/reports/ten-miesiac?month=10&year=2026' },
        opcje: { userId: 'u1', idempotencyKey: 'ksiegowosc/t1/2026-10/termin-5:2026-11-20' },
      },
    ]);
    expect(mocks.wpisy.get('t1|2026-10|termin-5:2026-11-20')).toMatchObject({ status: 'sent', wynik: { push: 1, mail: true } });
  });

  it('wszystko zapłacone: bez przypomnienia; skala (K7): przypomnienie o zaliczce PIT i składkach, bez ryczałtu', async () => {
    mocks.dzis = '2026-11-19';
    const zaplacone = (rodzaj: string, kwotaGr: number) => ({
      id: rodzaj,
      miesiac: '2026-10',
      rodzaj,
      wersja: 1,
      kwotaGr,
      termin: '2026-11-20',
      status: 'zaplacone',
      wejsciaHash: H,
      zatwierdzoneO: '2026-11-02T10:00:00Z',
      zaplaconeO: '2026-11-10',
      spoleczneBezFpGr: 0,
    });
    mocks.dane = { ...POLICZONE, rozliczenia: [zaplacone('ryczalt', 153_600), zaplacone('zus_spoleczne', 192_676), zaplacone('zdrowotna', 83_058)] };
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ pominiete: 1 });
    expect([mocks.pushe, mocks.maile, mocks.wpisy.size]).toEqual([[], [], 0]);
    mocks.dane = POLICZONE;
    mocks.profil = [{ ...PROFIL, forma: 'skala', stawkaDomyslna: null }];
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
    expect(mocks.pushe[0].payload.body).toContain('zaliczka PIT');
    expect(mocks.pushe[0].payload.body).not.toContain('ryczałt');
  });

  it('VAT (K7.1): 20.11 przypomnienie o VAT za październik z kwotą; firma zwolniona (art. 113) albo VAT zablokowany w kodzie: nic', async () => {
    mocks.dzis = '2026-11-20';
    mocks.dane = { ...POLICZONE, pozycje: [...POLICZONE.pozycje, pozycja('vat', 374_500)] };
    await runKsiegowoscTerminy(ctx);
    expect(mocks.pushe).toHaveLength(1);
    expect(String(mocks.pushe[0].payload.body)).toContain('VAT');
    expect(String(mocks.pushe[0].payload.body)).not.toMatch(/ryczałt|składki/);
    expect([...mocks.wpisy.keys()]).toEqual(['t1|2026-10|termin-5:2026-11-25']);

    mocks.wpisy = new Map();
    mocks.pushe = [];
    mocks.zwolnienie = 'art. 113 ust. 1';
    await runKsiegowoscTerminy(ctx);
    expect(mocks.pushe).toEqual([]);
    expect(mocks.wpisy.size).toBe(0);

    mocks.zwolnienie = null;
    mocks.vatWKodzie = false;
    await runKsiegowoscTerminy(ctx);
    expect(mocks.pushe).toEqual([]);
  });

  describe('F11-B5: JPK_V7M przy VAT 0 zł', () => {
    const wysylka = (stan: string, srodowisko = 'test', okres = '2026-10-01') => ({
      id: 'w1',
      okres,
      cel: 1,
      srodowisko,
      skrot_pliku: 'x',
      deklaracja: { P_38: 0, P_48: 0, P_51: 0, P_62: 0 },
      stan,
      numer_referencyjny: null,
      status_kod: null,
      status_opis: null,
      upo_sciezka: null,
      blad: null,
      utworzono_o: '2026-11-10T10:00:00Z',
      wyslano_o: null,
      zakonczono_o: '2026-11-10T10:05:00Z',
    });
    const zerowyVat = () => {
      mocks.dzis = '2026-11-20';
      mocks.dane = { ...POLICZONE, pozycje: [pozycja('vat', 0)] };
    };

    it('VAT 0 zł bez przyjętego JPK: przypomnienie o JPK_V7M z terminem, bez porady; raz mimo ponowienia', async () => {
      zerowyVat();
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 0, duplikaty: 1 });
      expect(mocks.pushe).toHaveLength(1);
      expect(mocks.pushe[0].payload.body).toBe(
        'Za 5 dni, 25.11.2026, mija termin za październik 2026. VAT do zapłaty za październik 2026: 0,00 zł; JPK_V7M za ten miesiąc ma ten sam termin. Według Twoich danych i stawek na 2026 r.',
      );
      expect(mocks.maile[0].opcje).toMatchObject({ idempotencyKey: 'ksiegowosc/t1/2026-10/termin-5:2026-11-25' });
      expect([...mocks.wpisy.keys()]).toEqual(['t1|2026-10|termin-5:2026-11-25']);
    });

    it('VAT 0 zł z przyjętym przez MF JPK za ten miesiąc i środowisko: bez przypomnienia', async () => {
      zerowyVat();
      mocks.wysylkiJpk = [wysylka('przyjeta')];
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ pominiete: 1 });
      expect([mocks.pushe, mocks.wpisy.size]).toEqual([[], 0]);
    });

    it('odrzucona albo przyjęta w innym środowisku: przypomnienie wychodzi', async () => {
      zerowyVat();
      mocks.wysylkiJpk = [wysylka('odrzucona'), wysylka('przyjeta', 'produkcja')];
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
    });

    it('błąd odczytu wysyłek: przypomnienie i tak wychodzi', async () => {
      zerowyVat();
      mocks.bladJpk = { message: 'baza padła' };
      expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
      expect(mocks.pushe).toHaveLength(1);
    });

    it('VAT większy od zera: bez odczytu wysyłek, zachowanie jak dotąd', async () => {
      mocks.dzis = '2026-11-20';
      mocks.dane = { ...POLICZONE, pozycje: [pozycja('vat', 374_500)] };
      mocks.wysylkiJpk = [wysylka('przyjeta')];
      await runKsiegowoscTerminy(ctx);
      expect(mocks.pushe[0].payload.body).toContain('Bez oznaczonej zapłaty: VAT 3745,00 zł.');
      expect(mocks.odczytyJpk).toBe(0);
    });
  });

  it('dzień bez terminu: zadanie kończy się bez odczytu firm', async () => {
    mocks.dzis = '2026-11-16';
    expect(await runKsiegowoscTerminy(ctx)).toEqual({ dzis: '2026-11-16', terminy: 0 });
    expect(mocks.odczytyFirm).toBe(0);
  });

  it('błąd odczytu rozliczeń: bez przypomnienia „bez zapłaty”, zadanie do ponowienia', async () => {
    mocks.dzis = '2026-11-19';
    mocks.dane = {
      ok: false,
      braki: ['Nie udało się odczytać rozliczeń, więc nie pokazujemy kwot. Strona spróbuje ponownie przy następnym otwarciu.'],
      rozliczenia: [],
    };
    await expect(runKsiegowoscTerminy(ctx)).rejects.toThrow('do ponowienia');
    expect([mocks.pushe, mocks.wpisy.size]).toEqual([[], 0]);
  });

  it('wyliczony miesiąc w uldze: push bez pozycji z kwotą zero', async () => {
    mocks.dane = { ...POLICZONE, pozycje: [pozycja('ryczalt', 120_000), pozycja('zus_spoleczne', 0), pozycja('zdrowotna', 49_835)] };
    await runKsiegowoscMiesiac(ctx);
    expect(mocks.pushe[0].payload.body).toBe(
      'Do zapłaty: ryczałt 1200,00 zł, składka zdrowotna 498,35 zł. Według Twoich danych i stawek na 2026 r. Szczegóły i zatwierdzenie są w zakładce „Ten miesiąc”.',
    );
  });

  it('parametry czekają na księgową: przypomnienie o terminie bez kwot', async () => {
    mocks.dzis = '2026-11-19';
    mocks.dane = { ok: false, braki: ['Stawki czekają na sprawdzenie.'], rozliczenia: [] };
    await runKsiegowoscTerminy(ctx);
    expect(mocks.pushe[0].payload.body).toBe(
      'Jutro, 20.11.2026, mija termin za październik 2026. Bez oznaczonej zapłaty: ryczałt, składki społeczne, składka zdrowotna.',
    );
  });
});

describe('dzwonek w aplikacji: termin podatku (krok 8.1 planu kompletnej aplikacji, część 2, 00188)', () => {
  it('po wysłanym przypomnieniu: ten sam tekst w dzwonku firmy, klucz = rozliczenie i etap; drugi przebieg bez zapisu', async () => {
    mocks.dzis = '2026-11-15';
    await runKsiegowoscTerminy(ctx);
    await runKsiegowoscTerminy(ctx);
    expect(mocks.dzwonek).toEqual([
      {
        fn: 'app_notification_publish',
        args: {
          p_tenant_id: 't1',
          p_kind: 'tax_deadline',
          p_object_key: '2026-10:termin-5:2026-11-20',
          p_title: 'Termin 20.11.2026: rozliczenie za październik 2026',
          p_body: 'Za 5 dni, 20.11.2026, mija termin za październik 2026. Bez oznaczonej zapłaty: ryczałt 1536,00 zł, składki społeczne 1926,76 zł, składka zdrowotna 830,58 zł. Według Twoich danych i stawek na 2026 r.',
          p_link: '/reports/ten-miesiac?month=10&year=2026',
        },
      },
    ]);
  });

  it('błąd zapisu w dzwonku nie przerywa przypomnienia: push i mail wyszły, wpis „sent”, bez ponowienia', async () => {
    mocks.dzis = '2026-11-15';
    mocks.bladDzwonka = { message: 'relation "app_notifications" does not exist' };
    await expect(runKsiegowoscTerminy(ctx)).resolves.toMatchObject({ wyslane: 1 });
    expect(mocks.dzwonek).toHaveLength(1);
    expect(mocks.pushe).toHaveLength(1);
    expect(mocks.wpisy.get('t1|2026-10|termin-5:2026-11-20')).toMatchObject({ status: 'sent' });
  });

  it('moduł wyłączony: bez wpisu; rozliczenie „wyliczone” (cron miesiąca) nie trafia do dzwonka', async () => {
    mocks.dzis = '2026-11-15';
    mocks.wlaczony = false;
    await runKsiegowoscTerminy(ctx);
    mocks.wlaczony = true;
    mocks.dzis = '2026-11-02';
    await runKsiegowoscMiesiac(ctx);
    expect(mocks.pushe).toHaveLength(1);
    expect(mocks.dzwonek).toEqual([]);
  });
});

describe('D63 (FZ-030): błąd odczytu poza VAT to ponowienie, ostatnia próba idzie dalej', () => {
  const bladRozliczen = { ok: false, braki: ['Nie udało się odczytać rozliczeń, więc nie pokazujemy kwot.'], rozliczenia: [], zaplatyReczne: [], bladOdczytu: true, bladOdczytuRozliczen: true };
  const bladZdrowotnej = { ok: false, rodzaj: 'zdrowotna', termin: null, brak: 'Brak KPiR za grudzień 2025, więc tej składki nie liczymy.' };
  const ostatnia = { ...ctx, attempt: PONOWIENIA_TERMINOW } as unknown as JobContext;
  const sentry = async () => {
    const Sentry = await import('@sentry/nextjs');
    vi.mocked(Sentry.captureException).mockClear();
    return vi.mocked(Sentry.captureException);
  };

  it('terminy: błąd odczytu miesiąca daje ponowienie bez wpisu i wysyłki; ostatnia próba: bez przypomnienia („bez zapłaty” byłoby nieprawdą) i wpis w Sentry', async () => {
    const captureException = await sentry();
    mocks.dzis = '2026-11-15';
    mocks.dane = bladRozliczen;
    await expect(runKsiegowoscTerminy(ctx)).rejects.toThrow('do ponowienia');
    expect([mocks.pushe, mocks.maile, mocks.dzwonek, mocks.wpisy.size]).toEqual([[], [], [], 0]);

    captureException.mockClear();
    expect(await runKsiegowoscTerminy(ostatnia)).toMatchObject({ wyslane: 0, pominiete: 1 });
    expect([mocks.pushe, mocks.maile, mocks.wpisy.size]).toEqual([[], [], 0]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('po ponowieniach') }),
      expect.objectContaining({ extra: expect.objectContaining({ krok: 'odczyt-ostatnia-proba' }) }),
    );
  });

  it('terminy: błąd profilu (rozliczenia odczytane) na ostatniej próbie wysyła przypomnienie bez kwoty, bo zapłaty są znane', async () => {
    mocks.dzis = '2026-11-15';
    mocks.dane = { ...bladRozliczen, bladOdczytuRozliczen: undefined };
    expect(await runKsiegowoscTerminy(ostatnia)).toMatchObject({ wyslane: 1 });
    expect(String(mocks.pushe[0].payload.body)).not.toMatch(/\d,\d\d zł/);
  });

  it('odmowa z przyczyną w danych (bez flagi błędu odczytu) zostaje miesiącem bez kwot, bez ponowienia', async () => {
    mocks.dzis = '2026-11-15';
    mocks.dane = { ok: false, braki: ['Brak ustawień firmy w module.'], rozliczenia: [], zaplatyReczne: [] };
    expect(await runKsiegowoscTerminy(ctx)).toMatchObject({ wyslane: 1 });
  });

  it('terminy, styczeń: błąd odczytu KPiR poprzedniego roku (składka zdrowotna) to ponowienie; ostatnia próba bez kwoty zdrowotnej i bez zdania po zapłacie', async () => {
    const captureException = await sentry();
    mocks.dzis = '2026-02-15';
    mocks.dane = { ...POLICZONE, pozycje: [pozycja('ryczalt', 153_600), pozycja('zus_spoleczne', 192_676), bladZdrowotnej], bladOdczytuPoprzedniego: true };
    await expect(runKsiegowoscTerminy(ctx)).rejects.toThrow('do ponowienia');
    expect([mocks.pushe, mocks.wpisy.size]).toEqual([[], 0]);

    captureException.mockClear();
    const zaplacona = {
      id: 'z1', miesiac: '2026-01', rodzaj: 'zdrowotna', wersja: 1, kwotaGr: 83_058, termin: '2026-02-20', status: 'zaplacone',
      wejsciaHash: H, zatwierdzoneO: '2026-02-02T10:00:00Z', zaplaconeO: '2026-02-03', spoleczneBezFpGr: 0, reczna: false,
    };
    mocks.dane = { ...(mocks.dane as object), rozliczenia: [zaplacona] };
    expect(await runKsiegowoscTerminy(ostatnia)).toMatchObject({ wyslane: 1 });
    const tresc = String(mocks.pushe[0].payload.body);
    expect(tresc).not.toContain('Z oznaczoną zapłatą');
    expect(tresc).not.toMatch(/zdrowotn/);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('KPiR poprzedniego roku') }),
      expect.objectContaining({ extra: expect.objectContaining({ krok: 'kpir-poprzedni-ostatnia-proba' }) }),
    );
  });

  it('miesiąc: błąd odczytu to ponowienie bez wpisu; ostatnia próba bez wysyłki „wyliczone” i z wpisem w Sentry', async () => {
    const captureException = await sentry();
    mocks.dane = bladRozliczen;
    await expect(runKsiegowoscMiesiac(ctx)).rejects.toThrow('do ponowienia');
    expect([mocks.pushe, mocks.wpisy.size]).toEqual([[], 0]);
    captureException.mockClear();
    expect(await runKsiegowoscMiesiac({ ...ctx, attempt: 4 } as unknown as JobContext)).toMatchObject({ pominiete: 1 });
    expect(mocks.pushe).toEqual([]);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('po ponowieniach') }),
      expect.objectContaining({ extra: expect.objectContaining({ krok: 'odczyt-ostatnia-proba' }) }),
    );
  });

  it('miesiąc: błąd odczytu VAT to ponowienie, a nie „wyliczone” bez VAT; ostatnia próba wysyła bez VAT z wpisem w Sentry', async () => {
    const captureException = await sentry();
    const bladVat = { ok: false, rodzaj: 'vat', termin: null, brak: BLAD_ODCZYTU_VAT };
    mocks.dane = { ...POLICZONE, pozycje: [...POLICZONE.pozycje, bladVat] };
    await expect(runKsiegowoscMiesiac(ctx)).rejects.toThrow('do ponowienia');
    expect([mocks.pushe, mocks.wpisy.size]).toEqual([[], 0]);
    captureException.mockClear();
    expect(await runKsiegowoscMiesiac({ ...ctx, attempt: 4 } as unknown as JobContext)).toMatchObject({ wyslane: 1 });
    expect(String(mocks.pushe[0].payload.body)).not.toContain('VAT');
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('miesiąc: odmowa z przyczyną w danych zostaje „bez kwot”, bez ponowienia', async () => {
    mocks.dane = { ok: false, braki: ['Stawki czekają na sprawdzenie.'], rozliczenia: [], zaplatyReczne: [] };
    expect(await runKsiegowoscMiesiac(ctx)).toMatchObject({ pominiete: 1 });
  });
});
