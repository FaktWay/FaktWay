import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { miesiaceDemo } from '@/lib/biuro/dane-demo';
import { domyslnyMiesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { nip10 } from '@/lib/expenses/document-identity';
import { shiftMonth } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { brakujace, PARAMETRY, parametryRoku } from '@/lib/ksiegowosc/parametry';
import { zWiersza } from '@/lib/ksiegowosc/profil';
import { skladkiSpoleczne } from '@/lib/ksiegowosc/zus';
import { validateNipChecksum } from '@/lib/xml/invoice-calculator';
import { FIRMY_DEMO, NR_KLIENTA, NR_SPOLKI_JPK, PREFIKS_NIP, PROFIL_OD } from '@/lib/demo/biuro/dane';
import {
  dokumentyBiezace, dokumentyFirmy, KWOTA_BIURA_GR, kwotyBiuraDemo, miesiacDemo, NR_Z_KWOTA_BIURA, numerKsef, poczatekPreferencyjnych, profilZus, SPOLECZNE_DEMO, stanDocelowy, type DokumentyFirmy,
} from '@/lib/demo/biuro/dokumenty';
import { autaFirmy, PYTANIA_FIRM } from '@/lib/demo/biuro/pytania';

import { dane, koszt, ok } from './helpers/miesiac-klienta';

/** Z-026: treść dokumentów demo bez bazy. Zapis i stany z bazy: tests/rls-biuro-demo-dokumenty.test.ts. */

const TERAZ = new Date('2026-12-23T12:00:00Z');
const MIESIAC = '2026-11';
const zestaw = (miesiac = MIESIAC) => FIRMY_DEMO.map((f, i) => ({ f, stan: stanDocelowy(i), d: dokumentyFirmy(i, miesiac, 'test') }));
const w = <T extends { issue_date: string }>(lista: T[], miesiac: string) => lista.filter((x) => x.issue_date.startsWith(miesiac));
const sprzedaz = (d: DokumentyFirmy) => d.faktury.filter((x) => x.direction === 'outgoing');
const grosze = (zl: number) => Math.round(zl * 100);
const brutto = (lista: { gross_amount: number }[]) => lista.map((k) => k.gross_amount).sort((a, b) => a - b);

describe('kwoty z programu biura (Z-117)', () => {
  const kwoty = (miesiac: string) => FIRMY_DEMO.map((f, nr) => ({ f, gotowa: f.rodzaj === 'dzialalnosc' && stanDocelowy(nr) === 'gotowy', k: kwotyBiuraDemo(nr, miesiac) }));

  it('gotowe działalności mają to, czego program nie policzy, a pozostałe firmy nic', () => {
    for (const { f, gotowa, k } of kwoty(MIESIAC)) {
      const zdrowotna = k.filter((x) => x.rodzaj === 'zdrowotna');
      expect(zdrowotna, f.nazwa).toHaveLength(gotowa && f.forma !== 'ryczalt' ? 1 : 0);
      if (!gotowa) expect(k, f.nazwa).toEqual([]);
    }
    expect(kwotyBiuraDemo(NR_Z_KWOTA_BIURA, MIESIAC)).toContainEqual({ rodzaj: 'zdrowotna', kwota_gr: KWOTA_BIURA_GR });
  });

  it.each(['2026-04', '2026-11'])('społeczne do podpisu stawek ma każda gotowa: 420,86 zł, tyle co z silnika: %s', (miesiac) => {
    const spoleczne = kwoty(miesiac).filter((x) => x.gotowa).map((x) => x.k.find((k) => k.rodzaj === 'zus_spoleczne')?.kwota_gr);
    expect(spoleczne).toHaveLength(31);
    // Po podpisie stawek ZUS kwotę podaje program i wpisów biura już nie ma.
    const podpisane = brakujace(2026, ['zus']).every((b) => b.powod === 'brak_liczby');
    expect(new Set(spoleczne)).toEqual(new Set([podpisane ? undefined : 42_086]));
  });

  it('kwota społecznych to dokładnie wynik silnika dla ustawień firm demo, a miesiąc bez niej to miesiąc bez stawek', () => {
    const miesiace = ['2026', '2027'].flatMap((rok) => Array.from({ length: 12 }, (_, i) => `${rok}-${String(i + 1).padStart(2, '0')}`)).slice(3);
    const zSilnika = miesiace.map((miesiac) => {
      const profil = zWiersza({
        id: 'demo', valid_from: PROFIL_OD, forma: 'ryczalt', stawka_domyslna: null, chorobowe: false, nrs_zus: null, ...profilZus(miesiac),
      });
      const wynik = skladkiSpoleczne(miesiac, profil, parametryRoku(Number(miesiac.slice(0, 4)))!.zus.liczby);
      return [miesiac, wynik.ok ? wynik.skladki.razemGr : undefined];
    });
    expect(miesiace.map((m) => [m, SPOLECZNE_DEMO.find((k) => k.od <= m && m <= k.do)?.kwotaGr])).toEqual(zSilnika);
    expect(zSilnika.find(([m]) => m === '2027-01')).toEqual(['2027-01', 43_347]);
  });

  /** Skrót kwot biura 60 firm za listopad 2026 r., policzony na `main` przed Z-172 (1a7ce1535). */
  const LISTOPAD_PRZED_ZMIANA = '83f8233a47464e7cf41c0c6b5fa5979e5a432cd0cb076127220658a057bfa106';
  const { zus, zdrowotna } = PARAMETRY[2026]!;
  const oryginalne = { zus: zus.sprawdzila, zdrowotna: zdrowotna.sprawdzila, stawka: zdrowotna.liczby.ryczaltDo60Tys.wartosc };
  const PODPIS = { kto: 'test', data: '2026-12-01' };
  afterEach(() => {
    zus.sprawdzila = oryginalne.zus;
    zdrowotna.sprawdzila = oryginalne.zdrowotna;
    zdrowotna.liczby.ryczaltDo60Tys.wartosc = oryginalne.stawka;
  });

  it('listopad 2026 r. ma te same kwoty biura co przed Z-172: stawki zdrowotnej na 2026 r. mają podpis, a ZUS jeszcze nie', () => {
    expect(zdrowotna.sprawdzila).not.toBeNull();
    zus.sprawdzila = null;
    expect(createHash('sha256').update(JSON.stringify(kwoty(MIESIAC).map((x) => x.k))).digest('hex')).toBe(LISTOPAD_PRZED_ZMIANA);
  });

  // Bez podpisu program też nie podaje kwoty („czekają na sprawdzenie przez księgową”), więc bez wpisu biura firma nie byłaby gotowa.
  it.each([
    { stawki: 'są, z podpisem', wartosc: 49_835, podpis: PODPIS, odBiura: 0 },
    { stawki: 'są, bez podpisu', wartosc: 49_835, podpis: null, odBiura: 1 },
    { stawki: 'nieogłoszone, jak w styczniu 2027 r.', wartosc: null, podpis: null, odBiura: 1 },
  ])('zdrowotna przy ryczałcie, stawki $stawki: od biura $odBiura w każdej gotowej, a w pozostałych nic', ({ wartosc, podpis, odBiura }) => {
    zdrowotna.liczby.ryczaltDo60Tys.wartosc = wartosc;
    zdrowotna.sprawdzila = podpis;
    const ryczalt = kwoty(MIESIAC).filter((x) => x.f.forma === 'ryczalt');
    expect(ryczalt.filter((x) => x.gotowa).length).toBeGreaterThan(10);
    for (const { f, gotowa, k } of ryczalt) expect(k.filter((x) => x.rodzaj === 'zdrowotna'), f.nazwa).toHaveLength(gotowa ? odBiura : 0);
  });

  it('rok bez stawek zatrzymuje skrypt z powodem', () => {
    expect(() => kwotyBiuraDemo(NR_Z_KWOTA_BIURA, '2031-05')).toThrow('Składek społecznych firm demo za 2031-05 nie da się policzyć');
  });
});

describe('miesiąc demo', () => {
  // Kwadrans po północy 1 stycznia w Polsce to jeszcze 31 grudnia w UTC.
  it.each([
    ['2026-12-31T12:00:00Z', '2026-11'], ['2026-12-31T23:15:00Z', '2026-12'], ['2027-01-05T12:00:00Z', '2026-12'], ['2027-01-15T12:00:00Z', '2026-12'],
    ['2027-02-01T08:00:00Z', '2027-01'], ['2027-04-10T12:00:00Z', '2027-03'],
  ])('bez --miesiac %s bierze %s, czyli miesiąc, na którym otwiera się panel', (dzien, miesiac) => {
    expect(miesiacDemo(undefined, new Date(dzien))).toBe(miesiac);
    expect(domyslnyMiesiacBiura(new Date(dzien))).toBe(miesiac);
  });

  it('od maja 2027 r. zostaje na marcu, ostatnim miesiącu ze składkami', () => {
    expect(miesiacDemo(undefined, new Date('2027-05-10T12:00:00Z'))).toBe('2027-03');
  });

  it('przyjmuje zakończone miesiące od 2026-04', () => {
    expect(miesiacDemo('2026-04', TERAZ)).toBe('2026-04');
  });

  it('ekran „Dane demo” podaje dokładnie te miesiące, które reset przyjmuje i dla których ma składki', () => {
    expect(miesiaceDemo(TERAZ)).toEqual(['2026-11', '2026-10', '2026-09', '2026-08', '2026-07', '2026-06', '2026-05', '2026-04']);
    // Za kilka lat ogranicza je już tylko tabela składek, a pierwszy miesiąc wynika z profilu firm.
    const pozniej = new Date('2028-06-15T12:00:00Z');
    const wszystkie = Array.from({ length: 36 }, (_, i) => shiftMonth('2025-06', i)).filter((m) => {
      try {
        return SPOLECZNE_DEMO.some((k) => k.od <= miesiacDemo(m, pozniej) && m <= k.do);
      } catch {
        return false;
      }
    });
    expect(miesiaceDemo(pozniej).reverse()).toEqual(wszystkie);
  });

  it.each(['2026-03', '2026-12', '2027-01', '2026-13', '2026-1', '11-2026', ''])('odrzuca %j', (raw) => {
    expect(() => miesiacDemo(raw, TERAZ)).toThrow('--miesiac');
  });

  it.each([['2026-04', '2026-01-01'], ['2026-11', '2026-01-01'], ['2027-02', '2026-01-01'], ['2027-04', '2027-01-01']])(
    'składki preferencyjne: %s i trzy miesiące przed nim mieszczą się w 24 miesiącach od %s',
    (miesiac, od) => expect(poczatekPreferencyjnych(miesiac)).toBe(od),
  );
});

describe('numer KSeF', () => {
  it('suma kontrolna zgadza się z przykładem z dokumentacji KSeF 2.0', () => {
    expect(numerKsef('5265877635', '2025-08-26', '0100001AF629')).toBe('5265877635-20250826-0100001AF629-AF');
  });
});

describe('dokumenty firm', () => {
  it('stany docelowe: 31, 9 i 5 działalności oraz 12 i 3 spółki', () => {
    const ile: Record<string, number> = {};
    for (const { f, stan } of zestaw()) ile[`${f.rodzaj}/${stan}`] = (ile[`${f.rodzaj}/${stan}`] ?? 0) + 1;
    expect(ile).toEqual({
      'dzialalnosc/gotowy': 31, 'dzialalnosc/czeka': 9, 'dzialalnosc/do_decyzji': 5,
      'spolka/gotowy': 12, 'spolka/brak_dokumentow': 3,
    });
  });

  it('liczba dokumentów w miesiącu demo i mniejsza historia z trzech poprzednich miesięcy', () => {
    for (const { f, d } of zestaw()) {
      const s = w(sprzedaz(d), MIESIAC).length;
      const k = w(d.koszty, MIESIAC).length;
      if (f.rodzaj === 'dzialalnosc') {
        expect(s, f.nazwa).toBeGreaterThanOrEqual(3);
        expect(s, f.nazwa).toBeLessThanOrEqual(8);
        expect(k, f.nazwa).toBeGreaterThanOrEqual(5);
        expect(k, f.nazwa).toBeLessThanOrEqual(15);
      } else {
        expect(s, f.nazwa).toBeGreaterThanOrEqual(10);
        if (f.id === FIRMY_DEMO[NR_SPOLKI_JPK]!.id) expect([s, k]).toEqual([75, 12]);
        else expect(s + k, f.nazwa).toBeLessThanOrEqual(30);
      }
      for (const m of ['2026-08', '2026-09', '2026-10']) {
        const historia = w(sprzedaz(d), m).length + w(d.koszty, m).length;
        expect(historia, `${f.nazwa} ${m}`).toBeGreaterThan(0);
        expect(historia, `${f.nazwa} ${m}`).toBeLessThan(s + k);
      }
      const miesiace = new Set([...d.faktury, ...d.koszty].map((x) => x.issue_date.slice(0, 7)));
      expect([...miesiace].sort()).toEqual(['2026-08', '2026-09', '2026-10', '2026-11']);
    }
  });

  it('w żadnym miesiącu nie ma straty, także po składkach', () => {
    for (const { f, d } of zestaw()) {
      for (const m of ['2026-08', '2026-09', '2026-10', '2026-11']) {
        const przychod = w(sprzedaz(d), m).reduce((a, x) => a + grosze(x.net_total), 0);
        const koszt = w(d.koszty, m).reduce((a, x) => a + grosze(x.net_amount), 0);
        expect(przychod - koszt, `${f.nazwa} ${m}`).toBeGreaterThan(200_000);
      }
    }
  });

  it('kwoty się sumują, a koszt z KSeF ma swoją fakturę zakupu z tymi samymi kwotami', () => {
    for (const { d } of zestaw()) {
      for (const x of d.faktury) expect(grosze(x.net_total) + grosze(x.vat_total)).toBe(grosze(x.gross_total));
      for (const p of d.pozycje) {
        const x = d.faktury.find((y) => y.id === p.invoice_id)!;
        expect([p.net_amount, p.vat_amount, p.gross_amount]).toEqual([x.net_total, x.vat_total, x.gross_total]);
      }
      expect(d.pozycje).toHaveLength(d.faktury.length);
      const zakupy = new Map(d.faktury.filter((x) => x.direction === 'incoming').map((x) => [x.id, x]));
      for (const k of d.koszty) {
        expect(k.source === 'ksef_inbox').toBe(k.ksef_invoice_id !== null);
        if (!k.ksef_invoice_id) continue;
        const x = zakupy.get(k.ksef_invoice_id)!;
        expect([k.net_amount, k.gross_amount, k.issue_date, k.seller_nip]).toEqual([x.net_total, x.gross_total, x.issue_date, x.seller_nip]);
        zakupy.delete(k.ksef_invoice_id);
      }
      expect(zakupy.size).toBe(0);
    }
  });

  it('sprzedaż ma numer KSeF, środowisko i ścieżkę XML, a nie ma śladu wysyłki', () => {
    for (const { f, d } of zestaw()) {
      for (const x of sprzedaz(d)) {
        expect(x).toMatchObject({ origin: 'ksef_import', ksef_status: 'accepted', ksef_environment: 'test', seller_nip: f.nip });
        expect(x.xml_storage_path).toContain(x.ksef_number);
        expect(x).not.toHaveProperty('submitted_to_ksef_at');
        expect(x).not.toHaveProperty('offline_idempotency_key');
      }
    }
  });

  it('identyfikatory i numery KSeF są niepowtarzalne, a NIP-y kontrahentów zmyślone i różne od firm demo', () => {
    const wszystkie = zestaw();
    const faktury = wszystkie.flatMap(({ d }) => d.faktury);
    const ids = [...faktury, ...wszystkie.flatMap(({ d }) => [...d.koszty, ...d.pozycje])].map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(faktury.map((x) => x.ksef_number)).size).toBe(faktury.length);
    const firmy = new Set(FIRMY_DEMO.map((f) => f.nip));
    for (const x of faktury) {
      expect(x.ksef_number).toBe(numerKsef(x.seller_nip, x.issue_date, x.ksef_number.slice(20, 32)));
      const obcy = x.direction === 'outgoing' ? x.buyer_nip : x.seller_nip;
      expect(obcy.startsWith(PREFIKS_NIP) && validateNipChecksum(obcy) && !firmy.has(obcy), obcy).toBe(true);
    }
  });

  it('nieopisane koszty są tylko w miesiącu demo i tylko tam, gdzie wynikają ze stanu', () => {
    for (const { f, stan, d } of zestaw()) {
      const nieopisane = d.koszty.filter((k) => !k.is_reviewed);
      expect(nieopisane.every((k) => k.issue_date.startsWith(MIESIAC))).toBe(true);
      const zeZdjecia = d.pytania.flatMap((p) => (p.rodzaj === 'expense.review' ? [p.kosztId] : []));
      if (stan === 'do_decyzji') expect([1, 2], f.nazwa).toContain(nieopisane.length);
      else expect(nieopisane.map((k) => k.id), `${f.nazwa} ${stan}`).toEqual(zeZdjecia);
      expect(d.pytania.length > 0, f.nazwa).toBe(stan === 'czeka');
      if (stan === 'czeka') expect(nieopisane.every((k) => k.source !== 'ksef_inbox' && k.ksef_invoice_id === null)).toBe(true);
    }
  });

  it('do decyzji są koszty od nowego dostawcy i wyraźnie większe niż zwykle, a opisane są zwyczajne', () => {
    const klienta: { nowy: boolean; duzy: boolean }[] = [];
    let nowych = 0;
    let duzych = 0;
    for (const { f, stan, d } of zestaw()) {
      const historia = d.koszty.filter((k) => !k.issue_date.startsWith(MIESIAC));
      const znani = new Set(historia.map((k) => k.seller_nip));
      const kwoty = brutto(historia);
      expect(kwoty.length).toBeGreaterThanOrEqual(5);
      const mediana = kwoty[Math.floor(kwoty.length / 2)]!;
      for (const k of w(d.koszty, MIESIAC)) {
        const nowy = !znani.has(k.seller_nip);
        const duzy = k.gross_amount >= 1000 && k.gross_amount > 3 * mediana;
        if (f.id === FIRMY_DEMO[NR_KLIENTA]!.id) {
          if (nowy || duzy) klienta.push({ nowy, duzy });
        } else if (k.is_reviewed) expect([nowy, duzy], `${f.nazwa} ${k.document_number}`).toEqual([false, false]);
        if (stan === 'do_decyzji' && !k.is_reviewed) {
          expect(nowy !== duzy).toBe(true);
          if (nowy) nowych += 1; else duzych += 1;
        }
      }
    }
    // Działalność z kontem klienta ma dokładnie dwa koszty do obejrzenia, po jednym na powód.
    expect(klienta).toEqual([{ nowy: true, duzy: false }, { nowy: false, duzy: true }]);
    expect(nowych).toBeGreaterThan(0);
    expect(duzych).toBeGreaterThan(0);
  });

  it('ten sam miesiąc daje te same dane, a inny przesuwa tylko daty i to, co z nich wynika', () => {
    expect(zestaw()).toEqual(zestaw());
    const bezDat = (miesiac: string) => zestaw(miesiac).map(({ stan, d }) => ({
      stan,
      pytania: d.pytania.map((p) => (p.rodzaj === 'payment.unknown' ? { ...p, data: p.data.slice(8) } : p)),
      operacje: d.operacje.map((o) => [o.id, o.transaction_id, o.transaction_date.slice(8), o.amount, o.matched_payment_id]),
      faktury: d.faktury.map((x) => [x.id, x.direction, x.issue_date.slice(8), x.net_total, x.gross_total, x.buyer_nip, x.seller_nip]),
      koszty: d.koszty.map((k) => [k.id, k.source, k.issue_date.slice(8), k.gross_amount, k.is_reviewed, k.seller_nip]),
    }));
    expect(bezDat('2026-06')).toEqual(bezDat(MIESIAC));
    const daty = new Set(zestaw('2026-06').flatMap(({ d }) => d.koszty.map((k) => k.issue_date.slice(0, 7))));
    expect([...daty].sort()).toEqual(['2026-03', '2026-04', '2026-05', '2026-06']);
  });
});

