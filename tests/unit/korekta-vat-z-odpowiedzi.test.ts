import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { JPK_DOCUMENT_REFUSAL_PREFIX, JpkDocumentNotSupportedError } from '@/lib/exports/jpk-fa-generator';
import { summarizeJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { SpornaKorektaVatError } from '@/lib/exports/okres-vat';
import { NAZWY_PRZYCZYN, PRZYCZYNY_KOREKTY } from '@/lib/ksiegowosc/korekty';
import { fakePostgrest } from '../helpers/fake-postgrest';

const m = vi.hoisted(() => ({ wylacznik: vi.fn() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: m.wylacznik }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => false }));
beforeEach(() => void m.wylacznik.mockResolvedValue({ wlaczony: true }));

/** Poprawiana faktura: bez niej księgi mają brak, a VAT odmawia. */
const STYCZEN = { issue_date: '2027-01-15', sale_date: '2027-01-15', net_total: 1000, vat_total: 230, gross_total: 1230 };

/** Z-076: miesiąc VAT i miesiąc przychodu korekty wynikają z jednej przyczyny (D35). */
describe('JPK_V7M a odpowiedź o przyczynie korekty', () => {
  /** Prawdziwy odczyt eksportu i podsumowanie VAT za luty, w którym wystawiono korektę: przyczyna i to, czy plik powstaje. */
  const luty = async (zapisana: string | null, odpowiedz: string | null, netto = 100, z: Record<string, unknown> = {}, { vat: doVat = true, awaria = false, rodzaj = 'correction', miesiac = '2027-02', pierwotna = STYCZEN as Record<string, unknown> | null, kwoty = {} as Record<string, unknown> } = {}) => {
    const vat = netto * 0.23;
    const korekta = {
      id: 'k1', tenant_id: 'f', direction: 'outgoing', ksef_status: 'accepted', ksef_environment: process.env.KSEF_ENV, internal_number: 'KOR/1', ksef_number: 'N-2', issue_date: '2027-02-10', sale_date: rodzaj === 'correction' ? '2027-01-15' : '2027-02-10',
      net_total: netto, vat_total: vat, gross_total: netto + vat, invoice_kind: rodzaj, invoice_type: rodzaj === 'correction' ? 'KOR' : 'VAT', correction_type: 'amount_change', correction_cause: zapisana, parent_invoice_id: pierwotna ? 'p' : null, currency: 'PLN', fa3_data: {}, special_data: null,
      buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: null, ...kwoty,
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
  const BEZ_OKRESU = ['bledny_nip', 'cofniecie_korekty'];

  it('każda odpowiedź przy każdej zapisanej przyczynie: liczy się odpowiedź, a gdy miesiąca VAT przy niej nie rozstrzygamy, plik nie powstaje', async () => {
    for (const zapisana of [null, ...PRZYCZYNY_KOREKTY]) {
      for (const odpowiedz of [null, ...PRZYCZYNY_KOREKTY]) {
        for (const netto of [100, -100]) {
          const opis = `${zapisana} -> ${odpowiedz}, ${netto}`;
          const liczona = odpowiedz ?? zapisana;
          // W górę: błąd z dnia sprzedaży należy do miesiąca sprzedaży (art. 29a ust. 17), więc plik za luty go nie weźmie. W dół: miesiąc wystawienia (ust. 13).
          const plik = !BEZ_OKRESU.includes(liczona ?? '') && (netto < 0 || !BLEDY_SPRZEDAZY.includes(liczona ?? ''));
          const wynik = await luty(zapisana, odpowiedz, netto);
          expect(wynik.plik, opis).toBe(plik);
          if (plik) expect(wynik, opis).toMatchObject({ spor: null, przyczyna: liczona });
        }
      }
    }
  });

  it('wyłączony moduł: każda inna przyczyna zatrzymuje plik, bo odpowiedzi nie widać', async () => {
    m.wylacznik.mockResolvedValue({ wlaczony: false });
    for (const odpowiedz of PRZYCZYNY_KOREKTY) expect((await luty('blad_rachunkowy', odpowiedz, -100)).spor !== null, odpowiedz).toBe(odpowiedz !== 'blad_rachunkowy');
  });

  it('komunikat ma numer, datę i powód, a dalsza droga zależy od wyłącznika: zmiana odpowiedzi na stronie korekty albo Pomoc', async () => {
    const { spor } = await luty('nowa_okolicznosc', 'blad_rachunkowy');
    for (const tekst of [JPK_DOCUMENT_REFUSAL_PREFIX, 'KOR/1 (KSeF N-2)', 'z 10.02.2027', NAZWY_PRZYCZYN.blad_rachunkowy, 'miesiąca sprzedaży', 'Odpowiedź można zmienić na stronie tej korekty']) expect(spor).toContain(tekst);
    m.wylacznik.mockResolvedValue({ wlaczony: false });
    const ukryta = (await luty('nowa_okolicznosc', 'blad_rachunkowy')).spor;
    for (const tekst of ['KOR/1 (KSeF N-2)', 'Księgowość jest teraz dla tej firmy wyłączona', 'zgłoszeniu w Pomocy']) expect(ukryta).toContain(tekst);
    expect(m.wylacznik).toHaveBeenLastCalledWith(expect.anything(), 'f', 'ewidencja');
    m.wylacznik.mockRejectedValue(new Error('awaria wyłącznika'));
    await expect(luty('nowa_okolicznosc', 'blad_rachunkowy', -100)).rejects.toThrow('awaria wyłącznika');
    // Bez innej przyczyny plik od wyłącznika nie zależy.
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

  it.each(BEZ_OKRESU)('%s na samej korekcie: odmowa w miesiącu sprzedaży i wystawienia, bez odpowiedzi, przy zgodnej odpowiedzi i przy wyłączonym module', async (zapisana) => {
    for (const wlaczony of [true, false]) {
      m.wylacznik.mockResolvedValue({ wlaczony });
      for (const odpowiedz of [null, zapisana]) {
        for (const netto of [100, -100]) {
          const plik = async (miesiac: string) => (await luty(zapisana, odpowiedz, netto, {}, { miesiac })).plik;
          const opis = JSON.stringify([wlaczony, odpowiedz, netto]);
          expect([await plik('2026-12'), await plik('2027-01'), await plik('2027-02'), await plik('2027-03')], opis).toEqual([true, false, false, true]);
        }
      }
    }
    const { spor } = await luty(zapisana, null, 100, {}, { miesiac: '2027-01' });
    for (const tekst of ['KOR/1 (KSeF N-2)', `a jej przyczyna to: ${NAZWY_PRZYCZYN[zapisana as 'bledny_nip']}`, 'poza FaktWay', 'zgłoszeniu w Pomocy']) expect(spor).toContain(tekst);
    expect(spor).not.toContain('Odpowiedź');
    // Odpowiedź inna niż na korekcie obowiązuje: zmniejszenie z nowej okoliczności to miesiąc wystawienia.
    m.wylacznik.mockResolvedValue({ wlaczony: true });
    expect(await luty(zapisana, 'nowa_okolicznosc', -100)).toMatchObject({ spor: null, plik: true, przyczyna: 'nowa_okolicznosc' });
    // Pliki inne niż VAT (np. JPK_FA) biorą korektę jak dotąd: miesiąca od przyczyny nie liczą.
    expect(await luty(zapisana, null, -100, {}, { vat: false })).toMatchObject({ spor: null, przyczyna: zapisana, ile: 1 });
  });

  it.each(BEZ_OKRESU)('%s do faktury sprzed dostawy: odmowa także w miesiącu dostawy, choć korektę wystawiono wcześniej, z odpowiedzią i bez', async (przyczyna) => {
    const pierwotna = { issue_date: '2027-01-20', sale_date: '2027-04-05' };
    for (const [zapisana, odpowiedz] of [[przyczyna, null], [przyczyna, przyczyna], [null, przyczyna]] as const) {
      expect((await luty(zapisana, odpowiedz, -100, {}, { miesiac: '2027-04', pierwotna })).spor, `${zapisana} -> ${odpowiedz}`).toContain('KOR/1');
    }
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

  it('odpowiedź, przy której miesiąc VAT jest pewny (wystawienia), nie zatrzymuje miesiąca sprzedaży', async () => {
    const pierwotna = { issue_date: '2027-01-15', sale_date: '2027-01-15' };
    for (const [zapisana, odpowiedz, netto] of [['blad_rachunkowy', 'nowa_okolicznosc', 100], [null, 'blad_rachunkowy', -100]] as const) {
      expect(await luty(zapisana, odpowiedz, netto, {}, { miesiac: '2027-01', pierwotna })).toMatchObject({ spor: null, plik: true, ile: 1 });
      expect(await luty(zapisana, odpowiedz, netto, {}, { pierwotna })).toMatchObject({ spor: null, przyczyna: odpowiedz, plik: true });
    }
  });

  it('netto w dół, a VAT w górę (zmiana stawki): błąd z dnia sprzedaży zatrzymuje miesiąc korekty i sprzedaży, a nowa okoliczność nie', async () => {
    const wynik = async (odpowiedz: string, miesiac: string) => (await luty(null, odpowiedz, -100, {}, { miesiac, kwoty: { net_total: -100, vat_total: 50, gross_total: -50 } })).spor !== null;
    expect([await wynik('blad_w_dniu_sprzedazy', '2027-01'), await wynik('blad_w_dniu_sprzedazy', '2027-02')]).toEqual([true, true]);
    expect([await wynik('nowa_okolicznosc', '2027-01'), await wynik('nowa_okolicznosc', '2027-02')]).toEqual([false, false]);
  });
});
