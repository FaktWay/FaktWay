import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { JpkDocumentNotSupportedError } from '@/lib/exports/jpk-fa-generator';
import { summarizeJpkV7m } from '@/lib/exports/jpk-v7m-generator';
import { brakWOdpowiedzi, ocenKorekte, odczytajOdpowiedzKorekta, pytanieOKorekteDlaTelefonu, type DaneKorekty, type PierwotnaKorekty } from '@/lib/ksiegowosc/korekty';
import { ocenyKorekt, pozycjeKorekty, type KorektaFirmy, type NowaFaktura } from '@/lib/ksiegowosc/korekty-dane';
import { CORRECTION_CAUSES } from '@/lib/validators/invoice-validators';
import { fakePostgrest } from '../helpers/fake-postgrest';

const m = vi.hoisted(() => ({ wylacznik: vi.fn() }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: m.wylacznik }));
beforeEach(() => void m.wylacznik.mockResolvedValue({ wlaczony: true }));

/** Z-076: sama reguła korekt (R-0031-v5, R-0075-v7, art. 14 ust. 1m ustawy o PIT). Kwoty w ewidencji i KPiR sprawdza część, która ją do nich podłącza. */

const kwoty = (netto: number) => ({ netto, vat: Math.round(netto * 0.23), brutto: netto + Math.round(netto * 0.23) });
const PIERWOTNA: PierwotnaKorekty = {
  numer: 'FV/1', dataWystawienia: '2027-01-15', sprzedaz: '2027-01-15', dzien: '2027-01-15', kwoty: kwoty(500_000), waluta: 'PLN',
  zaliczkowa: false, paragon: false, niepewna: false, majatek: false, okres: 'nie', najem: false,
};
const NIC = { przyczyna: 'nowa_okolicznosc', okolicznosci: 'nie' } as const;
const dane = (z: Partial<DaneKorekty> = {}, p: Partial<PierwotnaKorekty> = {}): DaneKorekty => ({
  id: 'k1', numer: 'KOR/1', dataWystawienia: '2027-02-10', dataSprzedazy: null, kwoty: kwoty(-100_000), waluta: 'PLN', przyczyna: null, odpowiedz: NIC,
  pierwotna: { ...PIERWOTNA, ...p }, ilePoprawia: 1, datyPoprawianych: [], pozycje: 'zgodne', wczesniejsze: [], wczesniejszeNieznane: [], niepewna: false, noweFaktury: [], forma: 'ta_sama', ...z,
});
const wczesniejsza = (netto: number, dzien: string | 'poza' | null = '2027-01-20') => ({ numer: 'KOR/0', kwoty: kwoty(netto), dzien });