describe('bieżący miesiąc klienta demo (Z-172)', () => {
  const DNI = ['2026-12-01T09:00:00Z', '2026-12-23T12:00:00Z', '2026-12-31T12:00:00Z', '2026-12-31T23:15:00Z', '2027-01-15T12:00:00Z', '2027-01-31T12:00:00Z', '2027-02-01T08:00:00Z'];
  /** Skrót dokumentów i pytań 60 firm za listopad 2026 r., policzony na `main` przed Z-172 (1a7ce1535). */
  const LISTOPAD_PRZED_ZMIANA = 'a896bb729fa0a01aae29437dc4190703b48904cc8e44afefe7869dd9c7d8dcbf';

  it('miesiąc demo 60 firm zostaje co do bajtu taki jak przed zmianą', () => {
    expect(createHash('sha256').update(JSON.stringify(zestaw().map(({ d }) => d))).digest('hex')).toBe(LISTOPAD_PRZED_ZMIANA);
  });

  it.each(DNI)('%s: zawsze dwie sprzedaże i trzy koszty, od 1. dnia do dziś, te same kwoty i identyfikatory', (dzien) => {
    const teraz = new Date(dzien);
    const dzis = todayInWarsaw(teraz);
    const d = dokumentyBiezace(MIESIAC, 'test', teraz);
    expect(d.faktury.filter((f) => f.direction === 'outgoing').map((f) => [f.net_total, f.paid_amount])).toEqual([[4200, 5166], [3650, 4489.5]]);
    expect(d.koszty.map((k) => [k.net_amount, k.source, k.is_reviewed, k.categorization_method])).toEqual([620, 187, 89].map((netto) => [netto, 'ksef_inbox', true, 'manual']));
    expect(d.koszty.map((k) => k.category_label)).not.toContain('Paliwo');
    for (const x of [...d.faktury, ...d.koszty]) {
      expect(x.issue_date >= `${dzis.slice(0, 7)}-01` && x.issue_date <= dzis, x.issue_date).toBe(true);
      expect(x.tenant_id).toBe(FIRMY_DEMO[NR_KLIENTA]!.id);
    }
    for (const f of d.faktury) {
      expect(Date.parse(f.ksef_accepted_at)).toBeLessThanOrEqual(teraz.getTime());
      if (f.paid_at) expect(Date.parse(f.paid_at)).toBeLessThanOrEqual(teraz.getTime());
      expect(new Date(f.payment_due_date).toISOString().slice(0, 10)).toBe(f.payment_due_date);
    }
    const id = (z: Pick<DokumentyFirmy, 'faktury' | 'koszty' | 'pozycje'>) => [...z.faktury, ...z.koszty, ...z.pozycje].map((x) => x.id);
    expect(id(d)).toEqual(id(dokumentyBiezace(MIESIAC, 'test', TERAZ)));
    const wszystkie = [...id(d), ...zestaw().flatMap((z) => id(z.d))];
    expect(new Set(wszystkie).size).toBe(wszystkie.length);
  });

  it('przy żadnym miesiącu demo koszt z bieżącego miesiąca nie trafia do „Do obejrzenia”', () => {
    for (const teraz of DNI.map((d) => new Date(d))) {
      const biezacy = todayInWarsaw(teraz).slice(0, 7);
      for (const miesiac of miesiaceDemo(teraz)) {
        const naKoszt = (k: DokumentyFirmy['koszty'][number]) => ({
          ...koszt(1), id: k.id, dataWystawienia: k.issue_date, dostawca: k.seller_name, nip: nip10(k.seller_nip), bruttoGr: grosze(k.gross_amount), opisany: k.is_reviewed,
        });
        const historia = dokumentyFirmy(NR_KLIENTA, miesiac, 'test').koszty.filter((k) => k.issue_date >= shiftMonth(biezacy, -6)).map(naKoszt);
        const { otwarte } = wyjatki(dane({ koszty: ok({ miesiac: dokumentyBiezace(miesiac, 'test', teraz).koszty.map(naKoszt), historia }) }));
        expect(otwarte, `${miesiac} w ${biezacy}`).toEqual([]);
      }
    }
  });
});

