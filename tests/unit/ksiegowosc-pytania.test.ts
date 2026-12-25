import fc from 'fast-check';
import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ biuro: false, pytanOBiuro: 0 }));
vi.mock('@/lib/biuro/widok-kwot', () => ({ firmaMaBiuro: async () => (m.pytanOBiuro++, m.biuro) }));

import { brakiOkresuFaktury, koniecOkresu, miesiaceMozliwe, odczytajOdpowiedzOkres, okresFaktury, okresKorekty, pozaOknem, pytaniaMiesiaca, pytanieDlaTelefonu, uwagaOkresu, type OdpowiedzOkres, type OkresFaktury } from '@/lib/ksiegowosc/pytania';
import { czytajPodstawyOkresu, fakturaRoku, firmaMaUslugiZaOkres, korektaRoku, okresyFaktur, zakresFaktur, type DokumentOkresu, type KorektaOkresu, type Wzory } from '@/lib/ksiegowosc/pytania-dane';
import { fakePostgrest } from '../helpers/fake-postgrest';

/**
 * Z-074: zasady pytania o okres (R-0039-v4, art. 14 ust. 1e ustawy o PIT: przychód
 * ostatniego dnia okresu, nie rzadziej niż raz w roku). Funkcje czyste; ewidencję
 * i KPiR na prawdziwej ścieżce sprawdza `ksiegowosc-okres-uslugi.test.ts` (następny PR).
 */
const f = (dataWystawienia: string, dataSprzedazy: string | null = null) => ({ numer: 'FV/1', dataWystawienia, dataSprzedazy });

describe('dozwolone odpowiedzi', () => {
  it.each([
    ['faktura', { okres: 'inny', od: '2027-01-01', do: '2027-12-31' }, true],
    ['faktura', { okres: 'inny', od: '2027-01-01', do: '2028-01-01' }, false],
    ['faktura', { okres: 'inny', od: '2027-02-01', do: '2027-01-31' }, false],
    ['faktura', { okres: 'inny', od: '2027-02-30', do: '2027-03-31' }, false],
    ['faktura', { okres: 'inny' }, false],
    ['faktura', { okres: 'nie', od: '2027-01-01' }, false],
    ['faktura', { okres: 'kiedys' }, false],
    ['faktura', null, false],
    ['szablon', { okres: 'poprzedni' }, true],
    ['szablon', { okres: 'inny', od: '2027-01-01', do: '2027-01-31' }, false],
    ['nabywca', { okres: 'nie' }, false],
  ])('%s: %j', (dotyczy, odpowiedz, ok) => {
    expect(odczytajOdpowiedzOkres(dotyczy, odpowiedz).ok).toBe(ok);
  });

  it('odpowiedź poza oknem: literówka w roku i okres sprzed miesięcy, chyba że potwierdza go data sprzedaży', () => {
    const o = (od: string, doDnia: string): OdpowiedzOkres => ({ okres: 'inny', od, do: doDnia });
    expect(pozaOknem(o('2072-05-01', '2072-05-31'), f('2027-05-10'), 'faktura')).toBe(true);
    expect(pozaOknem(o('2027-08-01', '2027-08-31'), f('2027-11-28'), 'faktura')).toBe(true);
    expect(pozaOknem(o('2027-08-01', '2027-08-31'), f('2027-11-28', '2027-08-31'), 'faktura')).toBe(false);
    expect(pozaOknem(o('2026-10-01', '2027-09-30'), f('2026-10-05'), 'faktura')).toBe(false);
    // Abonament za cały następny rok wystawiony jesienią kończy się 13 miesięcy po wystawieniu.
    expect(pozaOknem(o('2027-01-01', '2027-12-31'), f('2026-11-15'), 'faktura')).toBe(false);
    expect(pozaOknem({ okres: 'nie' }, f('2027-11-28'), 'faktura')).toBe(false);
  });
});

