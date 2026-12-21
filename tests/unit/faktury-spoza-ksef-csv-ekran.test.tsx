import fs from 'fs';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rola: 'owner' as string, dostepne: true }));

vi.mock('@/lib/supabase/page-context', () => ({ getPageContext: async () => ({ role: mocks.rola }) }));
vi.mock('@/lib/import/outside-ksef-wylacznik', () => ({ spozaKsefDostepne: async () => mocks.dostepne }));
vi.mock('@/app/actions/faktury-spoza-ksef', () => ({
  dodajFakturaSpozaKsefAction: vi.fn(),
  removeOutsideKsefInvoiceAction: vi.fn(),
  wliczCsvDoKsiegAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import OutsideKsefPage from '@/app/(dashboard)/invoices/spoza-ksef/page';
import { CSV_ZRODLA, opisWynikuCsv } from '@/lib/import/outside-ksef-csv-ekran';

/**
 * Krok 1.6, część 2b, PR E: ekran importu CSV z opcją „wlicz do ksiąg” (D25c)
 * i pomoc o odczycie PDF, przechowaniu oryginału i imporcie CSV (D24, D25).
 */

beforeEach(() => {
  mocks.rola = 'owner';
  mocks.dostepne = true;
});

describe('ekran importu CSV', () => {
  it('strona pokazuje import CSV z czterema programami, gdy funkcja jest włączona', async () => {
    const html = renderToStaticMarkup(await OutsideKsefPage());
    expect(html).toContain('Wlicz do ksiąg faktury z pliku CSV');
    for (const nazwa of ['Fakturownia', 'inFakt', 'wFirma', 'iFirma']) expect(html).toContain(nazwa);
    expect(CSV_ZRODLA.map((z) => z.value)).toEqual(['fakturownia', 'infakt', 'wfirma', 'ifirma']);
  });

  it('bez wyłącznika albo roli strona nie pokazuje importu CSV', async () => {
    mocks.dostepne = false;
    expect(renderToStaticMarkup(await OutsideKsefPage())).not.toContain('z pliku CSV');
    mocks.dostepne = true;
    mocks.rola = 'accountant';
    expect(renderToStaticMarkup(await OutsideKsefPage())).not.toContain('z pliku CSV');
  });
});

describe('opis wyniku CSV', () => {
  it('podgląd mówi, że nic jeszcze nie zapisano, i wylicza odrzucone z powodem', () => {
    const o = opisWynikuCsv({
      success: true,
      wliczone: 2,
      odrzucone: [{ numer: 'FV/3/2026', powod: 'Waluta inna niż PLN.' }],
      ostrzezeniaPliku: ['Pominięto 1 wiersz bez numeru.'],
      zapisano: false,
    });
    expect(o.naglowek).toBe('2 faktury wejdą do ksiąg po potwierdzeniu. Nic jeszcze nie zapisano.');
    expect(o.linie).toContain('FV/3/2026: Waluta inna niż PLN.');
    expect(o.linie).toContain('Pominięto 1 wiersz bez numeru.');
  });

  it('po zapisie mówi, ile faktur weszło, a ile zostało poza księgami', () => {
    const o = opisWynikuCsv({ success: true, wliczone: 1, odrzucone: [{ numer: 'A', powod: 'x' }], ostrzezeniaPliku: [], zapisano: true });
    expect(o.naglowek).toBe('Wliczono do ksiąg 1 fakturę. Poza księgami zostało 1.');
  });

  it('liczba mnoga po polsku', () => {
    const w = (n: number) => opisWynikuCsv({ success: true, wliczone: n, odrzucone: [], ostrzezeniaPliku: [], zapisano: true }).naglowek;
    expect(w(0)).toContain('0 faktur');
    expect(w(5)).toContain('5 faktur');
    expect(w(22)).toContain('22 faktury');
  });
});

describe('pomoc: faktury spoza KSeF', () => {
  const tresc = fs.readFileSync(path.join(process.cwd(), 'content/help/faktury-spoza-ksef.mdx'), 'utf8');

  it('opisuje odczyt PDF i zapis oryginału', () => {
    expect(tresc).toContain('PDF');
    expect(tresc).toMatch(/zapisany przy fakturze/);
    expect(tresc).toMatch(/archiw/i);
  });

  it('opisuje import CSV: podgląd, odmowy i brak zgadywania', () => {
    expect(tresc).toContain('Wlicz do ksiąg faktury z pliku CSV');
    expect(tresc).toMatch(/podgląd/i);
    expect(tresc).toMatch(/Fakturownia, inFakt, wFirma i iFirma/);
  });
});
