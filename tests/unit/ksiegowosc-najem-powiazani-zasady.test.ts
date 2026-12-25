import { readdirSync, readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import type { FakturaEwidencji, WierszEwidencji } from '@/lib/ksiegowosc/ewidencja';
import { kluczNajmu, odczytajWyborNajmu, opcjeNajmu, pytanieNajmuDlaTelefonu, rozliczNajem, RODZAJE_PYTAN_NAJMU, type DaneNajmu, type StawkiNajmu } from '@/lib/ksiegowosc/najem-powiazani';
import { kontrahentJpk } from '@/lib/ksiegowosc/ewidencja-dane';
import { placacyFaktury } from '@/lib/ksiegowosc/najem-powiazani-dane';

vi.mock('@/lib/biuro/widok-kwot', () => ({ firmaMaBiuro: async () => false, brakDlaKlienta: () => '' }));

/**
 * Z-016, reguła R-0099-v6 (art. 12 ust. 1 pkt 1 lit. b i pkt 4 ustawy o ryczałcie, Dz.U. 2026 poz. 1585): same zasady.
 * Kwoty na prawdziwym odczycie ewidencji sprawdza `ksiegowosc-najem-powiazani.test.ts`.
 */
const STAWKI: StawkiNajmu = { progGr: 100_000_00, stawkaNajmuPb: 850, stawkaPonadProgPb: 1250, stawkaPonadProgPowiazanyPb: 1500, stawkaWlasnosciPowiazanyPb: 1700 };
const [A, B] = ['2027:PL1111111111', '2027:PL2222222222'];
type Pozycja = [id: string, dzien: string, zl: number, placacy: string | null];
const wiersz = ([id, dzien, zl]: Pozycja): Omit<WierszEwidencji, 'lp'> => ({
  dataWpisu: dzien, dataPrzychodu: dzien, dowod: id.toUpperCase(), numerKsef: null, krajKontrahenta: null, idKontrahenta: null, kwotaGr: zl * 100, stawkaPb: 850, uwagi: null, zrodlo: { typ: 'faktura', id },
});
function licz(pozycje: Pozycja[], odpowiedzi: Record<string, string> | null, z: { stawki?: StawkiNajmu | { brak: string }; biuro?: boolean; pierwszyBrak?: string; zBrakiem?: Pozycja[] } = {}) {
  const dane: DaneNajmu | undefined = odpowiedzi
    ? { biuro: z.biuro ?? false, placacy: new Map([...pozycje, ...(z.zBrakiem ?? [])].flatMap(([id, , , p]) => (p ? [[id, { id: p, nazwa: p.slice(-3) }] as const] : []))), odpowiedzi: new Map(Object.entries(odpowiedzi)) }
    : undefined;
  const faktury = pozycje.map(([id]) => ({ id, rodzaj: 'zwykla', waluta: 'PLN' }) as FakturaEwidencji);
  return rozliczNajem({ rok: 2027, wiersze: pozycje.map(wiersz), faktury, pierwszyBrak: z.pierwszyBrak ?? null, zBrakiem: z.zBrakiem?.map(([id]) => id), stawki: z.stawki ?? STAWKI, dane });
}
const ROCZNE = { [kluczNajmu('najem_warunki', 'firma', '2027')]: 'tak', [kluczNajmu('najem_wlasnosc', 'firma', '2027')]: 'nie' };
const powiazanie = (kto: string, wybor: string) => ({ [kluczNajmu('najem_powiazanie', 'nabywca', kto)]: wybor });
const czesci = (w: ReturnType<typeof licz>) => w.wiersze.map((x) => [x.kwotaGr / 100, x.stawkaPb]);

describe('rozliczNajem', () => {
  it('nadwyżka 15 % albo 12,5 % według powiązania, bez odpowiedzi brak i jedno pytanie o płacącego', () => {
    const faktura: Pozycja[] = [['fv', '2027-06-10', 150_000, A]];
    expect(czesci(licz(faktura, { ...ROCZNE, ...powiazanie(A, 'wspolnik') }))).toEqual([[100_000, 850], [50_000, 1500]]);
    expect(czesci(licz(faktura, { ...ROCZNE, ...powiazanie(A, 'ksiegowa_nie') }))).toEqual([[100_000, 850], [50_000, 1250]]);
    const bez = licz(faktura, ROCZNE);
    expect([bez.wiersze, bez.braki.map((b) => b.bezStawki?.kwotaGr), bez.pytania.map((p) => p.dotyczyId)]).toEqual([[], [150_000_00], ['2027', '2027', A]]);
  });

  it('faktura z grudnia od innego płacącego zmienia też listopad ponad progiem, a miesięcy do progu nie', () => {
    const lista: Pozycja[] = [['pazdziernik', '2027-10-10', 90_000, A], ['listopad', '2027-11-10', 20_000, A]];
    const odpowiedzi = { ...ROCZNE, ...powiazanie(A, 'udzialy'), ...powiazanie(B, 'ksiegowa_nie') };
    expect(czesci(licz(lista, odpowiedzi))).toEqual([[90_000, 850], [10_000, 850], [10_000, 1500]]);
    const po = licz([...lista, ['grudzien', '2027-12-10', 1, B]], odpowiedzi);
    expect([czesci(po), po.braki.map((b) => b.dokument)]).toEqual([[[90_000, 850]], ['LISTOPAD', 'GRUDZIEN']]);
  });

  it('płacący z faktury, która sama ma brak, też jest płacącym roku', () => {
    const listopad: Pozycja[] = [['fv', '2027-11-10', 150_000, A]];
    const zBrakiem = (kto: string | null): Pozycja[] => [['gr', '2027-12-10', 0, kto]];
    const odpowiedzi = { ...ROCZNE, ...powiazanie(A, 'ksiegowa_nie') };
    expect(czesci(licz(listopad, odpowiedzi))).toEqual([[100_000, 850], [50_000, 1250]]);
    expect(licz(listopad, odpowiedzi, { zBrakiem: zBrakiem(B) })).toMatchObject({ wiersze: [], pytania: expect.arrayContaining([expect.objectContaining({ dotyczyId: B })]) });
    expect(licz(listopad, odpowiedzi, { zBrakiem: zBrakiem(null) }).wiersze).toEqual([]);
    expect(czesci(licz(listopad, { ...odpowiedzi, ...powiazanie(B, 'ksiegowa_nie') }, { zBrakiem: zBrakiem(B) }))).toEqual([[100_000, 850], [50_000, 1250]]);
  });

  it('gdy stawki i tak nie będzie, program nie pyta o powiązanie następnych płacących', () => {
    const lista: Pozycja[] = [['a', '2027-06-10', 90_000, A], ['b', '2027-07-10', 20_000, B], ['bez', '2027-08-10', 10, null]];
    expect(licz(lista, ROCZNE).pytania.filter((p) => p.rodzaj === 'najem_powiazanie')).toEqual([]);
    expect(licz(lista.slice(0, 2), { ...ROCZNE, ...powiazanie(A, 'nie_wiem') }).pytania.filter((p) => p.rodzaj === 'najem_powiazanie').map((p) => p.dotyczyId)).toEqual([A]);
  });

  it('wcześniejszy brak dokumentu, brak parametrów, firma z biurem i brak danych: nigdy kwota, zawsze ze znaną kwotą przychodu', () => {
    const lista: Pozycja[] = [['a', '2027-01-10', 100, A], ['b', '2027-02-10', 200, A]];
    expect(czesci(licz(lista, ROCZNE, { pierwszyBrak: '2027-02-01' }))).toEqual([[100, 850]]);
    for (const w of [licz(lista, null), licz(lista, ROCZNE, { biuro: true }), licz(lista, ROCZNE, { stawki: { brak: 'Stawki czekają na sprawdzenie.' } })]) {
      expect([w.wiersze, w.braki.map((b) => b.bezStawki!.kwotaGr)]).toEqual([[], [100_00, 200_00]]);
    }
    expect([licz(lista, ROCZNE, { biuro: true }).pytania, licz(lista, ROCZNE, { stawki: { brak: 'x' } }).pytania]).toEqual([[], []]);
  });

  it('niezmiennik: wiersze i braki razem to cały przychód, a stawka wyższa niż 8,5 % nigdy nie wychodzi bez odpowiedzi o każdym płacącym', () => {
    const wybory = fc.constantFrom(null, ...Object.keys(opcjeNajmu('najem_powiazanie', 'nabywca')!));
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 80_000 }), fc.constantFrom(A, B)), { minLength: 1, maxLength: 10 }), wybory, wybory, (xs, a, b) => {
        const lista = xs.map(([m, zl, kto], i): Pozycja => [`f${i}`, `2027-${String(m).padStart(2, '0')}-10`, zl, kto]);
        const w = licz(lista, { ...ROCZNE, ...(a ? powiazanie(A, a) : {}), ...(b ? powiazanie(B, b) : {}) });
        expect(w.wiersze.reduce((s, x) => s + x.kwotaGr, 0) + w.braki.reduce((s, x) => s + x.bezStawki!.kwotaGr, 0)).toBe(xs.reduce((s, x) => s + x[1] * 100, 0));
        const placacy = new Set(xs.map((x) => x[2]));
        const znane = [...placacy].map((p) => (p === A ? a : b));
        const wspolna = znane.every((x) => x === 'ksiegowa_nie') ? 1250 : znane.every((x) => x !== null && ['udzialy', 'rodzina', 'wspolnik', 'ksiegowa_tak'].includes(x)) ? 1500 : null;
        expect(new Set(w.wiersze.map((x) => x.stawkaPb).filter((s) => s !== 850 && s !== wspolna)).size).toBe(0);
        expect(w.wiersze.filter((x) => x.stawkaPb === 850).reduce((s, x) => s + x.kwotaGr, 0)).toBeLessThanOrEqual(STAWKI.progGr);
      }),
      { numRuns: 500 },
    );
  });
});

