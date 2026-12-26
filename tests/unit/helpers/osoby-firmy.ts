import type { FloDbClient } from '@/lib/flo/db-types';

import { createFakeDb } from '../flo-fake-db';

/**
 * Tabele, z których wiadomo, kto w firmie jest z biura (`czyOdpowiadaNaPytania`, Z-161). Atrapa bazy agenta ich nie zna,
 * więc ich wiersze stoją u niej w miejscu kosztów: filtry, kolejność i strony działają tak samo.
 */
export interface OsobyFirmy {
  biuro_klienci: Record<string, unknown>[];
  biuro_pracownicy: Record<string, unknown>[];
  memberships: Record<string, unknown>[];
}

const awaria: unknown = new Proxy({}, {
  get: (_cel, pole) => {
    if (pole === 'then') return (tak: (w: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'awaria' } }).then(tak);
    return () => awaria;
  },
});

/** Klient bazy, który zna także te tabele; odczyt tabeli `pada` kończy się błędem. */
export function zOsobami(baza: FloDbClient | null, osoby: OsobyFirmy, pada?: string): FloDbClient {
  const from = (tabela: string) => {
    if (tabela === pada) return awaria;
    if (tabela in osoby) return createFakeDb({ expenses: osoby[tabela as keyof OsobyFirmy] }).client.from('expenses' as 'flo_proposals');
    if (!baza) throw new Error(`atrapa nie zna tabeli ${tabela}`);
    return baza.from(tabela as 'flo_proposals');
  };
  return { ...baza, from } as unknown as FloDbClient;
}