describe('reguła korekt', () => {
  it('trzy przyczyny bez wyjątków: dzień wynika z przyczyny i dat (`null`), a pytanie zostaje do zmiany', () => {
    for (const przyczyna of ['blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc'] as const) {
      expect(ocenKorekte(dane({ odpowiedz: { ...NIC, przyczyna } }))).toMatchObject({ wynik: null, pytanie: { dotyczyId: 'k1', miesiace: ['2027-01', '2027-02'] } });
    }
  });

  it.each<[string, DaneKorekty, RegExp]>([
    ['zbiorcza', dane({ ilePoprawia: 2 }), /kilka faktur/],
    ['nieznana faktura', dane({ pierwotna: null, datyPoprawianych: ['2027-01-03'] }), /nie ma w FaktWay/],
    ['zaliczka albo rozliczenie', dane({}, { zaliczkowa: true }), /zaliczkową/],
    ['paragon', dane({}, { paragon: true }), /paragonu/],
    ['waluta', dane({ waluta: 'EUR' }), /walucie/],
    ['niepewny import faktury', dane({}, { niepewna: true }), /pewnego dnia/],
    ['majątek', dane({}, { majatek: true }), /rzeczy używanej/],
    ['usługa za okres', dane({}, { okres: 'tak' }), /za okres/],
    ['okres bez odpowiedzi', dane({}, { okres: 'czeka' }), /czeka pytanie o okres/],
    ['faktura przed miesiącem sprzedaży', dane({}, { dataWystawienia: '2026-12-30' }), /przed miesiącem sprzedaży/],
    ['korekta przed sprzedażą', dane({ dataWystawienia: '2027-01-10' }), /wcześniejszą niż sprzedaż/],
    ['sama data', dane({ kwoty: kwoty(0), dataSprzedazy: '2027-03-01' }), /samą datę/],
    ['nowa pozycja', dane({ pozycje: 'nowa' }), /nową pozycję/],
    ['pozycje w górę i w dół', dane({ pozycje: 'rozne' }), /obniża inne/],
    ['druga korekta', dane({ wczesniejsze: [wczesniejsza(-50_000)] }), /kolejną korektą/],
    ['trzecia korekta', dane({ wczesniejsze: [wczesniejsza(100_000), wczesniejsza(5)] }), /kolejną korektą/],
    ['zmiana formy', dane({ forma: 'zmieniona' }), /formy opodatkowania/],
  ])('%s: brak bez pytania, z drogą do księgowej, w każdym możliwym miesiącu', (nazwa, k, powod) => {
    const { wynik, pytanie } = ocenKorekte(k);
    if (wynik?.stan !== 'brak') throw new Error('kwota zamiast braku');
    expect(pytanie).toBeNull();
    for (const b of wynik.braki) expect(b.komunikat).toMatch(powod);
    expect(wynik.braki[0].komunikat).toMatch(nazwa === 'okres bez odpowiedzi' ? /w aplikacji/ : /księgowa/);
    expect(wynik.braki.map((b) => b.dzien.slice(0, 7))).toEqual(nazwa === 'sama data' ? ['2027-01', '2027-02', '2027-03'] : nazwa === 'korekta przed sprzedażą' ? ['2027-01'] : ['2027-01', '2027-02']);
  });

  it.each<[string, DaneKorekty, RegExp]>([
    ['bez przyczyny', dane({ odpowiedz: null }), /nie ma podanej przyczyny/],
    ['bez odpowiedzi', dane({ odpowiedz: null, przyczyna: 'nowa_okolicznosc' }), /czeka na odpowiedź/],
    ['„tak”', dane({ odpowiedz: { ...NIC, okolicznosci: 'tak' } }), /szczególnych okoliczności/],
    ['„nie wiem”', dane({ odpowiedz: { ...NIC, okolicznosci: 'nie_wiem' } }), /nie są znane/],
    ['cofnięcie bez wcześniejszej', dane({ odpowiedz: { ...NIC, przyczyna: 'cofniecie_korekty' } }), /takiej korekty tej faktury nie ma/],
    ['przywrócenie kwot z inną przyczyną', dane({ wczesniejsze: [wczesniejsza(100_000)] }), /przywraca kwoty/],
    ['cofnięcie korekty z błędnym NIP', dane({ wczesniejsze: [wczesniejsza(100_000, 'poza')], odpowiedz: { ...NIC, przyczyna: 'cofniecie_korekty' } }), /nie zmieniła przychodu/],
    ['cofnięcie nieustalonej korekty', dane({ wczesniejsze: [wczesniejsza(100_000, null)], odpowiedz: { ...NIC, przyczyna: 'cofniecie_korekty' } }), /nie jest jeszcze ustalony/],
    ['błędny NIP bez wyzerowania', dane({ odpowiedz: { ...NIC, przyczyna: 'bledny_nip' } }), /nie zeruje faktury/],
    ['błędny NIP bez nowej faktury', dane({ kwoty: kwoty(-500_000), odpowiedz: { ...NIC, przyczyna: 'bledny_nip' } }), /nie ma przyjętej w KSeF nowej faktury/],
  ])('%s: brak z pytaniem', (_, k, powod) => {
    const { wynik, pytanie } = ocenKorekte(k);
    expect(wynik).toMatchObject({ stan: 'brak', braki: expect.arrayContaining([expect.objectContaining({ komunikat: expect.stringMatching(powod) })]) });
    expect(pytanie).not.toBeNull();
  });

  it('odpowiedź: przyczyna i okoliczności są wymagane, a o omyłkę i o fakturę innego nabywcy tylko wtedy, gdy zmienia to miesiąc', () => {
    expect(odczytajOdpowiedzKorekta('faktura', { okolicznosci: 'nie' })).toMatchObject({ ok: false, pole: 'przyczyna' });
    expect(odczytajOdpowiedzKorekta('szablon', NIC)).toMatchObject({ ok: false, komunikat: expect.stringContaining('faktury korygującej') });
    const cofniecie = ocenKorekte(dane({ odpowiedz: null, wczesniejsze: [wczesniejsza(100_000)] })).pytanie!;
    expect(brakWOdpowiedzi(cofniecie, { przyczyna: 'cofniecie_korekty', okolicznosci: 'nie' })?.pole).toBe('omylka');
    expect(pytanieOKorekteDlaTelefonu(cofniecie).pola.map((p) => p.klucz)).toEqual(['przyczyna', 'omylka', 'okolicznosci']);
    const zero = ocenKorekte(dane({ odpowiedz: null, kwoty: kwoty(-500_000), noweFaktury: [{ id: 'n', numer: 'FV/2' }] })).pytanie!;
    expect([brakWOdpowiedzi(zero, NIC)?.pole, brakWOdpowiedzi(zero, { ...NIC, przyczyna: 'bledny_nip' })]).toEqual(['nowa', null]);
  });
});