describe('dzień przychodu i brak', () => {
  it.each([
    ['poprzedni', '2027-03-31', '2027-02-28'],
    ['wystawienia', '2028-02-03', '2028-02-29'],
    ['nastepny', '2026-12-28', '2027-01-31'],
  ] as const)('„%s” przy fakturze z %s: %s', (okres, wystawiona, dzien) => {
    expect(okresFaktury(f(wystawiona), 'najem', { okres })).toEqual({ stan: 'dzien', dzien });
  });

  it('bez odpowiedzi brak ma każdy miesiąc, w którym okres może się kończyć: szablon do następnego miesiąca, faktura do końca następnego roku', () => {
    const miesiace = (dotyczy: 'faktura' | 'szablon') => (okresFaktury(f('2027-11-28'), 'cykliczna', null, dotyczy) as { miesiace: string[] }).miesiace;
    expect(miesiace('szablon')).toEqual(['2027-10', '2027-11', '2027-12']);
    expect([miesiace('faktura')[0], miesiace('faktura').at(-1), miesiace('faktura').length]).toEqual(['2027-10', '2028-12', 15]);
  });

  it('niezmiennik: dzień każdej dozwolonej odpowiedzi wpada w miesiąc, który bez niej miał brak', () => {
    const dzien = fc.date({ min: new Date('2026-01-01'), max: new Date('2030-12-31'), noInvalidDate: true }).map((d) => d.toISOString().slice(0, 10));
    const przesuniety = (d: string, dni: number) => new Date(Date.parse(d) + dni * 86_400_000).toISOString().slice(0, 10);
    let przyjete = 0;
    fc.assert(
      fc.property(dzien, fc.integer({ min: -400, max: 400 }), fc.integer({ min: -500, max: 500 }), fc.integer({ min: 0, max: 370 }), fc.constantFrom('wystawienia', 'poprzedni', 'nastepny', 'inny'), fc.constantFrom('faktura' as const, 'szablon' as const), (wystawiona, sprzedaz, start, dlugosc, okres, dotyczy) => {
        const faktura = f(wystawiona, przesuniety(wystawiona, sprzedaz));
        const od = przesuniety(wystawiona, start);
        const o = odczytajOdpowiedzOkres(dotyczy, okres === 'inny' ? { okres, od, do: przesuniety(od, dlugosc) } : { okres });
        if (!o.ok || pozaOknem(o.odpowiedz, faktura, dotyczy)) return;
        przyjete++;
        const bez = okresFaktury(faktura, 'najem', null, dotyczy);
        expect(bez?.stan === 'pytanie' && bez.miesiace).toContain(koniecOkresu(o.odpowiedz, wystawiona)!.slice(0, 7));
      }),
      { numRuns: 2_000 },
    );
    expect(przyjete).toBeGreaterThan(500);
  });

  it('„to nie jest usługa za okres”: dzień z dat, a sprzedaż z późniejszego miesiąca niż wystawienie ustala księgowa', () => {
    expect(okresFaktury(f('2027-05-28', '2027-05-20'), 'najem', { okres: 'nie' })).toBeNull();
    expect(okresFaktury(f('2027-05-28', '2027-06-02'), 'sprzedaz_pozniej', { okres: 'nie' })).toEqual({ stan: 'ksiegowa', numer: 'FV/1', miesiace: ['2027-05', '2027-06'] });
  });

  it('korekta sprzed końca okresu wchodzi z fakturą, późniejsza w dniu wystawienia, a błąd rachunkowy zawsze z fakturą', () => {
    const listopad = { stan: 'dzien', dzien: '2027-11-30' } as const;
    const k = (dataWystawienia: string, bladRachunkowy = false) => okresKorekty({ dataWystawienia, bladRachunkowy }, listopad);
    expect([k('2027-10-30'), k('2027-11-30'), k('2027-12-01'), k('2028-02-01', true)]).toEqual([listopad, listopad, null, listopad]);
    expect(okresKorekty({ dataWystawienia: '2027-12-01', bladRachunkowy: false }, null)).toBeNull();
  });
});

