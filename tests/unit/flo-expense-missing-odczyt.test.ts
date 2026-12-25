import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pytanie o brakujący dokument od tabeli `expenses` do treści karty (Z-105):
 * waluta kwoty i firma z tysiącami kosztów. Odczyt jest prawdziwy, atrapą jest
 * baza. Na prawdziwej bazie: `tests/rls-flo-karty-kosztow.test.ts`.
 */

const m = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.client }));

import { ACCOUNTING_PAGE_SIZE } from '@/lib/accounting/read-complete-pages';
import { sellersToForget } from '@/lib/flo/functions/expense-missing';
import {
  produceMissingDocs,
  productionExpenseMissingSources,
  runMissingDocsSweep,
} from '@/lib/flo/functions/expense-missing-producer';
import { toProposalView } from '@/lib/flo/proposals';

import { createFakeDb } from './flo-fake-db';

const TENANT = 'ten-1';
/** Po dziesiątym dniu miesiąca, więc agent pyta o listopad. */
const NOW = new Date('2026-11-20T10:00:00.000Z');
const MIESIACE = ['2026-08', '2026-09', '2026-10'];

const zrodla = () => ({ ...productionExpenseMissingSources(), readGlobalKill: async () => false });

let db: ReturnType<typeof createFakeDb>;
let numer = 0;

beforeEach(() => {
  numer = 0;
  db = createFakeDb({
    flo_kind_flags: [{ tenant_id: TENANT, kind: 'expense.missing', enabled: true, reason: 'test' }],
  });
  m.client = db.client;
});

function koszt(sprzedawca: string, data: string, kwota: number, ocr: Record<string, unknown> | null = null) {
  db.tables.expenses.push({
    id: `koszt-${String(++numer).padStart(6, '0')}`, tenant_id: TENANT, seller_name: sprzedawca,
    gross_amount: kwota, issue_date: data, ocr_extracted_data: ocr,
  });
}

const EUR = { currency: 'EUR' };
const EUR_Z_KURSEM = { currency: 'EUR', fx: { mid: 4.3, tableNo: '150/A/NBP/2026', effectiveDate: '2026-08-04' } };
const EUR_POTWIERDZONE = { currency: 'EUR', pln_confirmation: { confirmed_at: '2026-08-06T10:00:00Z' } };

async function tresc(): Promise<string> {
  expect(await produceMissingDocs(TENANT, NOW, db.client, zrodla())).toEqual({ outcome: 'created', closed: 0 });
  return String(db.tables.flo_proposals[0]!.body);
}

describe('kwota na karcie ma walutę dokumentu (Z-105)', () => {
  it.each([
    ['euro bez kursu', 100, EUR, '(zwykle 100,00 EUR)'],
    ['euro z kursem: w bazie są już złote', 430, EUR_Z_KURSEM, '(zwykle 430,00 zł)'],
    ['euro ze złotymi potwierdzonymi przez klienta', 431, EUR_POTWIERDZONE, '(zwykle 431,00 zł)'],
    ['złote', 100, { currency: 'PLN' }, '(zwykle 100,00 zł)'],
    ['koszt wpisany ręcznie, bez waluty', 100, null, '(zwykle 100,00 zł)'],
  ])('%s', async (_nazwa, kwota, ocr, napis) => {
    for (const mm of MIESIACE) koszt('Hosting Testowy', `${mm}-05`, kwota, ocr);
    expect(await tresc()).toContain(`Hosting Testowy ${napis}`);
  });

  it('sprzedawca z kosztami w złotych i w euro: sama nazwa, a cykl działa', async () => {
    koszt('Hosting Testowy', '2026-08-05', 100, EUR);
    koszt('Hosting Testowy', '2026-09-05', 430, EUR_Z_KURSEM);
    koszt('Hosting Testowy', '2026-10-05', 100, EUR);
    expect(await tresc()).toContain('Co miesiąc masz tu koszt: Hosting Testowy. W tym miesiącu');
  });

  it.each([
    // Od Z-007 ładunek ma też zwykłą kwotę, bo aplikacja pokazuje ją klientowi. Zasada z Z-105
    // zostaje: kwota nigdy bez waluty, a bez wspólnej waluty nie ma jej wcale.
    ['w euro', [EUR, EUR, EUR], 'Hosting Testowy (zwykle 100,00 EUR). W tym miesiącu', { kwotaGr: 10_000, waluta: 'EUR' }],
    ['bez wspólnej kwoty', [EUR, null, EUR], 'Hosting Testowy. W tym miesiącu', null],
  ])('karta %s na ekranie: w treści i w ładunku ta sama kwota z walutą', async (_nazwa, waluty, napis, zwykle) => {
    MIESIACE.forEach((mm, i) => koszt('Hosting Testowy', `${mm}-05`, 100, waluty[i]));
    await tresc();
    const karta = db.tables.flo_proposals[0]!;
    expect(toProposalView({ created_at: NOW.toISOString(), ...karta } as never)?.body).toContain(napis);
    const payload = karta.payload as Record<string, unknown>;
    expect(payload.missing).toEqual([{ sellerName: 'Hosting Testowy', zwykle }]);
    expect(sellersToForget(payload)).toEqual(['Hosting Testowy']);
  });

  it('karta sprzed Z-007 dostaje kwotę przy odświeżeniu: ta sama karta i ten sam odcisk', async () => {
    for (const miesiac of MIESIACE) koszt('Hosting Testowy', `${miesiac}-05`, 100, EUR);
    await tresc();
    const karta = db.tables.flo_proposals[0]!;
    const { id, fingerprint } = karta;
    karta.payload = { ...(karta.payload as object), missing: [{ sellerName: 'Hosting Testowy' }] };

    await produceMissingDocs(TENANT, NOW, db.client, zrodla());
    expect(db.tables.flo_proposals).toEqual([expect.objectContaining({
      id, fingerprint, payload: expect.objectContaining({ missing: [{ sellerName: 'Hosting Testowy', zwykle: { kwotaGr: 10_000, waluta: 'EUR' } }] }),
    })]);
  });

  it('dwie obce waluty też nie dają kwoty', async () => {
    koszt('Hosting Testowy', '2026-08-05', 100, EUR);
    koszt('Hosting Testowy', '2026-09-05', 110, { currency: 'USD' });
    koszt('Hosting Testowy', '2026-10-05', 100, EUR);
    expect(await tresc()).toContain('koszt: Hosting Testowy. W tym');
  });

  it('kwoty bez rytmu w jednej walucie dalej nie są cyklem, choć druga waluta jest równa', async () => {
    for (const mm of MIESIACE) koszt('Sklep', `${mm}-05`, 100, EUR);
    koszt('Sklep', '2026-09-07', 50);
    koszt('Sklep', '2026-10-07', 5000);
    expect(await produceMissingDocs(TENANT, NOW, db.client, zrodla())).toEqual({ outcome: 'nothing', closed: 0 });
  });

  it('kwot w różnych walutach nie porównuje: najpierw złote od największej, potem reszta po nazwie', async () => {
    for (const mm of MIESIACE) {
      koszt('Zagraniczny', `${mm}-05`, 9000, { currency: 'HUF' });
      koszt('Chmura', `${mm}-05`, 100, EUR);
      koszt('Prąd', `${mm}-05`, 200);
      koszt('Najem', `${mm}-05`, 900);
    }
    expect(await tresc()).toContain(
      'Najem (zwykle 900,00 zł), Prąd (zwykle 200,00 zł), Chmura (zwykle 100,00 EUR) i jeszcze 1 podobnych',
    );
  });
});

