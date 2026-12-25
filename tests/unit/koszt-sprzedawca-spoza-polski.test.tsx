// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-101: rozpoznanie zakupu bez VAT od firmy z zagranicy oraz karta „Zakup za granicą” przy koszcie.
 * Prawdziwe: karta, akcja serwera i rozpoznanie. Atrapy: sesja, router, lista wyboru (zwykły `select`)
 * i funkcja bazy; jej prawa i dziennik sprawdza tests/rls-zakup-z-zagranicy-zapis.test.ts.
 */
const m = vi.hoisted(() => ({ rpc: vi.fn(), rola: vi.fn(), refresh: vi.fn(), toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('sonner', () => ({ toast: m.toast }));
vi.mock('@/lib/supabase/auth-context', () => ({ ActionAuthError: class extends Error {}, requireOrgRole: m.rola }));
vi.mock('@/components/ui/select', () => {
  const dzieci = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Select: ({ items, value, onValueChange }: { items: { value: string; label: string }[]; value: string | null; onValueChange: (v: string) => void }) => (
      <select value={value ?? ''} onChange={(e) => onValueChange(e.target.value)}>
        <option value="" />
        {items.map((i) => <option key={i.value} value={i.value}>{i.label}</option>)}
      </select>
    ),
    SelectContent: () => null, SelectGroup: dzieci, SelectItem: dzieci, SelectTrigger: () => null, SelectValue: () => null,
  };
});

import { ZakupZZagranicyKarta } from '@/components/expenses/zakup-z-zagranicy-karta';
import {
  czyPokazacPoleSprzedawcy, czyPytacOSprzedawce, czytajZapisZakupu, dzienUslugi, rozpoznajZakupZZagranicy, type KosztDoRozpoznania, type Odpowiedz,
} from '@/lib/expenses/zakup-z-zagranicy';
import { extractedInvoiceSchema } from '@/lib/ocr/schema';

type Row = Record<string, unknown>;
const FIRMA = '01010101-0000-4000-8000-000000000001';
const KOSZT = '01010101-0000-4000-8000-000000000009';
/** NIP z poprawną sumą kontrolną (fikcyjny). */
const POLSKI_NIP = '5260001246';
/** Reklamy na 200 EUR bez VAT i bez kraju sprzedawcy, tak jak zapisuje je process-ocr. */
const koszt = (pola: Row = {}, odczyt: Row = {}, odpowiedz?: Odpowiedz) => ({
  source: 'ocr_photo', ksef_invoice_id: null, seller_nip: null, vat_amount: 0, vat_rate: 'np',
  ocr_extracted_data: { currency: 'EUR', gross_amount: 200, ...odczyt }, zapis: odpowiedz ? { odpowiedz, dzienUslugi: null } : null, ...pola,
}) as KosztDoRozpoznania;

describe('rozpoznanie', () => {
  it.each([
    ['faktura w euro od polskiej firmy z NIP', { seller_nip: POLSKI_NIP }, {}, null],
    ['kraj na dokumencie: Polska', {}, { seller_country: 'PL' }, null],
    ['dokument z obcym VAT (hotel, paliwo)', { vat_amount: 80 }, { seller_country: 'DE', vat_amount: 19 }, null],
    ['hotel z obcym VAT, który klient wyzerował w formularzu', {}, { seller_country: 'DE', vat_amount: 7 }, null],
    ['odpowiedź: na dokumencie jest obcy VAT, którego odczyt nie widział', {}, { seller_country: 'DE', vat_amount: 0 }, null, 'obcy_vat'],
    ['reklamy bez VAT, a klient wpisał VAT do odliczenia', { vat_amount: 195.5, vat_deductible_amount: 195.5 }, { currency: 'PLN', seller_country: 'IE', vat_amount: 0 }, 'zakup'],
    ['koszt ręczny z odpowiedzią „tak”, a potem z VAT', { vat_amount: 195.5, vat_deductible_amount: 195.5 }, { currency: 'PLN' }, 'zakup', 'tak'],
    ['zwykła faktura z KSeF', { source: 'ksef_inbox', ksef_invoice_id: 'k1' }, {}, null],
    ['odpowiedź: sprzedawca z Polski', {}, {}, null, 'nie'],
    ['odpowiedź poprawia źle odczytany kraj', {}, { seller_country: 'DE' }, null, 'nie'],
    ['koszt w złotych bez kraju ze stawką „zw”', { vat_rate: 'zw' }, { currency: 'PLN' }, null],
    ['koszt wpisany ręcznie, bez odczytu', { ocr_extracted_data: null, vat_rate: null }, {}, null],
    ['obca waluta bez kraju i bez odpowiedzi', { vat_rate: '0' }, {}, 'pytanie'],
    ['stawka „oo” w złotych bez kraju', { vat_rate: 'oo' }, { currency: 'PLN' }, 'pytanie'],
    ['stawka „np” w złotych bez kraju', {}, { currency: 'PLN' }, 'pytanie'],
    ['dziesięć cyfr, które nie są polskim NIP', { seller_nip: '0123456780' }, {}, 'pytanie'],
    ['kraj spoza UE', {}, { seller_country: 'US' }, 'zakup'],
    ['firma z Irlandii z polskim NIP', { seller_nip: POLSKI_NIP }, { seller_country: 'IE' }, 'zakup'],
    ['odpowiedź: spoza Polski, koszt w złotych', { vat_rate: null }, { currency: 'PLN' }, 'zakup', 'tak'],
  ] as [string, Row, Row, string | null, Odpowiedz?][])('%s: %o %o', (_nazwa, pola, odczyt, oczekiwane, odpowiedz) => {
    expect(rozpoznajZakupZZagranicy(koszt(pola, odczyt, odpowiedz))).toBe(oczekiwane);
  });

  it.each([
    ['koszt ręczny bez VAT i bez NIP', { ocr_extracted_data: null, vat_rate: null }, {}, true],
    ['po odpowiedzi', { seller_nip: POLSKI_NIP }, { currency: 'PLN' }, true, 'nie'],
    ['kraj kupującego wzięty za kraj sprzedawcy', {}, { seller_country: 'PL', vat_amount: 0 }, true],
    ['VAT, którego nie ma, widziany przez odczyt i wyzerowany', {}, { seller_country: 'IE', vat_amount: 46 }, true],
    ['NIP kupującego wzięty za NIP sprzedawcy', { seller_nip: POLSKI_NIP }, {}, true],
    ['polska firma z NIP, w złotych', { seller_nip: POLSKI_NIP }, { currency: 'PLN' }, false],
    ['zwykła faktura z VAT, w złotych', { vat_amount: 23 }, { currency: 'PLN' }, false],
    ['koszt z KSeF', { source: 'ksef_inbox', ksef_invoice_id: 'k1' }, {}, false],
  ] as [string, Row, Row, boolean, Odpowiedz?][])('pole przy koszcie, %s: %o %o', (_nazwa, pola, odczyt, widac, odpowiedz) => {
    expect(czyPytacOSprzedawce(koszt(pola, odczyt, odpowiedz))).toBe(widac);
  });
});

describe('dzień usługi albo dostawy', () => {
  it('odczyt zdjęcia: dzień usługi jest opcjonalny, a zły zapis go pomija zamiast odrzucić dokument', () => {
    const dokument = {
      seller_name: 'Ads Ireland Ltd', seller_nip: null, seller_address: null, document_number: 'IE-77', document_type: 'invoice', issue_date: '2027-01-03',
      currency: 'EUR', net_amount: 200, vat_amount: 0, gross_amount: 200, vat_rate: 'np', line_items: null, ocr_confidence: 0.9, notes: null,
    };
    expect(extractedInvoiceSchema.parse(dokument).service_date).toBeUndefined();
    expect(extractedInvoiceSchema.parse({ ...dokument, service_date: '2026-12-31' }).service_date).toBe('2026-12-31');
    for (const zly of [null, '12/2026', '2026-12-32']) expect(extractedInvoiceSchema.parse({ ...dokument, service_date: zly }).service_date).toBeUndefined();
  });

  it('zapis przy koszcie zastępuje dzień z odczytu, także pusty', () => {
    const odczyt = { ocr_extracted_data: { service_date: '2026-10-12' } };
    expect(dzienUslugi(odczyt)).toBe('2026-10-12');
    expect(dzienUslugi({ ...odczyt, zapis: { odpowiedz: null, dzienUslugi: '2027-01-12' } })).toBe('2027-01-12');
    expect(dzienUslugi({ ...odczyt, zapis: { odpowiedz: null, dzienUslugi: null } })).toBeNull();
    expect(dzienUslugi({ ocr_extracted_data: { service_date: '12/2026' } })).toBeNull();
  });
});

it.each([
  ['firma bez biura', { stan: 'zwykly', maBiuro: false, mozeZmienic: true, mozeZamknac: true }, true],
  ['pracownik bez roli', { stan: 'zwykly', maBiuro: false, mozeZmienic: false, mozeZamknac: false }, false],
  ['klient firmy z biurem', { stan: 'zwykly', maBiuro: true, mozeZmienic: true, mozeZamknac: false }, false],
  ['pracownik biura poprawia źle odczytany kraj', { stan: 'zwykly', maBiuro: true, mozeZmienic: true, mozeZamknac: true }, true],
  ['samochód z UE', { stan: 'czeka', maBiuro: false, mozeZmienic: true, mozeZamknac: true }, false],
  ['koszt z KSeF', null, false],
] as const)('kto widzi kartę: %s', (_nazwa, pojazd, widzi) => expect(czyPokazacPoleSprzedawcy(pojazd)).toBe(widzi));

describe('karta „Zakup za granicą”', () => {
  let host: HTMLDivElement;
  let root: Root;
  const pokaz = (zapisane: Parameters<typeof ZakupZZagranicyKarta>[0]['zapisane'], pytanie = false) =>
    act(async () => root.render(<ZakupZZagranicyKarta tenantId={FIRMA} expenseId={KOSZT} zapisane={zapisane} pytanie={pytanie} />));
  const ustaw = (pole: HTMLSelectElement | HTMLInputElement, v: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(pole), 'value')!.set!.call(pole, v);
      pole.dispatchEvent(new Event(pole instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
  const lista = () => host.querySelector('select')!;
  const dzien = () => host.querySelector<HTMLInputElement>('#zakup-dzien-uslugi')!;
  const zapisz = () => act(async () => host.querySelector('button')!.click());

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    for (const f of [m.rpc, m.rola, m.refresh, m.toast.error, m.toast.success]) f.mockReset();
    m.rpc.mockResolvedValue({ data: 'zapisano', error: null });
    m.rola.mockResolvedValue({ supabase: { rpc: m.rpc } });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('wybór i poprawiony dzień idą do bazy razem, w firmie z ekranu', async () => {
    await pokaz({ odpowiedz: null, dzienUslugi: '2026-10-12' });
    expect([lista().value, dzien().value]).toEqual(['', '2026-10-12']);
    await ustaw(lista(), 'tak');
    await ustaw(dzien(), '2027-01-12');
    await zapisz();
    expect(m.rola).toHaveBeenCalledWith(['owner', 'admin', 'accountant'], { expectedTenantId: FIRMA });
    expect(m.rpc).toHaveBeenCalledWith('zakup_z_zagranicy_zapisz', { p_expense_id: KOSZT, p_odpowiedz: 'tak', p_dzien_uslugi: '2027-01-12' });
    expect(m.toast.success).toHaveBeenCalled();
    expect(m.refresh).toHaveBeenCalled();
  });

  it('gdy koszt czeka na odpowiedź, karta mówi, co to znaczy', async () => {
    await pokaz({ odpowiedz: null, dzienUslugi: null }, true);
    expect(host.textContent).toContain('Bez odpowiedzi czynny podatnik VAT nie ma kwot VAT ani pliku JPK_V7M');
    await pokaz({ odpowiedz: null, dzienUslugi: null });
    expect(host.textContent).not.toContain('Bez odpowiedzi');
  });

  it('kraj z dokumentu ustawia „Tak”; źle odczytany kraj i dzień da się poprawić i usunąć', async () => {
    await pokaz({ odpowiedz: 'tak', dzienUslugi: '2026-10-12' });
    expect(lista().value).toBe('tak');
    await ustaw(lista(), 'nie');
    await ustaw(dzien(), '');
    await zapisz();
    expect(m.rpc.mock.lastCall![1]).toMatchObject({ p_odpowiedz: 'nie', p_dzien_uslugi: null });
  });

  it.each([
    ['klient firmy z biurem albo brak roli', { data: null, error: { code: '42501', message: 'insufficient_role' } }, /Nie masz uprawnień.*pracownik biura/],
    ['koszt oznaczony jako samochód z UE', { data: 'samochod', error: null }, /samochód z innego kraju UE/],
    ['awaria bazy', { data: null, error: { message: 'x' } }, /Spróbuj ponownie/],
  ])('%s: komunikat zamiast „zapisano”', async (_nazwa, odpowiedzBazy, komunikat) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.rpc.mockResolvedValue(odpowiedzBazy);
    await pokaz({ odpowiedz: 'nie', dzienUslugi: null });
    await zapisz();
    expect(m.toast.error).toHaveBeenCalledWith(expect.stringMatching(komunikat));
    expect(m.toast.success).not.toHaveBeenCalled();
  });

  it('nieudany odczyt zapisu: karta to mówi, zamiast pokazywać pustą odpowiedź', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const klient = (wynik: unknown) => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => wynik }) }) }) });
    expect(await czytajZapisZakupu(klient({ data: null, error: null }), KOSZT)).toBeNull();
    expect(await czytajZapisZakupu(klient({ data: { odpowiedz: 'nie', dzien_uslugi: '2027-01-12' }, error: null }), KOSZT)).toEqual({ odpowiedz: 'nie', dzienUslugi: '2027-01-12' });
    expect(await czytajZapisZakupu(klient({ data: null, error: { message: 'x' } }), KOSZT)).toBe('blad');
    await pokaz('blad');
    expect(host.textContent).toContain('Odśwież stronę');
    expect(host.querySelector('button')).toBeNull();
  });
});