it('pytanie o szablon nie ma „innego okresu”, bo odpowiedź obowiązuje też następne faktury', () => {
  const p = pytanieDlaTelefonu({ rodzaj: 'okres_uslugi', dotyczy: 'szablon', dotyczyId: 's1', faktura: f('2027-10-28'), okresZPliku: null, odpowiedz: { okres: 'nastepny' }, miesiace: ['2027-10'] });
  expect(p).toMatchObject({ odpowiedz: { okres: 'nastepny' }, odpowiedzTekst: 'Za następny miesiąc', pola: [{ rodzaj: 'wybor' }] });
  expect(p.pola).toHaveLength(1);
  expect(p.tresc).toContain('wcześniejsze i następne');
  const zPliku = pytanieDlaTelefonu({ rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: 'f1', faktura: f('2027-10-28'), okresZPliku: { od: '2027-10-01', do: '2027-12-31' }, odpowiedz: null, miesiace: [] });
  expect(zPliku.pola[1]).toMatchObject({ rodzaj: 'okres', domyslnie: { od: '2027-10-01', do: '2027-12-31' } });
});

describe('brak i uwaga w księdze', () => {
  const braki = (numer: string, okres: OkresFaktury | null, zDat = '2027-10-28') => brakiOkresuFaktury({ numer, dataWystawienia: '2027-10-28', okres }, zDat);
  it('brak stoi w każdym możliwym miesiącu: wcześniejszy ostatniego dnia, miesiąc faktury w jej dniu, późniejszy pierwszego', () => {
    const b = braki('FV/1', { stan: 'pytanie', numer: 'FV/1', powod: 'najem', miesiace: ['2027-09', '2027-10', '2027-11'] })!;
    expect(b.map((x) => x.dzien)).toEqual(['2027-09-30', '2027-10-28', '2027-11-01']);
    expect(b[2].komunikat).toMatch(/^Faktura FV\/1 ma stawkę najmu, a nie wiadomo, za jaki okres\. .*\(listopad 2027\).*Pytanie o okres jest w najnowszej aplikacji/);
  });

  it('korekta mówi, której faktury dotyczy, sprawa dla księgowej ma drogę do Pomocy, a ustalony okres nie daje braku', () => {
    expect(braki('KOR/1', { stan: 'pytanie', numer: 'FV/1', powod: 'cykliczna', miesiace: ['2027-10'] })![0].komunikat).toContain('Korekta KOR/1 dotyczy faktury FV/1, która jest fakturą cykliczną');
    expect(braki('KOR/2', { stan: 'pytanie', numer: 'KOR/2', powod: 'korekta', miesiace: ['2027-10'] })![0].komunikat).toContain('Korekta KOR/2 poprawia fakturę, której FaktWay nie odnalazł');
    expect(braki('FV/1', { stan: 'ksiegowa', numer: 'FV/1', miesiace: ['2027-10'] })![0].komunikat).toMatch(/ustala wtedy księgowa.*Pomocy/);
    expect([braki('FV/1', null), braki('FV/1', { stan: 'dzien', dzien: '2027-11-30' })]).toEqual([null, null]);
  });

  it('uwaga w księdze tylko wtedy, gdy dzień przychodu nie wynika z dat', () => {
    expect([uwagaOkresu({ stan: 'dzien', dzien: '2027-11-30' }, '2027-10-28'), uwagaOkresu({ stan: 'dzien', dzien: '2027-10-31' }, '2027-10-31'), uwagaOkresu(null, '2027-10-28')]).toEqual([['Usługa za okres do 30.11.2027'], [], []]);
  });
});

