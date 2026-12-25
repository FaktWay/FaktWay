import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { JpkDocumentNotSupportedError } from '@/lib/exports/jpk-fa-generator';
import { summarizeJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { PRZYCZYNY_KOREKTY } from '@/lib/ksiegowosc/korekty';
import { fakePostgrest } from '../helpers/fake-postgrest';

const m = vi.hoisted(() => ({ wylacznik: vi.fn() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: m.wylacznik }));
beforeEach(() => void m.wylacznik.mockResolvedValue({ wlaczony: true }));

/** Z-076: miesiąc VAT i miesiąc przychodu korekty wynikają z jednej przyczyny (D35). */
describe('JPK_V7M a odpowiedź o przyczynie korekty', () => {
  /** Prawdziwy odczyt eksportu i podsumowanie VAT za luty, w którym wystawiono korektę: przyczyna i to, czy plik powstaje. */
  const luty = async (zapisana: string | null, odpowiedz: string | null, netto = 100, z: Record<string, unknown> = {}, { vat: doVat = true, awaria = false, rodzaj = 'correction' } = {}) => {
    const vat = netto * 0.23;
    const korekta = {
      id: 'k1', tenant_id: 'f', direction: 'outgoing', ksef_status: 'accepted', ksef_environment: process.env.KSEF_ENV, internal_number: 'KOR/1', ksef_number: 'N-2', issue_date: '2027-02-10', sale_date: rodzaj === 'correction' ? '2027-01-15' : '2027-02-10',
      net_total: netto, vat_total: vat, gross_total: netto + vat, invoice_kind: rodzaj, invoice_type: rodzaj === 'correction' ? 'KOR' : 'VAT', correction_type: 'amount_change', correction_cause: zapisana, parent_invoice_id: null, currency: 'PLN', fa3_data: {}, special_data: null,
      buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: null,
    };
    const pozycja = { id: 'p1', invoice_id: 'k1', ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: netto, net_amount: netto, vat_rate: '23', vat_amount: vat, gross_amount: netto + vat };
    const odpowiedzi = odpowiedz ? [{ id: 'o', tenant_id: 'f', rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: 'k1', odpowiedz: { okolicznosci: 'nie', przyczyna: odpowiedz }, ...z }] : [];
    const baza = fakePostgrest({ invoices: [korekta], invoice_line_items: [pozycja], odpowiedzi_ksiegowe: odpowiedzi } as never) as unknown as { from(t: string): { lte: unknown; or(f: string): unknown } };
    const firma = { select: () => firma, eq: () => firma, single: async () => ({ data: { nip: '5252241585', name: 'Firma', address_json: null }, error: null }) };
    const from = (t: string) => {
      if (awaria && t === 'odpowiedzi_ksiegowe') throw new Error('awaria odczytu odpowiedzi');
      const q = baza.from(t);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      return q;
    };
    const { issuedInvoices } = await fetchInvoicesForExport({ tenantId: 'f', periodStart: '2027-02-01', periodEnd: '2027-02-28', direction: 'issued', okresVat: doVat } as never, { from: (t: string) => (t === 'tenants' ? firma : from(t)) } as never);
    let plik = true;
    try {
      summarizeJpkV7m({ issuedInvoices });
    } catch (e) {
      if (!(e instanceof JpkDocumentNotSupportedError)) throw e;
      plik = false;
    }
    return { przyczyna: issuedInvoices[0]!.correctionCause, znak: issuedInvoices[0]!.correctionCauseConflict, plik };
  };
  const BLEDY_SPRZEDAZY = ['blad_rachunkowy', 'blad_w_dniu_sprzedazy'];

  it('każda odpowiedź przy każdej zapisanej przyczynie: inna zatrzymuje plik w górę i w dół, a ta sama i brak odpowiedzi niczego nie zmieniają', async () => {
    for (const zapisana of [null, ...BLEDY_SPRZEDAZY, 'nowa_okolicznosc']) {
      for (const odpowiedz of [null, ...PRZYCZYNY_KOREKTY]) {
        const zgodna = odpowiedz === null || odpowiedz === zapisana;
        const opis = `${zapisana} -> ${odpowiedz}`;
        // W górę: błąd z dnia sprzedaży należy do miesiąca sprzedaży (art. 29a ust. 17), więc plik za luty go nie weźmie. W dół: miesiąc wystawienia (ust. 13).
        expect(await luty(zapisana, odpowiedz), opis).toMatchObject({ przyczyna: zapisana, plik: zgodna && !BLEDY_SPRZEDAZY.includes(zapisana ?? '') });
        expect(await luty(zapisana, odpowiedz, -100), opis).toMatchObject({ przyczyna: zapisana, plik: zgodna });
      }
    }
  });

  it('wyłączony moduł: plik też nie powstaje, a komunikat mówi, że odpowiedzi nie widać; nieznany stan wyłącznika zatrzymuje plik', async () => {
    expect((await luty('nowa_okolicznosc', 'blad_rachunkowy', -100)).znak).toBe('widoczna');
    m.wylacznik.mockResolvedValue({ wlaczony: false });
    expect(await luty('nowa_okolicznosc', 'blad_rachunkowy', -100)).toMatchObject({ znak: 'ukryta', plik: false });
    expect(await luty('nowa_okolicznosc', 'nowa_okolicznosc', -100)).toMatchObject({ znak: undefined, plik: true });
    expect(m.wylacznik).toHaveBeenLastCalledWith(expect.anything(), 'f', 'ewidencja');
    m.wylacznik.mockRejectedValue(new Error('awaria wyłącznika'));
    await expect(luty('nowa_okolicznosc', null, -100)).rejects.toThrow('awaria wyłącznika');
  });

  it('odpowiedź na inne pytanie, o inny dokument albo innej firmy nie zatrzymuje pliku', async () => {
    for (const z of [{ rodzaj: 'okres_uslugi', odpowiedz: { okres: 'nie' } }, { dotyczy_id: 'k2' }, { tenant_id: 'g' }]) {
      expect(await luty('nowa_okolicznosc', 'blad_rachunkowy', -100, z), JSON.stringify(z)).toMatchObject({ przyczyna: 'nowa_okolicznosc', plik: true });
    }
  });

  it('nieudany odczyt odpowiedzi zatrzymuje plik VAT z korektą, a pozostałych plików i okresu bez korekt nie dotyczy', async () => {
    await expect(luty('nowa_okolicznosc', null, -100, {}, { awaria: true })).rejects.toThrow('awaria odczytu odpowiedzi');
    expect((await luty('nowa_okolicznosc', null, -100, {}, { awaria: true, vat: false })).przyczyna).toBe('nowa_okolicznosc');
    expect((await luty(null, null, 100, {}, { awaria: true, rodzaj: 'regular' })).przyczyna).toBeUndefined();
  });
});