describe('pozycje korekty z koperty', () => {
  const poz = (name: string, unitPriceNet: number) => ({ name, unit: 'szt.', quantity: 1, unitPriceNet, vatRate: '23' });
  const co = (linesBefore: object[], linesAfter: object[]) => pozycjeKorekty({ correctionType: 'before_after', linesBefore, linesAfter });
  it('zgodne, w górę i w dół, nowa, nieznane', () => {
    const [A, B] = [poz('A', 30), poz('B', 20)];
    expect([co([A, B], [A]), co([A, B], [poz('A', 10), B]), co([A, B], [poz('A', 40), poz('B', 10)]), co([A], [A, B]), co([A], [poz('C', 10)]), co([A], [poz('C', 30)])]).toEqual(['zgodne', 'zgodne', 'rozne', 'nowa', 'nowa', 'zgodne']);
    expect([pozycjeKorekty({ correctionType: 'cancellation' }), pozycjeKorekty(null)]).toEqual(['zgodne', 'nieznane']);
  });
});

describe('korekty firmy', () => {
  const kor = (id: string, z: Partial<KorektaFirmy> = {}): KorektaFirmy => ({
    ...dane({ id, numer: id, kwoty: kwoty(-500_000), przyczyna: 'bledny_nip' }), przyjeta: '', zPliku: [], dzien: '2027-02-10', bezOceny: false,
    pierwotna: { ...PIERWOTNA, id: 'fv-1', numerKsef: 'N-1', nip: '1' }, ...z,
  });
  const nowa: NowaFaktura = { id: 'n', numer: 'FV/2', dataWystawienia: '2027-02-10', sprzedaz: '2027-01-15', kwoty: kwoty(500_000), waluta: 'PLN', nip: '2', zwykla: true };
  const klient = fakePostgrest({ sprzedaz_majatku: [] } as never) as unknown as SupabaseClient;
  const wersje = [{ validFrom: '2026-01-01', forma: 'skala' }] as never;
  const ocen = (k: KorektaFirmy[]) => ocenyKorekt(klient, 'f', k, new Map(k.map((x) => [x.id, { ...NIC, przyczyna: 'bledny_nip' as const }])), wersje, async () => [nowa]);

  it('jedna nowa faktura zastępuje jedną wyzerowaną, a przy dwóch nie wiadomo którą', async () => {
    expect([...(await ocen([kor('a')])).noweBezPrzychodu.keys()]).toEqual(['n']);
    const dwie = await ocen([kor('a'), kor('b', { pierwotna: { ...PIERWOTNA, id: 'fv-2', numerKsef: 'N-2', nip: '1' } })]);
    expect([dwie.noweBezPrzychodu.size, dwie.oceny.get('a')?.wynik?.stan, dwie.oceny.get('b')?.wynik?.stan]).toEqual([0, 'brak', 'brak']);
  });

  it('wcześniejsza korekta zbiorcza tej faktury i korekta bez środowiska KSeF też się liczą', async () => {
    const zbiorcza = kor('0', { dataWystawienia: '2027-01-20', pierwotna: null, zPliku: [{ numerKsef: 'N-1', dataWystawienia: null }, { numerKsef: 'N-9', dataWystawienia: null }] });
    const bezSrodowiska = kor('0', { dataWystawienia: '2027-01-20', bezOceny: true });
    for (const w of [zbiorcza, bezSrodowiska]) expect((await ocen([w, kor('a')])).oceny.get('a')?.pytanie).toBeNull();
  });
});