describe('firma z 250 kosztami miesięcznie (Z-105)', () => {
  /** Rok kosztów; stały dostawca ma dokument w każdym miesiącu oprócz bieżącego. */
  function rokKosztow() {
    const miesiace = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2025, 11 + i, 1)).toISOString().slice(0, 7));
    expect(miesiace.at(-1)).toBe('2026-11');
    for (const mm of miesiace) {
      // Każdy zakup u innego sprzedawcy, więc żaden z nich nie jest cyklem.
      for (let i = 0; i < 249; i++) koszt(`Zakup ${mm} ${i}`, `${mm}-${String((i % 19) + 1).padStart(2, '0')}`, 20 + i);
      if (mm === '2026-11') koszt('Zakup dodatkowy', '2026-11-01', 20);
      else koszt('Hosting Testowy', `${mm}-05`, 49);
    }
    expect(db.tables.expenses).toHaveLength(3000);
    expect(3000).toBeGreaterThan(ACCOUNTING_PAGE_SIZE);
  }

  it('dostaje pytanie o brakujący dokument stałego dostawcy', async () => {
    rokKosztow();
    expect(await tresc()).toContain('koszt: Hosting Testowy (zwykle 49,00 zł). W tym miesiącu');
  });

  /** Baza, w której strona kosztów o podanym numerze kończy się inaczej niż reszta. */
  function zepsujStrone(ktora: number, wynik: (dobry: { data: unknown[] }) => object) {
    const zdrowa = db.client;
    let strona = 0;
    const owin = (zapytanie: object): object => new Proxy(zapytanie, {
      get: (cel, pole) => {
        const metoda = Reflect.get(cel, pole) as (...args: unknown[]) => unknown;
        if (pole === 'then') {
          return (gotowe: (w: object) => unknown, blad: (e: unknown) => unknown) =>
            metoda((w: { data: unknown[] }) => gotowe(++strona === ktora ? wynik(w) : w), blad);
        }
        return (...args: unknown[]) => owin(metoda.apply(cel, args) as object);
      },
    });
    m.client = { from: (t: string) => (t === 'expenses' ? owin(zdrowa.from(t as 'flo_proposals')) : zdrowa.from(t as 'flo_proposals')) };
  }

  it.each([
    ['błąd odczytu', () => ({ data: null, count: null, error: { message: 'timeout zapytania' } }), 'timeout zapytania'],
    ['strona ucięta przez serwer', (w: { data: unknown[] }) => ({ ...w, data: w.data.slice(0, 100) }), 'niepełna strona danych'],
  ])('%s na trzeciej stronie: ani nowej karty, ani zamknięcia otwartej', async (_nazwa, wynik, powod) => {
    rokKosztow();
    const otwarta = {
      id: 'karta-1', tenant_id: TENANT, kind: 'expense.missing', topic_key: 'expense.missing:2026-11',
      status: 'open', expires_at: '2026-12-01T00:00:00.000Z', dismissed_reason: null, payload: {},
    };
    for (const karty of [[], [otwarta]]) {
      db.tables.flo_proposals.splice(0, Infinity, ...structuredClone(karty));
      zepsujStrone(3, wynik);
      const bledy: string[] = [];
      const przebieg = await runMissingDocsSweep([TENANT], NOW, db.client, zrodla(), {
        error: (...args: unknown[]) => { bledy.push(JSON.stringify(args)); },
      });
      expect(przebieg).toEqual({ asked: 0, closed: 0, failed: 1 });
      expect(bledy.join()).toContain(powod);
      expect(db.tables.flo_proposals).toEqual(karty);
    }
  });
});
