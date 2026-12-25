import type { SupabaseClient } from '@supabase/supabase-js';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { brakWOdpowiedzi, ocenKorekte, odczytajOdpowiedzKorekta, pytanieOKorekteDlaTelefonu, type DaneKorekty, type PierwotnaKorekty } from '@/lib/ksiegowosc/korekty';
import { ocenyKorekt, pozycjeKorekty, type KorektaFirmy, type NowaFaktura } from '@/lib/ksiegowosc/korekty-dane';
import { fakePostgrest } from '../helpers/fake-postgrest';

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

  it.each<[string, DaneKorekty, string[]]>([
    ['data sprzedaży na korekcie w innym miesiącu', dane({ dataSprzedazy: '2027-03-01' }), ['2027-01', '2027-02']],
    ['korekta ze stycznia do sprzedaży z grudnia', dane({ dataWystawienia: '2027-01-05' }, { dataWystawienia: '2026-12-10', sprzedaz: '2026-12-10', dzien: '2026-12-10' }), ['2026-12', '2027-01']],
    ['cofnięcie i nowa faktura', dane({ dataWystawienia: '2027-03-10', wczesniejsze: [wczesniejsza(100_000, '2027-02-20')] }), ['2027-01', '2027-02', '2027-03']],
    ['wyzerowana faktura z nową dla innego nabywcy', dane({ kwoty: kwoty(-500_000), noweFaktury: [{ id: 'n1', numer: 'FV/2' }] }), ['2027-01', '2027-02']],
  ])('%s: pytanie stoi też w miesiącu wystawienia, a wszystkie jego pola to wybór z listy (tylko takie zna strona korekty)', (_, k, miesiace) => {
    const { pytanie } = ocenKorekte(k);
    expect(pytanie?.miesiace).toEqual(miesiace);
    expect(miesiace).toContain(k.dataWystawienia.slice(0, 7));
    expect(pytanieOKorekteDlaTelefonu(pytanie!).pola.map((p) => p.rodzaj).filter((r) => r !== 'wybor')).toEqual([]);
  });

  it.each<[string, DaneKorekty, RegExp]>([
    ['zbiorcza', dane({ ilePoprawia: 2 }), /kilka faktur/],
    ['nieznana faktura', dane({ pierwotna: null, datyPoprawianych: ['2027-01-03'] }), /nie rozpoznaje/],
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
    ...dane({ id, numer: id, kwoty: kwoty(-500_000), przyczyna: 'bledny_nip' }), przyjeta: '', zPliku: [], dniNieznanej: [], sporna: false, dzien: '2027-02-10', bezOceny: false,
    pierwotna: { ...PIERWOTNA, id: 'fv-1', numerKsef: 'N-1', nip: '1', stawki: '' }, ...z,
  });
  const nowa: NowaFaktura = { id: 'n', numer: 'FV/2', dataWystawienia: '2027-02-10', sprzedaz: '2027-01-15', kwoty: kwoty(500_000), waluta: 'PLN', nip: '2', zwykla: true, stawki: '' };
  const klient = fakePostgrest({ sprzedaz_majatku: [] } as never) as unknown as SupabaseClient;
  const wersje = [{ validFrom: '2026-01-01', forma: 'skala' }] as never;
  const ocen = (k: KorektaFirmy[]) => ocenyKorekt(klient, 'f', k, new Map(k.map((x) => [x.id, { ...NIC, przyczyna: 'bledny_nip' as const }])), wersje, async () => [nowa]);

  it('jedna nowa faktura zastępuje jedną wyzerowaną, a przy dwóch nie wiadomo którą', async () => {
    expect([...(await ocen([kor('a')])).noweBezPrzychodu.keys()]).toEqual(['n']);
    const dwie = await ocen([kor('a'), kor('b', { pierwotna: { ...PIERWOTNA, id: 'fv-2', numerKsef: 'N-2', nip: '1', stawki: '' } })]);
    expect([dwie.noweBezPrzychodu.size, dwie.oceny.get('a')?.wynik?.stan, dwie.oceny.get('b')?.wynik?.stan]).toEqual([0, 'brak', 'brak']);
  });

  it('wcześniejsza korekta zbiorcza tej faktury i korekta bez środowiska KSeF też się liczą', async () => {
    const zbiorcza = kor('0', { dataWystawienia: '2027-01-20', pierwotna: null, zPliku: [{ numerKsef: 'N-1' }, { numerKsef: 'N-9' }] });
    const bezSrodowiska = kor('0', { dataWystawienia: '2027-01-20', bezOceny: true });
    for (const w of [zbiorcza, bezSrodowiska]) expect((await ocen([w, kor('a')])).oceny.get('a')?.pytanie).toBeNull();
  });
});

describe('00285', () => {
  it('funkcję zapisu odpowiedzi zmienia tylko 00285, na podstawie 00260; następna taka migracja musi zachować rolę księgowej i odmowę `kind`', () => {
    const zmieniaja = readdirSync('supabase/migrations').filter((f) => /FUNCTION\s+public\.odpowiedz_ksiegowa_zapisz/.test(readFileSync(`supabase/migrations/${f}`, 'utf8')));
    expect(zmieniaja).toEqual(['00260_odpowiedzi_ksiegowe.sql', '00285_korekta_piec_przyczyn.sql']);
  });
});