describe('odpowiedzi i płacący', () => {
  it('odpowiedź tylko z listy i tylko o tym, czego dotyczy pytanie', () => {
    expect(odczytajWyborNajmu('najem_powiazanie', 'nabywca', { wybor: 'udzialy' })).toBe('udzialy');
    for (const [rodzaj, dotyczy, o] of [
      ['najem_powiazanie', 'firma', { wybor: 'udzialy' }], ['najem_warunki', 'firma', { wybor: 'udzialy' }], ['najem_warunki', 'firma', { wybor: 'tak', x: 1 }], ['najem_warunki', 'firma', null], ['najem_warunki', 'firma', { wybor: 'constructor' }],
    ] as const) expect(odczytajWyborNajmu(rodzaj, dotyczy, o)).toBeNull();
  });

  it('płacący: NIP albo VAT UE, bez nich nazwa z adresem; sama nazwa nie wystarcza', () => {
    const k = { kraj: 'PL', identyfikator: '1234567890', nazwa: 'Firma', adres: null };
    expect(placacyFaktury(2027, k)).toEqual({ id: '2027:PL1234567890', nazwa: 'Firma' });
    expect(placacyFaktury(2027, { ...k, nazwa: null })?.nazwa).toBe('PL 1234567890');
    // Różny zapis tego samego numeru na fakturach to jeden płacący.
    const zFaktury = (nabywca: object) => placacyFaktury(2027, { ...kontrahentJpk(nabywca), nazwa: 'Firma' })?.id;
    expect([{ nip: '123-456-78-90' }, { nip: 'PL1234567890' }, { vatUeNumber: 'PL 123.456.78-90' }].map(zFaktury)).toEqual(Array(3).fill('2027:PL1234567890'));
    const osoba = (nazwa: string, adres: string | null) => placacyFaktury(2027, { kraj: null, identyfikator: null, nazwa, adres })?.id;
    expect(osoba('Osoba Testowa', 'Prosta 1, Kraków')).toBe(osoba('OSOBA TESTOWA', 'prosta 1, kraków '));
    expect(osoba('Osoba Testowa', 'Prosta 1, Kraków')).not.toBe(osoba('Osoba Testowa', 'Prosta 2, Kraków'));
    expect(osoba('Osoba Testowa', null)).toBeUndefined();
    expect(osoba('Osoba Testowa', 'Prosta 1, Kraków')!.length).toBeLessThanOrEqual(64);
  });

  it('pytanie o warunki wymienia każdy warunek reguły', () => {
    const { tresc } = pytanieNajmuDlaTelefonu({ rodzaj: 'najem_warunki', dotyczy: 'firma', dotyczyId: '2027', rok: 2027, placacy: null, odpowiedz: null, miesiace: [] });
    for (const x of ['nie przez spółkę', 'bez kasowego PIT', 'nie był Twoim pracodawcą', 'zwolniony z podatku', 'w Polsce', 'celom rolniczym', 'nikomu przekazane', 'najwyżej rok', 'w całości w 2027 r.']) expect(tresc).toContain(x);
  });

  it('CHECK w bazie: ostatnia lista rodzajów ma wszystkie wcześniejsze, a odpowiedzi o najem są te same co w kodzie', () => {
    const teksty = readdirSync('supabase/migrations').sort().map((f) => readFileSync(`supabase/migrations/${f}`, 'utf8'));
    const listy = teksty.flatMap((t) => [...t.matchAll(/CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check\s+CHECK \(rodzaj IN \(([^)]*)\)/g)].map((x) => x[1]!.match(/\w+/g)!));
    expect(listy.length).toBeGreaterThan(1);
    expect(listy.at(-1)).toEqual(expect.arrayContaining([...listy.flat(), ...RODZAJE_PYTAN_NAJMU]));
    const najem = teksty.findLast((t) => t.includes('ADD CONSTRAINT odpowiedzi_ksiegowe_najem_check'))!;
    const wBazie = [...najem.matchAll(/'wybor' IN\s+\(([^)]*)\)/g)].map((x) => x[1]!.match(/\w+/g)!.sort());
    const wKodzie = [opcjeNajmu('najem_warunki', 'firma')!, opcjeNajmu('najem_wlasnosc', 'nabywca')!, opcjeNajmu('najem_powiazanie', 'nabywca')!].map((o) => Object.keys(o).sort());
    expect(wBazie).toEqual(wKodzie);
    expect(Object.keys(opcjeNajmu('najem_wlasnosc', 'firma')!).sort()).toEqual(wKodzie[0]);
  });
});
