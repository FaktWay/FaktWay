import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { JPK_DOCUMENT_REFUSAL_PREFIX, JpkDocumentNotSupportedError } from '@/lib/exports/jpk-fa-generator';
import { summarizeJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { SpornaKorektaVatError } from '@/lib/exports/okres-vat';
import { PRZYCZYNY_KOREKTY } from '@/lib/ksiegowosc/korekty';
import { fakePostgrest } from '../helpers/fake-postgrest';

const m = vi.hoisted(() => ({ wylacznik: vi.fn() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: m.wylacznik }));
beforeEach(() => void m.wylacznik.mockResolvedValue({ wlaczony: true }));

/** Z-076: miesiąc VAT i miesiąc przychodu korekty wynikają z jednej przyczyny (D35). */
describe('JPK_V7M a odpowiedź o przyczynie korekty', () => {
  /** Prawdziwy odczyt eksportu i podsumowanie VAT za luty, w którym wystawiono korektę: przyczyna i to, czy plik powstaje. */
  const luty = async (zapisana: string | null, odpowiedz: string | null, netto = 100, z: Record<string, unknown> = {}, { vat: doVat = true, awaria = false, rodzaj = 'correction', miesiac = '2027-02', pierwotna = null as Record<string, unknown> | null } = {}) => {
    const vat = netto * 0.23;
    const korekta = {
      id: 'k1', tenant_id: 'f', direction: 'outgoing', ksef_status: 'accepted', ksef_environment: process.env.KSEF_ENV, internal_number: 'KOR/1', ksef_number: 'N-2', issue_date: '2027-02-10', sale_date: rodzaj === 'correction' ? '2027-01-15' : '2027-02-10',
      net_total: netto, vat_total: vat, gross_total: netto + vat, invoice_kind: rodzaj, invoice_type: rodzaj === 'correction' ? 'KOR' : 'VAT', correction_type: 'amount_change', correction_cause: zapisana, parent_invoice_id: pierwotna ? 'p' : null, currency: 'PLN', fa3_data: {}, special_data: null,
      buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: null,
    };
    const pozycja = { id: 'p1', invoice_id: 'k1', ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: netto, net_amount: netto, vat_rate: '23', vat_amount: vat, gross_amount: netto + vat };
    const odpowiedzi = odpowiedz ? [{ id: 'o', tenant_id: 'f', rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: 'k1', odpowiedz: { okolicznosci: 'nie', przyczyna: odpowiedz }, ...z }] : [];
    const baza = fakePostgrest({ invoices: [korekta, ...(pierwotna ? [{ ...korekta, id: 'p', internal_number: 'FV/1', ksef_number: 'N-1', invoice_kind: 'regular', invoice_type: 'VAT', correction_cause: null, parent_invoice_id: null, ...pierwotna }] : [])], invoice_line_items: [pozycja, ...(pierwotna ? [{ ...pozycja, id: 'p2', invoice_id: 'p' }] : [])], odpowiedzi_ksiegowe: odpowiedzi } as never) as unknown as { from(t: string): { lte: unknown; or(f: string): unknown } };
    const firma = { select: () => firma, eq: () => firma, single: async () => ({ data: { nip: '5252241585', name: 'Firma', address_json: null }, error: null }) };
    const from = (t: string) => {
      if (awaria && t === 'odpowiedzi_ksiegowe') throw new Error('awaria odczytu odpowiedzi');
      const q = baza.from(t);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      return q;
    };
    const odczyt = await fetchInvoicesForExport({ tenantId: 'f', periodStart: `${miesiac}-01`, periodEnd: `${miesiac}-28`, direction: 'issued', okresVat: doVat } as never, { from: (t: string) => (t === 'tenants' ? firma : from(t)) } as never).catch((e: unknown) => {
      if (e instanceof SpornaKorektaVatError) return e;
      throw e;
    });
    if (odczyt instanceof SpornaKorektaVatError) return { spor: odczyt.message, plik: false };
    const { issuedInvoices } = odczyt;
    let plik = true;
    try {
      summarizeJpkV7m({ issuedInvoices });
    } catch (e) {
      if (!(e instanceof JpkDocumentNotSupportedError)) throw e;
      plik = false;
    }
    return { spor: null, przyczyna: issuedInvoices.find((f) => f.ksefNumber === 'N-2')?.correctionCause, plik, ile: issuedInvoices.length };
  };
  const BLEDY_SPRZEDAZY = ['blad_rachunkowy', 'blad_w_dniu_sprzedazy'];

  it('każda odpowiedź przy każdej zapisanej przyczynie: inna zatrzymuje plik w górę i w dół, a ta sama i brak odpowiedzi niczego nie zmieniają', async () => {
    for (const zapisana of [null, ...BLEDY_SPRZEDAZY, 'nowa_okolicznosc']) {
      for (const odpowiedz of [null, ...PRZYCZYNY_KOREKTY]) {
        const zgodna = odpowiedz === null || odpowiedz === zapisana;
        const opis = `${zapisana} -> ${odpowiedz}`;
        // W górę: błąd z dnia sprzedaży należy do miesiąca sprzedaży (art. 29a ust. 17), więc plik za luty go nie weźmie. W dół: miesiąc wystawienia (ust. 13).
        for (const netto of [100, -100]) {
          const wynik = await luty(zapisana, odpowiedz, netto);
          if (zgodna) expect(wynik, opis).toMatchObject({ spor: null, przyczyna: zapisana, plik: netto < 0 || !BLEDY_SPRZEDAZY.includes(zapisana ?? '') });
          else expect(wynik.spor, opis).toContain('KOR/1');
        }
      }
    }
  });

  it('komunikat ma numer, datę, powód i drogę do Pomocy, a przy wyłączonym module mówi, że odpowiedzi nie widać', async () => {
    const { spor } = await luty('nowa_okolicznosc', 'blad_rachunkowy', -100);
    for (const tekst of [JPK_DOCUMENT_REFUSAL_PREFIX, 'KOR/1 (KSeF N-2)', 'z 10.02.2027', 'nie zgadza się z samą korektą', 'zgłoszeniu w Pomocy']) expect(spor).toContain(tekst);
    expect(spor).not.toContain('wyłączona');
    m.wylacznik.mockResolvedValue({ wlaczony: false });
    expect((await luty('nowa_okolicznosc', 'blad_rachunkowy', -100)).spor).toContain('Księgowość jest teraz dla tej firmy wyłączona');
    expect(m.wylacznik).toHaveBeenLastCalledWith(expect.anything(), 'f', 'ewidencja');
    m.wylacznik.mockRejectedValue(new Error('awaria wyłącznika'));
    await expect(luty('nowa_okolicznosc', 'blad_rachunkowy', -100)).rejects.toThrow('awaria wyłącznika');
    // Bez sporu plik od wyłącznika nie zależy.
    expect(await luty('nowa_okolicznosc', 'nowa_okolicznosc', -100)).toMatchObject({ spor: null, plik: true });
  });

  it('odpowiedź na inne pytanie, bez przyczyny, o inny dokument albo innej firmy nie zatrzymuje pliku', async () => {
    for (const z of [{ rodzaj: 'okres_uslugi', odpowiedz: { okres: 'nie' } }, { odpowiedz: { okolicznosci: 'nie' } }, { dotyczy_id: 'k2' }, { tenant_id: 'g' }]) {
      expect(await luty('nowa_okolicznosc', 'blad_rachunkowy', -100, z), JSON.stringify(z)).toMatchObject({ przyczyna: 'nowa_okolicznosc', plik: true });
    }
  });

  it('nieudany odczyt odpowiedzi zatrzymuje plik VAT, a pozostałych plików nie dotyczy', async () => {
    await expect(luty('nowa_okolicznosc', null, -100, {}, { awaria: true })).rejects.toThrow('awaria odczytu odpowiedzi');
    expect((await luty('nowa_okolicznosc', null, -100, {}, { awaria: true, vat: false })).przyczyna).toBe('nowa_okolicznosc');
    // Także w miesiącu bez korekt: bez odpowiedzi nie wiadomo, czy nie należy do niego korekta wystawiona później.
    await expect(luty(null, null, 100, {}, { awaria: true, rodzaj: 'regular' })).rejects.toThrow('awaria odczytu odpowiedzi');
  });

  it('spór zatrzymuje też plik za miesiąc sprzedaży, choć korektę wystawiono później, a innych miesięcy nie rusza', async () => {
    const pierwotna = { issue_date: '2027-01-15', sale_date: '2027-01-15' };
    const plik = async (miesiac: string, odpowiedz: string | null, p: Record<string, unknown> | null = pierwotna, zapisana: string | null = 'nowa_okolicznosc') => (await luty(zapisana, odpowiedz, 100, {}, { miesiac, pierwotna: p })).plik;
    expect([await plik('2027-01', 'blad_w_dniu_sprzedazy'), await plik('2027-02', 'blad_w_dniu_sprzedazy')]).toEqual([false, false]);
    expect([await plik('2026-12', 'blad_w_dniu_sprzedazy'), await plik('2027-03', 'blad_w_dniu_sprzedazy')]).toEqual([true, true]);
    // Bez sporu plik za styczeń ma samą fakturę ze stycznia, bez korekty z lutego.
    for (const odpowiedz of [null, 'nowa_okolicznosc']) {
      expect(await luty('nowa_okolicznosc', odpowiedz, 100, {}, { miesiac: '2027-01', pierwotna })).toMatchObject({ plik: true, ile: 1, spor: null });
    }
    // Sprzedaż z grudnia: styczeń leży między nią a korektą, więc dotyczy go tylko odpowiedź „cofnięcie”.
    const grudzien = { issue_date: '2026-12-15', sale_date: '2026-12-15' };
    expect([await plik('2027-01', 'blad_w_dniu_sprzedazy', grudzien), await plik('2027-01', 'cofniecie_korekty', grudzien)]).toEqual([true, false]);
    // Nieznana faktura: korekta może należeć do każdego miesiąca do swojego wystawienia.
    expect([await plik('2026-12', 'blad_w_dniu_sprzedazy', null), await plik('2027-03', 'blad_w_dniu_sprzedazy', null)]).toEqual([false, true]);
  });

  it('zwykła faktura nie ma sporu, choćby była przy niej odpowiedź o korektę: ten sam warunek co w księgach', async () => {
    for (const miesiac of ['2027-01', '2027-02']) expect(await luty(null, 'bledny_nip', 100, {}, { rodzaj: 'regular', miesiac })).toMatchObject({ spor: null, plik: true });
  });

  it('pliki inne niż VAT i okres bez odpowiedzi o korekty działają jak dotąd', async () => {
    expect(await luty('nowa_okolicznosc', 'blad_rachunkowy', -100, {}, { vat: false })).toMatchObject({ spor: null, ile: 1 });
    expect(await luty('nowa_okolicznosc', null)).toMatchObject({ spor: null, plik: true, ile: 1 });
  });

  it('miesiąc VAT poprawianej faktury inny niż miesiąc jej sprzedaży też jest zatrzymany', async () => {
    const plik = async (miesiac: string, pierwotna: Record<string, unknown>, odpowiedz = 'blad_w_dniu_sprzedazy') => (await luty('nowa_okolicznosc', odpowiedz, 100, {}, { miesiac, pierwotna })).spor !== null;
    // Zaliczka idzie do miesiąca wystawienia (`okres-vat.ts`), choć dzień sprzedaży ma z grudnia.
    const zaliczka = { invoice_kind: 'advance', issue_date: '2027-01-10', sale_date: '2026-12-15' };
    expect([await plik('2026-11', zaliczka), await plik('2026-12', zaliczka), await plik('2027-01', zaliczka), await plik('2027-02', zaliczka)]).toEqual([false, true, true, true]);
    expect(await plik('2027-01', zaliczka, 'nowa_okolicznosc')).toBe(false);
    // Faktura przed dostawą: miesiąca program nie rozstrzyga, więc spór dotyczy obu.
    const przedDostawa = { issue_date: '2026-12-20', sale_date: '2027-01-15' };
    expect([await plik('2026-12', przedDostawa), await plik('2027-01', przedDostawa)]).toEqual([true, true]);
  });

  it('sporna korekta korekty: dnia sprzedaży plik nie zna, więc odmawia za każdy miesiąc do jej wystawienia', async () => {
    const pierwszaKorekta = { invoice_kind: 'correction', invoice_type: 'KOR', issue_date: '2027-01-20', sale_date: '2027-01-20' };
    const spor = async (miesiac: string) => (await luty('nowa_okolicznosc', 'blad_w_dniu_sprzedazy', 100, {}, { miesiac, pierwotna: pierwszaKorekta })).spor !== null;
    expect([await spor('2026-11'), await spor('2027-01'), await spor('2027-02'), await spor('2027-03')]).toEqual([true, true, true, false]);
  });
});