describe('pytania, bank i firmy z plikiem JPK (Z-038)', () => {
  const klient = () => dokumentyFirmy(NR_KLIENTA, MIESIAC, 'test');
  const kosztKlienta = (id: string) => klient().koszty.find((k) => k.id === id)!;

  it('działalność z kontem klienta: ryczałt, stan „czeka”, pytanie o auto przy paliwie za 284,60 zł i o przelew 2 300,00 zł', () => {
    expect(FIRMY_DEMO[NR_KLIENTA]).toMatchObject({ rodzaj: 'dzialalnosc', forma: 'ryczalt' });
    expect(stanDocelowy(NR_KLIENTA)).toBe('czeka');
    const [auto, przelew, ...reszta] = klient().pytania;
    expect(reszta).toEqual([]);
    if (auto?.rodzaj !== 'expense.vehicle' || przelew?.rodzaj !== 'payment.unknown') throw new Error('inne rodzaje pytań');
    expect(auto.pojazdy).toHaveLength(2);
    expect(kosztKlienta(auto.kosztId)).toMatchObject({ net_amount: 231.38, vat_amount: 53.22, gross_amount: 284.6, is_reviewed: true });
    expect(przelew).toMatchObject({ kwotaGr: 230_000, data: '2026-11-14' });
  });

  it('każda z pozostałych ośmiu firm „czeka” ma jedno pytanie nowego rodzaju, a jedna kartę o koszcie i o stałej regule', () => {
    const rodzaje = Object.entries(PYTANIA_FIRM).filter(([nr]) => Number(nr) !== NR_KLIENTA).map(([, p]) => p.map((x) => x.rodzaj));
    expect(rodzaje).toHaveLength(8);
    for (const r of rodzaje) expect(r.filter((x) => x === 'payment.unknown' || x === 'expense.vehicle')).toHaveLength(1);
    expect(rodzaje.filter((r) => r.includes('expense.rule'))).toEqual([['expense.review', 'expense.rule', 'payment.unknown']]);
  });

  it('cztery firmy mają wpisane auta i po jednym koszcie paliwa, tym z pytania, więc poranny przebieg nie dołoży im nic (Z-137)', () => {
    const zAutami = FIRMY_DEMO.flatMap((_, nr) => (autaFirmy(nr).length > 0 ? [nr] : []));
    expect(zAutami).toEqual([NR_KLIENTA, 16, 26, 31]);
    for (const nr of zAutami) {
      const d = dokumentyFirmy(nr, MIESIAC, 'test');
      const oAuto = d.pytania.flatMap((p) => (p.rodzaj === 'expense.vehicle' ? [p] : []));
      expect(oAuto.map((p) => p.pojazdy)).toEqual([autaFirmy(nr)]);
      expect(d.koszty.filter((k) => k.category_label === 'Paliwo').map((k) => k.id)).toEqual([oAuto[0]!.kosztId]);
    }
  });

  it('każda zapłacona faktura klienta ma wpłatę i wpływ z wyciągu na tę samą kwotę, a inne firmy nie mają ich wcale', () => {
    const { faktury, wplaty, operacje } = klient();
    const zaplacone = faktury.filter((f) => f.paid_amount > 0);
    expect(zaplacone.some((f) => f.issue_date.startsWith(MIESIAC))).toBe(true);
    expect(zaplacone.every((f) => f.direction === 'outgoing')).toBe(true);
    expect(wplaty.map((x) => [x.invoice_id, x.amount, x.payment_date])).toEqual(zaplacone.map((f) => [f.id, f.gross_total, f.issue_date]));
    expect(operacje.map((o) => [o.matched_payment_id, o.amount, o.counterparty_name])).toEqual(
      zaplacone.map((f, i) => [wplaty[i]!.id, f.gross_total, f.buyer_data.name]),
    );
    expect(wplaty.map((x) => x.bank_import_id)).toEqual(operacje.map((o) => o.id));
    for (const { f, d } of zestaw()) if (f.id !== FIRMY_DEMO[NR_KLIENTA]!.id) expect([...d.wplaty, ...d.operacje], f.nazwa).toEqual([]);
  });

  it('spółka z plikiem JPK ma w miesiącu 87 faktur z numerem KSeF, żadnego kosztu spoza KSeF i żadnego dostawcy z art. 19a ust. 5', () => {
    const d = dokumentyFirmy(NR_SPOLKI_JPK, MIESIAC, 'test');
    expect(FIRMY_DEMO[NR_SPOLKI_JPK]!.rodzaj).toBe('spolka');
    expect(w(d.faktury, MIESIAC)).toHaveLength(87);
    expect(w(d.koszty, MIESIAC).every((k) => k.source === 'ksef_inbox')).toBe(true);
    const zWlasnaRegula = ['Telekomunikacja', 'Media', 'Usługi obce', 'Oprogramowanie'];
    expect(d.koszty.filter((k) => zWlasnaRegula.includes(k.category_label))).toEqual([]);
  });
});