describe('VAT bierze przyczynę z odpowiedzi', () => {
  /** Prawdziwy odczyt eksportu i podsumowanie VAT za luty, w którym wystawiono korektę: przyczyna i to, czy plik powstaje. */
  const luty = async (zapisana: string | null, odpowiedz: string | null, netto = 100) => {
    const vat = netto * 0.23;
    const korekta = {
      id: 'k1', tenant_id: 'f', direction: 'outgoing', ksef_status: 'accepted', ksef_environment: process.env.KSEF_ENV, internal_number: 'KOR/1', ksef_number: 'N-2', issue_date: '2027-02-10', sale_date: '2027-01-15',
      net_total: netto, vat_total: vat, gross_total: netto + vat, invoice_kind: 'correction', invoice_type: 'KOR', correction_type: 'amount_change', correction_cause: zapisana, parent_invoice_id: null, currency: 'PLN', fa3_data: {}, special_data: null,
      buyer_data: { name: 'Klient', nip: '5252241585' }, seller_data: null,
    };
    const pozycja = { id: 'p1', invoice_id: 'k1', ordinal: 1, name: 'Usługa', unit: 'usł.', quantity: 1, unit_price_net: netto, net_amount: netto, vat_rate: '23', vat_amount: vat, gross_amount: netto + vat };
    const odpowiedzi = odpowiedz ? [{ id: 'o', tenant_id: 'f', rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: 'k1', odpowiedz: { ...NIC, przyczyna: odpowiedz } }] : [];
    const baza = fakePostgrest({ invoices: [korekta], invoice_line_items: [pozycja], odpowiedzi_ksiegowe: odpowiedzi } as never) as unknown as { from(t: string): { lte: unknown; or(f: string): unknown } };
    const firma = { select: () => firma, eq: () => firma, single: async () => ({ data: { nip: '5252241585', name: 'Firma', address_json: null }, error: null }) };
    const from = (t: string) => {
      const q = baza.from(t);
      q.lte = (k: string, v: string) => q.or(`${k}.lte.${v}`);
      return q;
    };
    const { issuedInvoices } = await fetchInvoicesForExport({ tenantId: 'f', periodStart: '2027-02-01', periodEnd: '2027-02-28', direction: 'issued' } as never, { from: (t: string) => (t === 'tenants' ? firma : from(t)) } as never);
    let plik = true;
    try {
      summarizeJpkV7m({ issuer: { nip: '5252241585', name: 'Firma', email: 'a@example.test', taxOfficeCode: '1433' }, periodStart: '2027-02-01', periodEnd: '2027-02-28', generatedAt: new Date('2027-03-01T10:00:00Z'), issuedInvoices });
    } catch (e) {
      if (!(e instanceof JpkDocumentNotSupportedError)) throw e;
      plik = false;
    }
    return { przyczyna: issuedInvoices[0]!.correctionCause, plik };
  };
  const BLEDY_SPRZEDAZY = ['blad_rachunkowy', 'blad_w_dniu_sprzedazy'];
  const BEZ_OKRESU = ['bledny_nip', 'cofniecie_korekty'];

  it('każda odpowiedź przy każdej zapisanej przyczynie: liczy się odpowiedź, a korekta idzie do miesiąca wystawienia albo plik nie powstaje', async () => {
    for (const zapisana of [null, 'blad_rachunkowy', 'blad_w_dniu_sprzedazy', 'nowa_okolicznosc']) {
      for (const odpowiedz of CORRECTION_CAUSES) {
        const opis = `${zapisana} -> ${odpowiedz}`;
        // W górę: błąd z dnia sprzedaży należy do miesiąca sprzedaży (art. 29a ust. 17), więc plik za luty go nie weźmie.
        expect(await luty(zapisana, odpowiedz), opis).toEqual({ przyczyna: odpowiedz, plik: odpowiedz === 'nowa_okolicznosc' });
        // W dół: miesiąc wystawienia (ust. 13), a dla dwóch nowych przyczyn okresu jeszcze nie ma.
        expect(await luty(zapisana, odpowiedz, -100), opis).toEqual({ przyczyna: odpowiedz, plik: !BEZ_OKRESU.includes(odpowiedz) });
      }
      // Bez odpowiedzi zostaje przyczyna z korekty.
      expect(await luty(zapisana, null)).toEqual({ przyczyna: zapisana, plik: !BLEDY_SPRZEDAZY.includes(zapisana ?? '') });
    }
  });

  it('wyłącznik: obszar ekranu z pytaniem, po wyłączeniu przyczyna z korekty, a nieznany stan zatrzymuje eksport', async () => {
    expect((await luty(null, 'bledny_nip')).przyczyna).toBe('bledny_nip');
    expect(m.wylacznik).toHaveBeenLastCalledWith(expect.anything(), 'f', 'ewidencja');
    m.wylacznik.mockResolvedValue({ wlaczony: false });
    expect(await luty(null, 'bledny_nip')).toEqual({ przyczyna: null, plik: true });
    m.wylacznik.mockRejectedValue(new Error('awaria wyłącznika'));
    await expect(luty(null, 'bledny_nip')).rejects.toThrow('awaria wyłącznika');
  });
});