describe('okresyFaktur: czyje jest pytanie i co idzie za odpowiedzią', () => {
  beforeEach(() => void Object.assign(m, { biuro: false, pytanOBiuro: 0 }));
  const dok = (id: string, dataWystawienia: string, z: Partial<DokumentOkresu> = {}): DokumentOkresu => ({
    id, numer: id.toUpperCase(), dataWystawienia, dataSprzedazy: dataWystawienia, rodzaj: 'faktura', najem: false, szablon: null, okresCykliczny: null, okresZPliku: null, ...z,
  });
  const cykliczna = (id: string, dzien: string, okres = dzien.slice(0, 7), szablon: string | null = 's1') => dok(id, dzien, { szablon, okresCykliczny: okres });
  const licz = (dokumenty: DokumentOkresu[], z: { korekty?: KorektaOkresu[]; odpowiedzi?: Record<string, OdpowiedzOkres>; wzory?: Wzory; uslugi?: boolean; doby?: 'tak' | 'nie' } = {}) =>
    okresyFaktur('t1', { rok: 2027, przeczytane: zakresFaktur(2027), uslugiZaOkres: z.uslugi ?? false, noclegi: z.doby ? { doby: z.doby } : null }, dokumenty, z.korekty ?? [], new Map(Object.entries(z.odpowiedzi ?? {})), z.wzory ?? new Set());
  const cele = (w: Awaited<ReturnType<typeof licz>>) => w.pytania.map((p) => `${p.dotyczy}:${p.dotyczyId}`);
  const WZOR: Wzory = new Set(['wzor']);

  it('powody: najem, faktura cykliczna, okres z pliku i sprzedaż z późniejszego miesiąca; zwykła faktura i dokument z własnymi zasadami bez pytania', async () => {
    const zPowodem = [
      dok('najem', '2027-05-10', { najem: true }), cykliczna('cykl', '2027-05-10'), dok('plik', '2027-05-10', { okresZPliku: { od: '2027-05-01', do: '2027-05-31' } }), dok('pozniej', '2027-05-10', { dataSprzedazy: '2027-06-01' }),
    ];
    expect(cele(await licz([...zPowodem, dok('zwykla', '2027-05-10'), dok('paragon', '2027-05-10', { rodzaj: null, najem: true })], { doby: 'nie' }))).toEqual(['faktura:najem', 'szablon:s1', 'faktura:plik', 'faktura:pozniej', 'firma:t1']);
    m.pytanOBiuro = 0;
    expect(await licz([dok('zwykla', '2027-05-10'), dok('wczesniej', '2027-05-10', { dataSprzedazy: '2027-04-30' })])).toEqual({ okresy: new Map(), pytania: [] });
    expect(m.pytanOBiuro).toBe(0);
  });

  it('miesięczna pyta o szablon; wzór, kwartalna, roczna, po usunięciu szablonu i z własną odpowiedzią o siebie', async () => {
    expect(cele(await licz([cykliczna('m', '2027-05-10'), dok('wzor', '2027-04-10')], { wzory: WZOR }))).toEqual(['szablon:s1', 'faktura:wzor']);
    expect(cele(await licz([cykliczna('q', '2027-05-10', '2027-Q2'), cykliczna('r', '2027-05-10', '2027'), cykliczna('bez', '2027-05-10', '2027-05', null)]))).toEqual(['faktura:q', 'faktura:r', 'faktura:bez']);
    const obie = (own: OdpowiedzOkres) => licz([cykliczna('m', '2027-05-10')], { odpowiedzi: { 'faktura:m': own, 'szablon:s1': { okres: 'nastepny' } } });
    const wlasna = await obie({ okres: 'wystawienia' });
    expect([cele(wlasna), wlasna.okresy.get('m')]).toEqual([['faktura:m'], { stan: 'dzien', dzien: '2027-05-31' }]);
    // Własna odpowiedź spoza okna się nie liczy, więc obowiązuje odpowiedź szablonu.
    expect((await obie({ okres: 'inny', od: '2072-01-01', do: '2072-01-31' })).okresy.get('m')).toEqual({ stan: 'dzien', dzien: '2027-06-30' });
  });

  it('zmiana wzoru na starą fakturę: jej przychód nie idzie za odpowiedzią szablonu, tylko ma pytanie', async () => {
    const stara = dok('wzor', '2027-01-10');
    const odpowiedzi = { 'szablon:s1': { okres: 'nastepny' } } as const;
    expect((await licz([stara], { odpowiedzi })).okresy.size).toBe(0);
    const poZmianie = await licz([stara], { odpowiedzi, wzory: WZOR });
    expect([poZmianie.okresy.get('wzor')?.stan, cele(poZmianie)]).toEqual(['pytanie', ['faktura:wzor']]);
  });

  it('odpowiedź szablonu obowiązuje każdą jego fakturę, a miesiąc ma jedno pytanie, najpierw te bez odpowiedzi', async () => {
    const w = await licz([cykliczna('a', '2027-05-10'), cykliczna('b', '2027-06-10'), dok('c', '2027-06-20', { najem: true })], { odpowiedzi: { 'szablon:s1': { okres: 'nastepny' } }, doby: 'nie' });
    expect([w.okresy.get('a'), w.okresy.get('b')]).toEqual([{ stan: 'dzien', dzien: '2027-06-30' }, { stan: 'dzien', dzien: '2027-07-31' }]);
    expect(pytaniaMiesiaca(w.pytania, '2027-06').map((p) => p.dotyczyId)).toEqual(['c', 's1', 't1']);
  });

  it('odpowiedź obowiązuje, gdy powód zniknął, a poza oknem jest jak jej brak', async () => {
    expect((await licz([dok('a', '2027-05-10')], { odpowiedzi: { 'faktura:a': { okres: 'nastepny' } } })).okresy.get('a')).toEqual({ stan: 'dzien', dzien: '2027-06-30' });
    const daleka = await licz([dok('a', '2027-05-10', { najem: true })], { odpowiedzi: { 'faktura:a': { okres: 'inny', od: '2072-05-01', do: '2072-05-31' } } });
    expect([daleka.okresy.get('a')?.stan, daleka.pytania[0].odpowiedz]).toEqual(['pytanie', null]);
  });

  it('korekta idzie za okresem faktury, a bez odpowiedzi jej miesiąc dochodzi do pytania o fakturę', async () => {
    const k = (dataWystawienia: string, bladRachunkowy = false): KorektaOkresu => ({ id: 'k', dataWystawienia, bladRachunkowy, pierwotna: 'a' });
    const a = dok('a', '2027-10-28', { najem: true });
    const odpowiedzi = { 'faktura:a': { okres: 'nastepny' } } as const;
    const dzien = async (kor: KorektaOkresu) => (await licz([a], { korekty: [kor], odpowiedzi })).okresy.get('k');
    expect([await dzien(k('2027-10-30')), await dzien(k('2027-12-02')), await dzien(k('2027-12-02', true))]).toEqual([{ stan: 'dzien', dzien: '2027-11-30' }, undefined, { stan: 'dzien', dzien: '2027-11-30' }]);
    // Bez odpowiedzi korekta czeka z fakturą, a po ostatnim możliwym miesiącu okresu ma już swój miesiąc; błąd rachunkowy zawsze czeka.
    const bez = async (kor: KorektaOkresu) => licz([a], { korekty: [kor] });
    expect((await bez(k('2028-03-02'))).okresy.get('k')).toMatchObject({ stan: 'pytanie', numer: 'A' });
    expect((await bez(k('2029-03-02'))).okresy.get('k')).toBeUndefined();
    expect(pytaniaMiesiaca((await bez(k('2029-03-02', true))).pytania, '2029-03')).toHaveLength(1);
  });

  it('korekta bez odnalezionej faktury: pytanie, gdy firma ma usługi za okres, od miesiąca korekty; dawny okres to dzień wystawienia', async () => {
    const kor = dok('k', '2027-12-28', { rodzaj: 'korekta', dataSprzedazy: null });
    expect((await licz([kor, dok('najem', '2027-05-10', { najem: true })])).okresy.get('k')).toBeUndefined();
    const w = await licz([kor], { uslugi: true });
    expect(w.okresy.get('k')).toMatchObject({ stan: 'pytanie', powod: 'korekta', numer: 'K' });
    expect([w.pytania[0].miesiace[0], w.pytania[0].miesiace.at(-1), pytanieDlaTelefonu(w.pytania[0]).tytul]).toEqual(['2027-12', '2028-12', 'Korekta K z 28.12.2027']);
    const po = async (o: OdpowiedzOkres) => {
      const x = await licz([kor], { uslugi: true, odpowiedzi: { 'faktura:k': o } });
      return [x.okresy.get('k')?.stan === 'dzien' ? (x.okresy.get('k') as { dzien: string }).dzien : x.okresy.get('k'), x.pytania[0].odpowiedz !== null, x.pytania[0].miesiace[0]];
    };
    expect(await po({ okres: 'nastepny' })).toEqual(['2028-01-31', true, '2027-12']);
    expect(await po({ okres: 'inny', od: '2027-03-01', do: '2027-03-31' })).toEqual([undefined, true, '2027-12']);
    expect(await po({ okres: 'nie' })).toEqual([undefined, true, '2027-12']);
  });

  it('usługi za okres sprawdza się w całej firmie: szablony, odpowiedzi, najem w dowolnych ustawieniach, faktury cykliczne', async () => {
    const klient = (invoices: object[]) => fakePostgrest({ invoices } as never) as unknown as SupabaseClient;
    const puste = { odpowiedzi: new Map(), wzory: new Set<string>() };
    const wiersz = { id: 'a', tenant_id: 't1', direction: 'outgoing', recurring_period: null };
    const ma = (invoices: object[], podstawy: typeof puste = puste, wersje: { najem: boolean }[] = [{ najem: false }]) => firmaMaUslugiZaOkres(klient(invoices), 't1', podstawy, wersje);
    expect(await Promise.all([ma([wiersz]), ma([{ ...wiersz, recurring_period: '2026' }]), ma([], { ...puste, wzory: WZOR as Set<string> }), ma([], puste, [{ najem: true }, { najem: false }])])).toEqual([false, true, true, true]);
  });

  it('korekta, której faktury pierwotnej nie ma na liście albo która wskazuje korektę, to błąd odczytu, nie cicha kwota', async () => {
    const k = (pierwotna: string): KorektaOkresu => ({ id: 'k2', dataWystawienia: '2027-10-30', bladRachunkowy: false, pierwotna });
    for (const pierwotna of ['brak', 'k1']) {
      await expect(licz([dok('a', '2027-10-28', { najem: true }), dok('k1', '2027-10-29', { rodzaj: 'korekta' })], { korekty: [k(pierwotna)] })).rejects.toThrow('k2');
    }
  });

  it('zapis nie do użycia przy fakturze bez innego powodu: pytanie wraca, a nie kwota z dat', async () => {
    const w = await licz([dok('a', '2027-05-10')], { odpowiedzi: { 'faktura:a': { okres: 'inny', od: '2072-05-01', do: '2072-05-31' } } });
    expect([w.okresy.get('a'), w.pytania[0].odpowiedz]).toEqual([expect.objectContaining({ stan: 'pytanie', powod: 'zapisana' }), null]);
  });

  it('firma z biurem: bez pytań i bez okresów, także przy zapisanej odpowiedzi', async () => {
    m.biuro = true;
    expect(await licz([dok('a', '2027-05-10', { najem: true })], { odpowiedzi: { 'faktura:a': { okres: 'nastepny' } } })).toEqual({ okresy: new Map(), pytania: [] });
  });

  it('dawny wzór ze znacznikiem „czeka” pyta dalej: odczyt podstaw podaje go razem z obecnymi wzorami', async () => {
    const klient = fakePostgrest({
      odpowiedzi_ksiegowe: [
        { id: 'o1', tenant_id: 't1', rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczy_id: 'dawny', odpowiedz: { okres: 'czeka' } },
        { id: 'o2', tenant_id: 't1', rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczy_id: 'a', odpowiedz: { okres: 'nie' } },
      ],
      recurring_invoices: [{ id: 's1', tenant_id: 't1', template_invoice_id: 'wzor' }],
    } as never) as unknown as SupabaseClient;
    const podstawy = await czytajPodstawyOkresu(klient, 't1');
    expect([[...podstawy.wzory], [...podstawy.odpowiedzi]]).toEqual([['wzor', 'dawny'], [['faktura:a', { okres: 'nie' }]]]);
    const w = await okresyFaktur('t1', { rok: 2027, przeczytane: zakresFaktur(2027), uslugiZaOkres: true }, [dok('dawny', '2027-05-10')], [], podstawy.odpowiedzi, podstawy.wzory);
    expect([w.okresy.get('dawny')?.stan, cele(w)]).toEqual(['pytanie', ['faktura:dawny']]);
  });

  it('przełom roku: faktura z grudnia za styczeń jest w obu odczytach z tym samym dniem, a węższy zakres faktur odmawia', async () => {
    const grudniowa = [dok('a', '2027-12-28', { najem: true })];
    const odpowiedzi = new Map([['faktura:a', { okres: 'nastepny' } as const]]);
    for (const rok of [2027, 2028]) {
      expect(fakturaRoku(grudniowa[0], zakresFaktur(rok))).toBe(true);
      expect((await okresyFaktur('t1', { rok, przeczytane: zakresFaktur(rok), uslugiZaOkres: true }, grudniowa, [], odpowiedzi, new Set())).okresy.get('a')).toEqual({ stan: 'dzien', dzien: '2028-01-31' });
    }
    for (const wezszy of [{ wystawioneOd: '2028-01-01' }, { wystawioneDo: '2028-12-31' }, { sprzedazOd: '2028-02-01' }, { sprzedazDo: '2028-11-30' }]) {
      await expect(okresyFaktur('t1', { rok: 2028, przeczytane: { ...zakresFaktur(2028), ...wezszy }, uslugiZaOkres: true }, [], [], odpowiedzi, new Set())).rejects.toThrow('za wąski zakres');
    }
  });

  it('sprzedaż z innego roku niż wystawienie: faktura jest w odczycie roku sprzedaży i roku wystawienia', () => {
    const [zDolu, naprzod] = [f('2028-02-10', '2027-11-15'), f('2026-06-10', '2028-03-01')];
    expect(pozaOknem({ okres: 'inny', od: '2027-11-01', do: '2027-11-30' }, zDolu, 'faktura')).toBe(false);
    expect([2027, 2028].map((rok) => fakturaRoku(zDolu, zakresFaktur(rok)))).toEqual([true, true]);
    expect([2026, 2027, 2028].map((rok) => fakturaRoku(naprzod, zakresFaktur(rok)))).toEqual([true, true, true]);
  });

  it('niezmiennik: odczyt roku obejmuje każdą korektę, która do niego wchodzi, także późny błąd rachunkowy', () => {
    const blad = { dataWystawienia: '2028-03-15', bladRachunkowy: true };
    expect(korektaRoku(blad, { dataWystawienia: '2028-01-10', dataSprzedazy: null }, zakresFaktur(2027))).toBe(true);
    const dni = fc.integer({ min: 0, max: 1_500 });
    const dzien = (n: number) => new Date(Date.parse('2026-01-01') + n * 86_400_000).toISOString().slice(0, 10);
    let wchodzace = 0;
    fc.assert(
      fc.property(dni, fc.option(dni), dni, fc.boolean(), fc.integer({ min: 0, max: 40 }), (w, s, k, bladRachunkowy, ktory) => {
        const faktura = f(dzien(w), s === null ? null : dzien(s));
        const kor = { dataWystawienia: dzien(w + k), bladRachunkowy };
        const miesiace = miesiaceMozliwe(faktura, 'faktura');
        const okres = okresKorekty(kor, { stan: 'dzien', dzien: `${miesiace[ktory % miesiace.length]}-28` });
        const dzienKorekty = okres?.stan === 'dzien' ? okres.dzien : kor.dataWystawienia;
        wchodzace++;
        expect(korektaRoku(kor, faktura, zakresFaktur(Number(dzienKorekty.slice(0, 4))))).toBe(true);
      }),
      { numRuns: 3_000 },
    );
    expect(wchodzace).toBe(3_000);
  });

  it('niezmiennik: odczyt roku obejmuje każdą fakturę, której okno go sięga, przy dowolnej dacie sprzedaży', () => {
    const dzien = fc.date({ min: new Date('2025-01-01'), max: new Date('2031-12-31'), noInvalidDate: true }).map((d) => d.toISOString().slice(0, 10));
    let siegajace = 0;
    fc.assert(
      fc.property(dzien, fc.option(dzien), fc.integer({ min: 2026, max: 2031 }), fc.constantFrom('faktura' as const, 'szablon' as const), (dataWystawienia, dataSprzedazy, rok, dotyczy) => {
        const faktura = { dataWystawienia, dataSprzedazy };
        if (!miesiaceMozliwe(faktura, dotyczy).some((x) => x.startsWith(String(rok)))) return;
        siegajace++;
        expect(fakturaRoku(faktura, zakresFaktur(rok))).toBe(true);
      }),
      { numRuns: 3_000 },
    );
    expect(siegajace).toBeGreaterThan(500);
  });
});
