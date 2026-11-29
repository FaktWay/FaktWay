import { createHash } from 'node:crypto';

import { granicaUprzedzenia } from '@/lib/retention/terminy';

/**
 * Uprzedzenie o usunięciu faktur po okresie przechowywania (krok O3, D40): mail do
 * właściciela firmy 90 dni przed terminem, z linkiem do eksportu. Wołane z
 * `cron.retention-delete` przed usuwaniem, tylko przy włączonym wyłączniku
 * `retentionEndOfYearEnabled`. Źródło, wysyłka i zapis to zależności (`UprzedzeniaDeps`),
 * prawdziwe leżą w `lib/retention/uprzedzenia-baza.ts`.
 *
 * Ponowienie od zera (worker pg-boss): faktury z zapisanym uprzedzeniem nie wracają z
 * `pobierz`. Po błędzie `wyslij` nic nie zapisano, więc ponowienie wyśle jeszcze raz.
 * Po błędzie `zapisz` mail mógł wyjść; ponowienie wyśle go pod tym samym kluczem
 * idempotencji dostawcy (klucz zależy od firmy i zestawu faktur, nie od kolejności), więc
 * nie dubluje w oknie dostawcy. Firma bez adresu: bez zapisu, usunięcie jej faktur czeka
 * (fail-closed); ścieżka operatora w runbooku `docs/runbooks/retencja-uprzedzenia.md`.
 */
export interface FakturaDoUprzedzenia {
  id: string;
  tenantId: string;
  numer: string | null;
  /** `scheduled_deletion_at` (ISO). */
  terminUsuniecia: string;
}

export interface PaczkaUprzedzenia {
  tenantId: string;
  klucz: string;
  faktury: FakturaDoUprzedzenia[];
}

export interface UprzedzeniaDeps {
  czyWlaczone: () => Promise<boolean>;
  /** Faktury z terminem usunięcia do `granicaIso` i bez zapisanego uprzedzenia. */
  pobierz: (granicaIso: string) => Promise<FakturaDoUprzedzenia[]>;
  wyslij: (paczka: PaczkaUprzedzenia) => Promise<'wyslano' | 'brak-adresu'>;
  zapisz: (paczka: PaczkaUprzedzenia, wyslanoIso: string) => Promise<void>;
}

export interface WynikUprzedzen {
  wlaczone: boolean;
  wyslane: number;
  bezAdresu: number;
}

/** Klucz paczki: firma i zestaw faktur, bez względu na kolejność. */
export function kluczPaczki(tenantId: string, idFaktur: readonly string[]): string {
  const hash = createHash('sha256').update([...idFaktur].sort().join(',')).digest('hex').slice(0, 24);
  return `retention-notice/${tenantId}/${hash}`;
}

export async function wyslijUprzedzenia(deps: UprzedzeniaDeps, teraz: Date): Promise<WynikUprzedzen> {
  if (!(await deps.czyWlaczone())) return { wlaczone: false, wyslane: 0, bezAdresu: 0 };
  const faktury = await deps.pobierz(granicaUprzedzenia(teraz));
  const poFirmach = new Map<string, FakturaDoUprzedzenia[]>();
  for (const f of faktury) poFirmach.set(f.tenantId, [...(poFirmach.get(f.tenantId) ?? []), f]);

  let wyslane = 0;
  let bezAdresu = 0;
  for (const [tenantId, lista] of [...poFirmach].sort(([a], [b]) => a.localeCompare(b))) {
    const posortowane = [...lista].sort((a, b) => a.id.localeCompare(b.id));
    const paczka: PaczkaUprzedzenia = { tenantId, klucz: kluczPaczki(tenantId, posortowane.map((f) => f.id)), faktury: posortowane };
    if ((await deps.wyslij(paczka)) === 'brak-adresu') {
      bezAdresu++;
      continue;
    }
    await deps.zapisz(paczka, new Date().toISOString());
    wyslane++;
  }
  return { wlaczone: true, wyslane, bezAdresu };
}

const MIESIACE = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];

function dataSlownie(iso: string): string {
  const d = new Date(iso);
  const dzien = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const [r, m, dd] = dzien.split('-').map(Number) as [number, number, number];
  return `${dd} ${MIESIACE[m - 1]} ${r}`;
}

function bezHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Temat i treść maila. Nazwa firmy trafia do HTML po zabezpieczeniu. */
export function trescUprzedzenia(p: {
  nazwaFirmy: string;
  liczba: number;
  najwczesniejszyTermin: string;
  adresEksportu: string;
}): { temat: string; html: string } {
  const data = dataSlownie(p.najwczesniejszyTermin);
  const faktur = p.liczba === 1 ? '1 faktura' : `${p.liczba} faktur`;
  return {
    temat: 'Faktury w FaktWay po okresie przechowywania zostaną usunięte',
    html:
      `<p>W FaktWay przechowujemy faktury 10 lat od końca roku ich wystawienia. ` +
      `Po tym okresie usuwamy je z konta firmy ${bezHtml(p.nazwaFirmy)}.</p>` +
      `<p>Najwcześniej od ${data} usuniemy dane: ${faktur}. ` +
      `Przed usunięciem możesz pobrać komplet w eksporcie: ` +
      `<a href="${bezHtml(p.adresEksportu)}">${bezHtml(p.adresEksportu)}</a></p>` +
      `<p>Faktury wysłane do KSeF zostają w KSeF przez okres wynikający z ustawy o VAT. ` +
      `Po usunięciu w FaktWay nie przywrócimy ich z naszej strony.</p>`,
  };
}
