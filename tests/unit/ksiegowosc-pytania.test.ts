import fc from 'fast-check';
import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ biuro: false, pytanOBiuro: 0 }));
vi.mock('@/lib/biuro/widok-kwot', () => ({ firmaMaBiuro: async () => (m.pytanOBiuro++, m.biuro) }));

import { koniecOkresu, miesiaceMozliwe, odczytajOdpowiedzOkres, okresFaktury, okresKorekty, pozaOknem, pytaniaMiesiaca, pytanieDlaTelefonu, type OdpowiedzOkres } from '@/lib/ksiegowosc/pytania';
import { czytajPodstawyOkresu, fakturaRoku, okresyFaktur, zakresFaktur, type DokumentOkresu, type KorektaOkresu, type Wzory } from '@/lib/ksiegowosc/pytania-dane';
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

describe('okresyFaktur: czyje jest pytanie i co idzie za odpowiedzią', () => {
  beforeEach(() => void Object.assign(m, { biuro: false, pytanOBiuro: 0 }));
  const dok = (id: string, dataWystawienia: string, z: Partial<DokumentOkresu> = {}): DokumentOkresu => ({
    id, numer: id.toUpperCase(), dataWystawienia, dataSprzedazy: dataWystawienia, rodzaj: 'faktura', najem: false, szablon: null, okresCykliczny: null, okresZPliku: null, ...z,
  });
  const cykliczna = (id: string, dzien: string, okres = dzien.slice(0, 7), szablon: string | null = 's1') => dok(id, dzien, { szablon, okresCykliczny: okres });
  const licz = (dokumenty: DokumentOkresu[], z: { korekty?: KorektaOkresu[]; odpowiedzi?: Record<string, OdpowiedzOkres>; wzory?: Wzory } = {}) =>
    okresyFaktur('t1', { rok: 2027, przeczytane: zakresFaktur(2027) }, dokumenty, z.korekty ?? [], new Map(Object.entries(z.odpowiedzi ?? {})), z.wzory ?? new Set());
  const cele = (w: Awaited<ReturnType<typeof licz>>) => w.pytania.map((p) => `${p.dotyczy}:${p.dotyczyId}`);
  const WZOR: Wzory = new Set(['wzor']);

  it('powody: najem, faktura cykliczna, okres z pliku i sprzedaż z późniejszego miesiąca; zwykła faktura i dokument z własnymi zasadami bez pytania', async () => {
    const zPowodem = [
      dok('najem', '2027-05-10', { najem: true }), cykliczna('cykl', '2027-05-10'), dok('plik', '2027-05-10', { okresZPliku: { od: '2027-05-01', do: '2027-05-31' } }), dok('pozniej', '2027-05-10', { dataSprzedazy: '2027-06-01' }),
    ];
    expect(cele(await licz([...zPowodem, dok('zwykla', '2027-05-10'), dok('paragon', '2027-05-10', { rodzaj: null, najem: true })]))).toEqual(['faktura:najem', 'szablon:s1', 'faktura:plik', 'faktura:pozniej']);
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
    const w = await licz([cykliczna('a', '2027-05-10'), cykliczna('b', '2027-06-10'), dok('c', '2027-06-20', { najem: true })], { odpowiedzi: { 'szablon:s1': { okres: 'nastepny' } } });
    expect([w.okresy.get('a'), w.okresy.get('b')]).toEqual([{ stan: 'dzien', dzien: '2027-06-30' }, { stan: 'dzien', dzien: '2027-07-31' }]);
    expect(pytaniaMiesiaca(w.pytania, '2027-06').map((p) => p.dotyczyId)).toEqual(['c', 's1']);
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
    const bez = await licz([a], { korekty: [k('2029-03-02')] });
    expect(bez.okresy.get('k')).toMatchObject({ stan: 'pytanie', numer: 'A' });
    expect(pytaniaMiesiaca(bez.pytania, '2029-03')).toHaveLength(1);
  });

  it('korekta bez odnalezionej faktury: pytanie, gdy firma ma usługi za okres w dowolnym roku; po odpowiedzi jak zwykła korekta', async () => {
    const kor = dok('k', '2027-12-28', { rodzaj: 'korekta' });
    expect((await licz([kor])).pytania).toEqual([]);
    for (const z of [{ wzory: WZOR }, { odpowiedzi: { 'szablon:s9': { okres: 'nie' } as const } }]) {
      const w = await licz([kor], z);
      expect([w.okresy.get('k'), pytanieDlaTelefonu(w.pytania[0]).tytul]).toEqual([expect.objectContaining({ stan: 'pytanie', powod: 'korekta' }), 'Korekta K z 28.12.2027']);
    }
    const po = async (okres: 'poprzedni' | 'nastepny' | 'nie') => (await licz([kor], { odpowiedzi: { 'faktura:k': { okres } } })).okresy.get('k');
    expect([await po('nastepny'), await po('poprzedni'), await po('nie')]).toEqual([{ stan: 'dzien', dzien: '2028-01-31' }, undefined, undefined]);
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
    const w = await okresyFaktur('t1', { rok: 2027, przeczytane: zakresFaktur(2027) }, [dok('dawny', '2027-05-10')], [], podstawy.odpowiedzi, podstawy.wzory);
    expect([w.okresy.get('dawny')?.stan, cele(w)]).toEqual(['pytanie', ['faktura:dawny']]);
  });

  it('przełom roku: faktura z grudnia za styczeń jest w obu odczytach z tym samym dniem, a węższy zakres faktur odmawia', async () => {
    const grudniowa = [dok('a', '2027-12-28', { najem: true })];
    const odpowiedzi = new Map([['faktura:a', { okres: 'nastepny' } as const]]);
    for (const rok of [2027, 2028]) {
      expect(fakturaRoku(grudniowa[0], zakresFaktur(rok))).toBe(true);
      expect((await okresyFaktur('t1', { rok, przeczytane: zakresFaktur(rok) }, grudniowa, [], odpowiedzi, new Set())).okresy.get('a')).toEqual({ stan: 'dzien', dzien: '2028-01-31' });
    }
    for (const wezszy of [{ wystawioneOd: '2028-01-01' }, { wystawioneDo: '2028-12-31' }, { sprzedazOd: '2028-02-01' }, { sprzedazDo: '2028-11-30' }]) {
      await expect(okresyFaktur('t1', { rok: 2028, przeczytane: { ...zakresFaktur(2028), ...wezszy } }, [], [], odpowiedzi, new Set())).rejects.toThrow('za wąski zakres');
    }
  });

  it('sprzedaż z innego roku niż wystawienie: faktura jest w odczycie roku sprzedaży i roku wystawienia', () => {
    const [zDolu, naprzod] = [f('2028-02-10', '2027-11-15'), f('2026-06-10', '2028-03-01')];
    expect(pozaOknem({ okres: 'inny', od: '2027-11-01', do: '2027-11-30' }, zDolu, 'faktura')).toBe(false);
    expect([2027, 2028].map((rok) => fakturaRoku(zDolu, zakresFaktur(rok)))).toEqual([true, true]);
    expect([2026, 2027, 2028].map((rok) => fakturaRoku(naprzod, zakresFaktur(rok)))).toEqual([true, true, true]);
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
