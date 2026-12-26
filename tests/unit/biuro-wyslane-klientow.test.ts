import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajWyslaneKlientow } from '@/lib/biuro/kwoty-zapis';
import { KEYSET_PAGE_SIZE } from '@/lib/pagination/keyset';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-167: tablica „Klienci” czyta wysłane kwoty stronami. Atrapą jest baza w pamięci, a między stronami biuro wysyła poprawkę,
 * czyli obie składki naraz, tak jak `biuro_wyslij_kwoty` (00245).
 */

const FIRMA = 'firma-z-poprawka';
/** Rosnące jak uuid: pierwsza cyfra decyduje, czy wiersz jest na pierwszej stronie, czy na drugiej. */
const id = (poczatek: string, n: number) => `${poczatek}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const kwota = (o: Row): Row => ({
  biuro_id: 'biuro', tenant_id: FIRMA, miesiac: '2026-11-01', wersja: 1, rodzaj: 'zus_spoleczne', kwota_gr: 100, termin: '2026-12-21',
  zatwierdzil: null, zatwierdzono_o: '2026-12-05T10:00:00Z', wyslano_o: '2026-12-05T10:00:00Z', zaplacono_o: null, zaplacil: null, ...o,
});
const para = (tenant_id: string, wersja: number, spoleczne: string, zdrowotna: string, gr: number): Row[] => [
  kwota({ id: spoleczne, tenant_id, wersja, kwota_gr: gr }), kwota({ id: zdrowotna, tenant_id, wersja, rodzaj: 'zdrowotna', kwota_gr: gr + 1 }),
];
/** Tyle wierszy innych klientów, że razem z jednym wierszem firmy zajmują całą pierwszą stronę. */
const inni = (): Row[] => Array.from({ length: KEYSET_PAGE_SIZE / 2 }, (_, i) => para(`inna-${i}`, 1, id('1', 2 * i), id('1', 2 * i + 1), 10)).flat();

let wiersze: Row[];
/** Zapytania o wysłane kwoty; po pierwszym biuro wysyła poprawkę. */
let zapytan: number;

function baza(poPierwszej: () => void, dalej: (wynik: { data: Row[] }) => { data: Row[] } = (w) => w): SupabaseClient {
  const pamiec = memoryClient({ biuro_kwoty: wiersze });
  return {
    from: (tabela: string) => {
      const q = pamiec.from(tabela) as unknown as Record<string, (...a: unknown[]) => unknown>;
      const then = q.then!.bind(q) as (tak: (w: { data: Row[] }) => unknown, nie?: unknown) => Promise<unknown>;
      q.then = (tak: unknown, nie: unknown) => {
        zapytan += 1;
        const pierwsze = zapytan === 1;
        return then((w) => {
          if (pierwsze) poPierwszej();
          return (tak as (w: unknown) => unknown)(pierwsze ? w : dalej(w));
        }, nie);
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

const kwotyFirmy = async (client: SupabaseClient) => {
  const wynik = await czytajWyslaneKlientow(client, '2026-11');
  return wynik.ok ? wynik.firmy.get(FIRMA)?.map((k) => [k.wersja, k.kwota_gr]).sort((a, b) => a[1]! - b[1]!) : wynik;
};

beforeEach(() => {
  zapytan = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('poprawka wysłana między odczytem dwóch stron', () => {
  // Pierwsza wersja firmy stoi za pierwszą stroną. Poprawka ma jeden wiersz przed kursorem, więc druga strona go nie zobaczy.
  const poprawka = () => void wiersze.push(...para(FIRMA, 2, id('0', 1), id('9', 1), 300));
  beforeEach(() => { wiersze = [...inni(), ...para(FIRMA, 1, id('5', 1), id('5', 2), 100)]; });

  it('tablica ma całą poprawkę, a nie jedną składkę z dwóch', async () => {
    expect(await kwotyFirmy(baza(poprawka))).toEqual([[2, 300], [2, 301]]);
    // Dwie strony i jedno pytanie o tę jedną firmę.
    expect(zapytan).toBe(3);
  });

  it('gdy ponowny odczyt też ma jedną składkę, odczyt jest nieudany', async () => {
    const jedna = (w: { data: Row[] }) => ({ ...w, data: w.data.filter((k) => k.id !== id('0', 1)) });
    expect(await kwotyFirmy(baza(poprawka, jedna))).toEqual({ ok: false, powod: 'blad' });
  });
});

it('dwie składki na dwóch stronach bez poprawki: obie, bez dodatkowego zapytania', async () => {
  wiersze = [...inni().slice(2), ...para(FIRMA, 1, id('0', 1), id('9', 1), 100), kwota({ id: id('2', 1), tenant_id: 'inna', rodzaj: 'zdrowotna' }), kwota({ id: id('2', 2), tenant_id: 'inna' })];
  expect(await kwotyFirmy(baza(() => {}))).toEqual([[1, 100], [1, 101]]);
  expect(zapytan).toBe(2);
});
