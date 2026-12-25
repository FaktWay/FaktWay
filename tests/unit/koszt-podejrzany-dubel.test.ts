import { readFileSync } from 'node:fs';

import type { SupabaseClient } from '@supabase/supabase-js';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { KsiegaTelefonuOdpowiedz, PytaniaTelefonu, PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import type { VatTelefonuOdpowiedz } from '@/lib/api/mobile/kontrakt-ksiegowosc';
import { memoryClient, type MemoryTables, type Row } from './helpers/baza-w-pamieci';

/**
 * Z-077 (R-0029-v4, R-0070-v4, R-0071-v4): koszt, który wygląda na ten sam dokument, choć numer jest zapisany inaczej,
 * i paragony z tym samym numerem, a różną kwotą. Bez odpowiedzi klienta żaden odczyt nie podaje kwot. Prawdziwa ścieżka:
 * ekran KPiR i VAT telefonu, zapis odpowiedzi, `czytajKpir`, `czytajVat`, raport KPiR, eksport i karty kosztów na jednej
 * bazie w pamięci; atrapą jest funkcja bazy (jej zasady sprawdza tests/rls-dubel-kosztu.test.ts).
 */

const m = vi.hoisted(() => ({ biuro: false, forma: 'skala' }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/biuro/widok-kwot', async (orig) => ({ ...(await orig<object>()), firmaMaBiuro: async () => m.biuro, widziKwotyBiura: async () => true }));
vi.mock('@/lib/ksiegowosc/wylacznik', async (orig) => ({ ...(await orig<object>()), czyKsiegowoscWlaczona: async () => ({ wlaczony: true }) }));

import { ledgerForMobile } from '@/lib/api/mobile/ksiegowosc-ksiegi';
import { vatForMobile } from '@/lib/api/mobile/ksiegowosc-vat';
import { answerFromMobile } from '@/lib/api/mobile/ksiegowosc-zapisy';
import { getCostsWithKsefPurchases } from '@/lib/dashboard/costs';
import { ZdublowanyKosztError } from '@/lib/expenses/jeden-koszt-dokumentu';
import { fetchInvoicesForExport } from '@/lib/exports/data-fetcher';
import { sumyKpir } from '@/lib/ksiegowosc/kpir';
import { czytajKpir } from '@/lib/ksiegowosc/kpir-dane';
import { czytajVat } from '@/lib/ksiegowosc/vat-dane';
import { getKpirData } from '@/lib/reports/kpir-data';

const FIRMA = 'aaaaaaaa-0000-4000-8000-000000000001';
const uuid = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NIP = '5260001246';
const SPRZEDAWCA = 'Sklep Przykład';

/** Koszt z lutego 2027 na 1 000 zł netto i 230 zł VAT. */
const koszt = (n: number, o: Row = {}): Row => ({
  id: uuid(n), tenant_id: FIRMA, source: 'ocr_photo', ksef_invoice_id: null, seller_nip: NIP, seller_name: SPRZEDAWCA, seller_address: null,
  document_number: 'FV 12/2027', document_type: 'invoice', issue_date: '2027-02-05', net_amount: 1000, vat_amount: 230, gross_amount: 1230, vat_deductible_amount: 230,
  is_deductible: true, is_reviewed: true, kpir_column: 'col_13', category_label: 'Usługi', ocr_extracted_data: { document_type: 'invoice', currency: 'PLN' }, ...o,
});
const FAKTURA_KSEF = 'ffffffff-0000-4000-8000-000000000001';
const zKsef = (n: number, o: Row = {}) => koszt(n, { source: 'ksef_inbox', ksef_invoice_id: FAKTURA_KSEF, document_number: 'FV/12/2027', ocr_extracted_data: null, ...o });
/** Paragon z NIP ze zdjęcia; w 2027 r. KPiR bierze netto, a VAT nie daje. */
const paragon = (n: number, netto: number, o: Row = {}) =>
  koszt(n, { document_number: '0123', document_type: 'simplified_invoice', ocr_extracted_data: { document_type: 'simplified_invoice', currency: 'PLN' }, net_amount: netto, vat_amount: netto * 0.23, gross_amount: netto * 1.23, vat_deductible_amount: netto * 0.23, ...o });

let tabele: MemoryTables;
const rpc = vi.fn(async (nazwa: string, p: Row) => {
  expect(nazwa).toBe('dubel_kosztu_zapisz');
  if (p.p_wylacz) tabele.expenses!.find((e) => e.id === p.p_wylacz)!.is_deductible = false;
  const klucz = [String(p.p_koszt_a), String(p.p_koszt_b)].sort().join('').replace(/-/g, '');
  tabele.odpowiedzi_ksiegowe = (tabele.odpowiedzi_ksiegowe ?? []).filter((o) => o.dotyczy_id !== klucz);
  tabele.odpowiedzi_ksiegowe.push({ id: `o-${klucz}`, tenant_id: FIRMA, rodzaj: 'dubel_kosztu', dotyczy: 'koszt', dotyczy_id: klucz, odpowiedz: { dokument: p.p_dokument, ...(p.p_wylacz ? { wylacz: p.p_wylacz } : {}) } });
  return { data: { status: 'saved' } as { status: string; code?: string }, error: null };
});
const klient = () => ({ ...memoryClient(tabele), rpc }) as unknown as SupabaseClient;

function baza(...koszty: Row[]) {
  tabele = {
    tenants: [{ id: FIRMA, nip: '1234567890', name: 'Moja Firma', address_json: null, vat_exemption_basis: null }],
    tax_profiles: [{
      id: 'p1', tenant_id: FIRMA, valid_from: '2026-01-01', forma: m.forma, stawka_domyslna: m.forma === 'ryczalt' ? 1200 : null, zus_etap: 'pelny', zus_od: null, chorobowe: false,
      nrs_zus: null, najem: false, zus_inne_osoby: 'nie', zus_wylaczenie_ulg: null,
    }],
    invoices: [{ id: FAKTURA_KSEF, tenant_id: FIRMA, direction: 'incoming', ksef_status: 'accepted', ksef_environment: process.env.KSEF_ENV, ksef_number: `${NIP}-20270205-AAAAAAAAAAAA-01`, currency: 'PLN', issue_date: '2027-02-05' }] as Row[],
    expenses: koszty,
    odpowiedzi_ksiegowe: [],
  };
}

const LUTY = { od: '2027-02-01', do: '2027-02-28' };
const eksport = (okres = LUTY) =>
  fetchInvoicesForExport({ tenantId: FIRMA, periodStart: okres.od, periodEnd: okres.do, direction: 'issued', includeCorrections: true, includeExpenses: true }, klient() as never);

/** Kwota netto w KPiR i VAT z kosztów lutego w pełnych złotych albo zdanie odmowy, z każdego odczytu osobno. */
async function odczyty() {
  const kpir = await czytajKpir(klient(), FIRMA, 2027);
  const vat = await czytajVat(klient(), FIRMA, '2027-02', 0);
  const raport = await getKpirData(klient() as never, FIRMA, { month: '2', year: '2027' }, new Date('2027-02-20T12:00:00Z'));
  const plik = await eksport().then((d) => d.expenses.reduce((s, e) => s + e.netAmount, 0), (e: Error) => e.message);
  const karty = await getCostsWithKsefPurchases(klient() as never, FIRMA, { from: '2027-02-01', toExclusive: '2027-03-01' }).then((k) => k.reduce((s, e) => s + e.cost, 0), (e: Error) => e.message);
  return {
    kpir: kpir.ok ? sumyKpir(kpir.kpir.wiersze).kosztyGr / 100 : kpir.komunikat,
    vat: vat.ok ? (vat.wynik?.ok ? vat.wynik.naliczonyGr / 100 : 'brak kwoty') : vat.komunikat,
    raport: raport.currencyBlocked ?? raport.expenses.reduce((s, e) => s + Number(e.net_amount), 0),
    plik,
    karty,
  };
}
const kwoty = (netto: number, vat: number) => ({ kpir: netto, vat, raport: netto, plik: netto, karty: netto });
const BRAK = expect.stringMatching(/^Dwa koszty wyglądają na ten sam dokument: /) as unknown as string;
const WSZEDZIE_BRAK = { kpir: BRAK, vat: BRAK, raport: BRAK, plik: BRAK, karty: BRAK };

const dzwoniacy = () => ({ headers: {}, org: { tenantId: FIRMA, role: 'owner' }, db: klient(), user: { id: 'u1', email: 'a@b.test' } }) as unknown as MobileCaller;
const adres = (ekran: string, miesiac: string) => new Request(`https://x.test/api/mobile/v1/ksiegowosc/${ekran}?miesiac=${miesiac}`);
const ksiega = async (miesiac = '2027-02') => (await (await ledgerForMobile(dzwoniacy(), adres('ewidencja', miesiac))).json()) as KsiegaTelefonuOdpowiedz;
const ekranVat = async (miesiac = '2027-02') => (await (await vatForMobile(dzwoniacy(), adres('vat', miesiac))).json()) as VatTelefonuOdpowiedz & PytaniaTelefonu;
/** Jak aplikacja: odsyła wartość z listy pytania („ten_sam” z obiema kwotami, które klient widział). */
const odpowiedz = async (p: PytanieTelefonu, wybor: string, miesiac = '2027-02') => {
  const dokument = opcje(p).find((o) => o === wybor || o.startsWith(`${wybor}:`)) ?? wybor;
  const body = { miesiac, rodzaj: p.rodzaj, dotyczy: p.dotyczy, dotyczyId: p.dotyczyId, odpowiedz: { dokument } };
  const r = await answerFromMobile(dzwoniacy(), new Request('https://x.test/api/mobile/v1/ksiegowosc/odpowiedzi', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return { status: r.status, tresc: (await r.json()) as { zapisano?: true; error?: { message: string; field?: string } } };
};
const opcje = (p: PytanieTelefonu) => (p.pola[0]!.rodzaj === 'wybor' ? p.pola[0]!.opcje.map((o) => o.wartosc) : []);
const wlaczone = () => tabele.expenses!.filter((e) => e.is_deductible).map((e) => e.id);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-03-14T09:00:00Z') });
  Object.assign(m, { biuro: false, forma: 'skala' });
  rpc.mockClear();
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  };
});

describe('R-0029-v4: numer odczytany ze zdjęcia inaczej niż w KSeF', () => {
  it('do odpowiedzi każdy odczyt ma brak, a ekran KPiR i VAT pytanie; „ten sam dokument” zostawia koszt z KSeF: 1 000 zł i 230 zł VAT', async () => {
    baza(koszt(1), zKsef(2));
    expect(await odczyty()).toEqual(WSZEDZIE_BRAK);
    const k = await ksiega();
    expect(k).toMatchObject({ rodzaj: 'kpir', komunikat: null, sumy: null, wiersze: [], braki: [BRAK] });
    expect(k.pytania).toMatchObject([{ rodzaj: 'dubel_kosztu', dotyczy: 'koszt', odpowiedz: null }]);
    expect(opcje(k.pytania![0]!)).toEqual(['ten_sam:123000:123000', 'rozne']);
    const v = await ekranVat();
    expect(v).toMatchObject({ kwoty: null, komunikat: BRAK, pytania: k.pytania });

    expect(await odpowiedz(k.pytania![0]!, 'ten_sam')).toEqual({ status: 201, tresc: { zapisano: true } });
    expect(rpc).toHaveBeenCalledWith('dubel_kosztu_zapisz', { p_firma: FIRMA, p_koszt_a: uuid(1), p_koszt_b: uuid(2), p_dokument: 'ten_sam', p_wylacz: uuid(1), p_brutto_zostaje: 123_000, p_brutto_wylaczany: 123_000 });
    expect(wlaczone()).toEqual([uuid(2)]);
    expect(await odczyty()).toEqual(kwoty(1000, 230));
    expect((await ksiega()).pytania).toEqual([]);
    // Odpowiedź nie doszła do telefonu i aplikacja wysyła ją drugi raz: stan jest już taki, jak chciał klient.
    expect((await odpowiedz(k.pytania![0]!, 'ten_sam')).status).toBe(201);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('„dwa różne dokumenty”: 2 000 zł i 460 zł VAT bez ponownego pytania, a odpowiedź da się zmienić', async () => {
    baza(koszt(1), zKsef(2));
    const [p] = (await ekranVat()).pytania!;
    expect((await odpowiedz(p!, 'rozne')).status).toBe(201);
    expect(await odczyty()).toEqual(kwoty(2000, 460));
    for (const ekran of [await ksiega(), await ekranVat()]) expect(ekran.pytania).toMatchObject([{ odpowiedz: { dokument: 'rozne' }, odpowiedzTekst: expect.stringContaining('Dwa różne dokumenty') }]);
    expect((await ksiega('2027-01')).pytania).toEqual([]);
    expect((await odpowiedz(p!, 'ten_sam')).status).toBe(201);
    expect(await odczyty()).toEqual(kwoty(1000, 230));
    // Klient włącza wyłączony koszt z powrotem: program znowu nie wie, więc pyta od nowa.
    tabele.expenses![0]!.is_deductible = true;
    expect(await odczyty()).toEqual(WSZEDZIE_BRAK);
    expect((await ksiega()).pytania).toMatchObject([{ odpowiedz: null }]);
  });

  it('ryczałt: ewidencja przychodów działa, a pytanie stoi przy VAT i da się na nie odpowiedzieć', async () => {
    m.forma = 'ryczalt';
    baza(koszt(1), zKsef(2));
    expect(await ksiega()).toMatchObject({ rodzaj: 'ewidencja', braki: [], pytania: [] });
    const v = await ekranVat();
    expect(v).toMatchObject({ kwoty: null, komunikat: BRAK, pytania: [{ rodzaj: 'dubel_kosztu', odpowiedz: null }] });
    expect((await odpowiedz(v.pytania![0]!, 'ten_sam')).status).toBe(201);
    expect((await ekranVat()).pytania).toEqual([]);
  });

  it('ekran VAT w telefonie rysuje pytania bez warunku, także pod zdaniem odmowy, więc na ryczałcie jest gdzie odpowiedzieć', () => {
    // Ekrany telefonu nie uruchamiają się w vitest, więc sprawdzamy drzewo źródła: co stoi nad `<PytaniaKsiegi>` aż do funkcji ekranu.
    const plik = ts.createSourceFile('vat.tsx', readFileSync('mobile/src/app/(zakladki)/ksiegowosc/vat.tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const pytania: ts.JsxSelfClosingElement[] = [];
    const wyjsciaPrzyKomunikacie: string[] = [];
    const przejdz = (n: ts.Node): void => {
      if (ts.isJsxSelfClosingElement(n) && n.tagName.getText() === 'PytaniaKsiegi') pytania.push(n);
      if (ts.isIfStatement(n) && /\bd\.komunikat\b/.test(n.expression.getText())) wyjsciaPrzyKomunikacie.push(n.expression.getText());
      n.forEachChild(przejdz);
    };
    przejdz(plik);
    expect(pytania.map((p) => p.attributes.properties[0]!.getText())).toEqual(['pytania={d.pytania}']);
    expect(wyjsciaPrzyKomunikacie).toEqual([]);
    const nad: string[] = [];
    for (let n: ts.Node = pytania[0]!.parent; !ts.isFunctionLike(n); n = n.parent) nad.push(ts.isJsxElement(n) ? n.openingElement.tagName.getText() : ts.SyntaxKind[n.kind]!);
    expect(nad).toEqual(['EkranListy', 'JsxFragment', 'ParenthesizedExpression', 'ReturnStatement', 'Block']);
  });

  it('firma zwolniona z VAT dostaje przy VAT zdanie o zwolnieniu, nie o koszcie', async () => {
    baza(koszt(1), zKsef(2));
    tabele.tenants![0]!.vat_exemption_basis = 'art. 113 ust. 1';
    expect(await ekranVat()).toMatchObject({ zwolniona: true, pytania: [] });
  });

  it('dwie kopie spoza KSeF z różną kwotą: niższa zostaje, a wyższa wchodzi dopiero po potwierdzeniu', async () => {
    const dwie = () => baza(koszt(1), koszt(2, { document_number: 'FV-12-2027', source: 'manual', net_amount: 1200, vat_amount: 276, gross_amount: 1476, vat_deductible_amount: 276 }));
    for (const [dokument, zostaje] of [['ten_sam', 1], ['ten_sam_wyzsza', 2]] as const) {
      dwie();
      const [p] = (await ksiega()).pytania!;
      expect(opcje(p!)).toEqual(['ten_sam:123000:147600', 'ten_sam_wyzsza:147600:123000', 'rozne']);
      expect((await odpowiedz(p!, dokument)).status).toBe(201);
      expect(wlaczone()).toEqual([uuid(zostaje)]);
    }
  });
});

describe('R-0070-v4: paragony z tym samym numerem i dniem, a różną kwotą', () => {
  const dwa = () => baza(paragon(1, 60), paragon(2, 50));

  it('do odpowiedzi brak z pytaniem o numer kasy; ta sama kasa: 50 zł, potwierdzona wyższa kwota: 60 zł, dwie kasy: 110 zł', async () => {
    for (const [dokument, netto] of [['ten_sam', 50], ['ten_sam_wyzsza', 60], ['rozne', 110]] as const) {
      dwa();
      expect(await odczyty()).toEqual(WSZEDZIE_BRAK);
      const [p] = (await ksiega()).pytania!;
      expect(p!.tresc).toContain('numer kasy');
      expect(opcje(p!)).toEqual(['ten_sam:6150:7380', 'ten_sam_wyzsza:7380:6150', 'rozne']);
      expect((await odpowiedz(p!, dokument)).status).toBe(201);
      expect(await odczyty(), dokument).toEqual(kwoty(netto, 0));
    }
  });

  it('kwota poprawiona po pokazaniu pytania: „ten sam dokument” na starą kwotę nie przechodzi, przy żadnym z dwóch kosztów', async () => {
    for (const [ktory, kwota] of [[0, 738], [1, 60]] as const) {
      dwa();
      const [p] = (await ksiega()).pytania!;
      tabele.expenses![ktory]!.gross_amount = kwota;
      for (const wybor of ['ten_sam', 'ten_sam_wyzsza']) expect((await odpowiedz(p!, wybor)).status, `${ktory} ${wybor}`).toBe(422);
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('trzy paragony: pytanie o każdą parę, a kwota dopiero po ostatniej odpowiedzi', async () => {
    baza(paragon(1, 60), paragon(2, 50), paragon(3, 40));
    for (let zostalo = 3; zostalo > 0; zostalo--) {
      const czeka = (await ksiega()).pytania!.filter((p) => p.odpowiedz === null);
      expect(czeka).toHaveLength(zostalo);
      expect((await odczyty()).kpir).toEqual(BRAK);
      await odpowiedz(czeka[0]!, 'rozne');
    }
    expect(await odczyty()).toEqual(kwoty(150, 0));
  });

  it('paragony z różnych dni to różne paragony, bez pytania', async () => {
    baza(paragon(1, 60), paragon(2, 50, { issue_date: '2027-02-06' }));
    expect(await odczyty()).toEqual(kwoty(110, 0));
  });
});

describe('karty kosztów: faktura z KSeF, która nie ma jeszcze kosztu', () => {
  const karty = () => getCostsWithKsefPurchases(klient() as never, FIRMA, { from: '2027-02-01', toExclusive: '2027-03-01' }).then((k) => k.map((e) => e.cost), (e: Error) => e.message);
  const zFaktura = (numer: string, o: Row = {}) => {
    baza(koszt(1));
    Object.assign(tabele.invoices![0]!, { origin: 'ksef_inbox', internal_number: numer, seller_nip: NIP, net_total: 1000, vat_total: 230, gross_total: 1230, linked_expenses: [], ...o });
  };

  it('numer zapisany inaczej: odmowa zamiast 2 000 zł, a zdjęcie wyłączone z KPiR ją zdejmuje', async () => {
    zFaktura('FV/12/2027');
    expect(await karty()).toEqual(BRAK);
    tabele.expenses![0]!.is_deductible = false;
    expect(await karty()).toEqual([1000]);
  });

  it('odpowiedź zapisana przez operatora liczy oba', async () => {
    zFaktura('FV/12/2027');
    tabele.odpowiedzi_ksiegowe!.push({ id: 'o1', tenant_id: FIRMA, rodzaj: 'dubel_kosztu', dotyczy: 'koszt', dotyczy_id: `${uuid(1)}${FAKTURA_KSEF}`.replace(/-/g, ''), odpowiedz: { dokument: 'rozne' } });
    expect(await karty()).toEqual([1000, 1000]);
  });

  it('ten sam numer liczy się raz bez odmowy, jak dotąd, a inny dokument osobno', async () => {
    zFaktura('fv 12/2027');
    expect(await karty()).toEqual([1000]);
    zFaktura('FV/13/2027');
    expect(await karty()).toEqual([1000, 1000]);
  });
});

describe('bez pytania', () => {
  it('„1/02” z 2.02.2026 i „1/02” z 2.02.2027 to dwa koszty po 100 zł, także w odczycie obu lat', async () => {
    const setka = { document_number: '1/02', net_amount: 100, vat_amount: 23, gross_amount: 123, vat_deductible_amount: 23 };
    baza(koszt(1, { ...setka, issue_date: '2026-02-02' }), koszt(2, { ...setka, issue_date: '2027-02-02' }));
    expect((await eksport({ od: '2026-01-01', do: '2027-12-31' })).expenses.map((e) => e.netAmount)).toEqual([100, 100]);
    for (const rok of [2026, 2027]) {
      const k = await czytajKpir(klient(), FIRMA, rok);
      expect(k.ok && sumyKpir(k.kpir.wiersze).kosztyGr).toBe(10_000);
    }
    expect((await ksiega()).pytania).toEqual([]);
  });

  it('dwa koszty z KSeF nigdy nie są podejrzane', async () => {
    baza(zKsef(1), zKsef(2, { document_number: 'FV 12/2027' }));
    expect(await odczyty()).toEqual(kwoty(2000, 460));
    expect((await ksiega()).pytania).toEqual([]);
  });

  it('inny sprzedawca, brak numeru i numer z innymi znakami', async () => {
    baza(koszt(1, { seller_nip: '1111111111' }), koszt(2, { document_number: ' - ' }), koszt(3, { document_number: '–/' }), koszt(4, { document_number: 'FV 13/2027' }), zKsef(5));
    expect(await odczyty()).toEqual(kwoty(5000, 1150));
  });
});

describe('R-0071-v4: pewny dubel zostaje odmową', () => {
  it('ten sam NIP, numer i rok: bez pytania, a zapisana odpowiedź „dwa różne dokumenty” niczego nie zdejmuje', async () => {
    // Numery różnią się znakiem, więc klient odpowiada; potem poprawia numer w koszcie tak, jak jest w KSeF.
    baza(koszt(1), zKsef(2));
    const [p] = (await ksiega()).pytania!;
    expect((await odpowiedz(p!, 'rozne')).status).toBe(201);
    tabele.expenses![0]!.document_number = 'FV/12/2027';
    const o = await odczyty();
    for (const odmowa of [o.vat, o.raport, o.plik, o.karty]) expect(odmowa).toMatch(/^Ten sam dokument jest w kosztach więcej niż raz: /);
    expect(o.kpir).toContain('jest w kosztach 2 razy');
    expect((await ksiega()).pytania).toEqual([]);
    expect(await odpowiedz(p!, 'rozne')).toMatchObject({ status: 422 });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe('miesiąc, za który JPK_V7M jest już wysłany', () => {
  const KOREKTA = 'Kwoty VAT za luty 2027 zmieniły się po wysłaniu: różnią się od ostatniej deklaracji przyjętej przez MF, więc następny plik JPK_V7M za ten miesiąc będzie korektą.';
  const przyjeta = (okres: string, naliczony: number): Row => ({
    id: okres, tenant_id: FIRMA, rodzaj: 'JPK_V7M', okres, cel: 1, srodowisko: 'produkcja', skrot_pliku: 'x', deklaracja: { P_38: 0, P_39: 0, P_48: naliczony, P_51: 0, P_62: naliczony },
    stan: 'przyjeta', numer_referencyjny: 'b7', status_kod: 200, status_opis: null, upo_sciezka: null, blad: null, utworzono_o: '2027-03-10T10:00:00Z', wyslano_o: null, zakonczono_o: '2027-03-10T11:00:00Z',
  });
  /** Luty przyjęty przed tą zmianą: koszt policzony dwa razy, 460 zł VAT naliczonego. Styczeń daje nadwyżkę 0 zł. */
  const wyslany = () => {
    vi.stubEnv('JPK_MF_ENV', 'produkcja');
    baza(koszt(1), zKsef(2));
    tabele.jpk_submissions = [przyjeta('2027-01-01', 0), przyjeta('2027-02-01', 460)];
  };

  it('pytanie uprzedza o korekcie, „ten sam dokument” daje 230 zł i zdanie o korekcie, a „dwa różne dokumenty” zostawia wysłane 460 zł', async () => {
    for (const [wybor, naliczony, korekta] of [['ten_sam', 23_000, true], ['rozne', 46_000, false]] as const) {
      wyslany();
      const przed = await ekranVat();
      expect(przed).toMatchObject({ kwoty: null, komunikat: BRAK });
      expect(przed.pytania![0]!.tresc).toContain('jest już wysłany, a odpowiedź zmieni kwoty, następny plik będzie korektą');
      // Odpowiedź z ekranu innego miesiąca działa tak samo: KPiR stoi cały rok, więc pytanie jest przy każdym miesiącu.
      const [p] = (await ksiega('2027-03')).pytania!;
      expect((await odpowiedz(p!, wybor, '2027-03')).status).toBe(201);
      const po = await ekranVat();
      expect(po.kwoty).toMatchObject({ naliczonyGr: naliczony });
      expect(po.podpis!.includes(KOREKTA), wybor).toBe(korekta);
    }
  });
});

describe('wyjścia i zapis', () => {
  it('eksport: podejrzenie to dla zadania ta sama odmowa bez ponawiania co pewny dubel', async () => {
    baza(koszt(1), zKsef(2));
    await expect(eksport()).rejects.toBeInstanceOf(ZdublowanyKosztError);
  });

  it('„Uwzględnij w KPiR” wyłączone przy jednym z dwóch kosztów zdejmuje brak, także w firmie z biurem', async () => {
    for (const biuro of [false, true]) {
      m.biuro = biuro;
      baza(koszt(1), zKsef(2));
      expect(await odczyty()).toEqual(WSZEDZIE_BRAK);
      tabele.expenses![0]!.is_deductible = false;
      expect(await odczyty()).toEqual(kwoty(1000, 230));
    }
  });

  it('klient biura też dostaje pytanie i może odpowiedzieć', async () => {
    m.biuro = true;
    baza(koszt(1), zKsef(2));
    const [p] = (await ksiega()).pytania!;
    expect((await odpowiedz(p!, 'ten_sam')).status).toBe(201);
    expect((await odczyty()).kpir).toBe(1000);
  });

  it('zapis przyjmuje tylko odpowiedź z listy na parę, która dziś jest podejrzana', async () => {
    baza(koszt(1), zKsef(2), koszt(3, { document_number: 'FV 77' }));
    const [p] = (await ksiega()).pytania!;
    expect((await odpowiedz(p!, 'nie_wiem')).tresc.error).toMatchObject({ field: 'dokument' });
    // Przy koszcie z KSeF nie ma wyboru kwoty.
    expect((await odpowiedz(p!, 'ten_sam_wyzsza')).status).toBe(422);
    const para = (a: number, b: number) => `${uuid(a)}${uuid(b)}`.replace(/-/g, '');
    for (const zle of [para(1, 3), para(1, 9), para(1, 1), 'x', uuid(1)]) expect((await odpowiedz({ ...p!, dotyczyId: zle }, 'rozne')).status, zle).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce({ data: { status: 'refused', code: 'changed' }, error: null });
    expect((await odpowiedz(p!, 'ten_sam')).status).toBe(422);
  });

  it('błąd odczytu odpowiedzi to nie „dwa różne dokumenty”: kwot nie ma', async () => {
    baza(koszt(1), zKsef(2));
    const dobry = memoryClient(tabele);
    const zly = { from: (t: string) => { if (t === 'odpowiedzi_ksiegowe') throw new Error('awaria'); return dobry.from(t); } } as unknown as SupabaseClient;
    expect((await czytajKpir(zly, FIRMA, 2027)).ok).toBe(false);
    expect((await czytajVat(zly, FIRMA, '2027-02', 0)).ok).toBe(false);
  });

  it('treść braku i pytania: oba numery i źródła, wyjście, bez nazwy sprzedawcy', async () => {
    baza(koszt(1), zKsef(2));
    const { braki, pytania } = await ksiega();
    const [p] = pytania!;
    for (const tekst of [braki[0]!, p!.tresc]) {
      expect(tekst).toContain('FV/12/2027 z 05.02.2027 (ze Skrzynki KSeF');
      expect(tekst).toContain('FV 12/2027 z 05.02.2027 (ze zdjęcia');
    }
    expect(braki[0]).toContain('Uwzględnij w KPiR');
    expect(braki[0]).toContain('Pomocy');
    expect(JSON.stringify([braki, pytania])).not.toContain(SPRZEDAWCA);
  });
});
