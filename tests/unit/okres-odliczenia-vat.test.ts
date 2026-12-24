import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { dzienDozwolony, okresOdliczenia, wplywMozeBycPozniej, type KosztKsefWejscie } from '@/lib/exports/okres-vat';
import { shiftMonth } from '@/lib/expenses/month';
import { brakFakturyZKorekta, brakOdliczenia, odczytajOdpowiedzOdliczenia, pytanieOdliczeniaDlaTelefonu, uwagaOdliczenia, type KosztWTresci } from '@/lib/ksiegowosc/pytania-odliczenia';

/**
 * Z-078, reguły R-0069-v4, R-0071-v4 i R-0087-v4: miesiąc odliczenia VAT z kosztu z KSeF.
 * Ustawa o VAT (Dz.U. 2026 poz. 1263), brzmienie przepisów, z których wynikają oczekiwania:
 * - art. 86 ust. 10: prawo „powstaje w rozliczeniu za okres, w którym w odniesieniu do nabytych (…) towarów i usług powstał obowiązek podatkowy”;
 * - art. 86 ust. 10b pkt 1: „nie wcześniej niż w rozliczeniu za okres, w którym podatnik otrzymał fakturę”;
 * - art. 86 ust. 11: „w deklaracji podatkowej za jeden z trzech następnych okresów rozliczeniowych”; ust. 13: potem korekta deklaracji;
 * - art. 21 ust. 1 pkt 1: przy metodzie kasowej obowiązek powstaje „z dniem otrzymania całości lub części zapłaty”;
 * - art. 86 ust. 19a: korektę zmniejszającą nabywca rozlicza „w rozliczeniu za okres, w którym otrzymał fakturę korygującą”;
 * - art. 106na ust. 3: faktura jest otrzymana „w dniu przydzielenia (…) numeru identyfikującego tę fakturę”; w trybie offline tak samo (art. 106nda ust. 11);
 * - art. 106nf ust. 10: przy awarii KSeF „datę jej faktycznego otrzymania przez nabywcę”, więc dlatego program pyta o samą fakturę, a nie o wydruk.
 */
const k = (o: Partial<KosztKsefWejscie> = {}): KosztKsefWejscie => ({
  wystawienie: '2027-01-15', dzienNumeru: '2027-01-15', metodaKasowa: false, zaplacono: null, zmniejsza: false, wplyw: null, otrzymanie: null, ...o,
});
const wynik = (o: Partial<KosztKsefWejscie>) => {
  const w = okresOdliczenia(k(o));
  return w.stan === 'miesiac' ? w.miesiac + (w.wymagaKorekty ? ' korekta' : '') : w.stan === 'brak' ? `${w.powod} ${[...w.pytania, ...w.miesiace].join(' ')}` : w.stan;
};

describe('miesiąc odliczenia VAT z kosztu z KSeF', () => {
  it.each<[string, Partial<KosztKsefWejscie>, string]>([
    ['numer z miesiąca wystawienia', { dzienNumeru: '2027-01-31' }, '2027-01'],
    ['numer z następnego miesiąca', { dzienNumeru: '2027-02-01' }, '2027-02'],
    ['numer z trzeciego miesiąca po wystawieniu', { dzienNumeru: '2027-04-30' }, '2027-04'],
    ['numer z czwartego miesiąca: styczeń albo czwarty miesiąc', { dzienNumeru: '2027-05-01' }, 'pytanie otrzymanie 2027-01 2027-05'],
    ['numer z czerwca', { dzienNumeru: '2027-06-10' }, 'pytanie otrzymanie 2027-01 2027-02 2027-06'],
    ['wcześniej faktury nie było', { dzienNumeru: '2027-06-10', otrzymanie: 'ksef' }, '2027-06'],
    ['otrzymana w styczniu', { dzienNumeru: '2027-06-10', otrzymanie: { dzien: '2027-01-15' } }, '2027-01 korekta'],
    ['otrzymana w lutym', { dzienNumeru: '2027-06-10', otrzymanie: { dzien: '2027-02-28' } }, '2027-02 korekta'],
    ['otrzymana w marcu: czerwiec to trzeci następny okres', { dzienNumeru: '2027-06-10', otrzymanie: { dzien: '2027-03-01' } }, '2027-06'],
    ['dzień przed wystawieniem to nie odpowiedź', { dzienNumeru: '2027-06-10', otrzymanie: { dzien: '2027-01-14' } }, 'pytanie otrzymanie 2027-01 2027-02 2027-06'],
    ['przełom roku', { wystawienie: '2026-11-30', dzienNumeru: '2027-02-10' }, '2027-02'],
    ['nie wiadomo, kiedy nadano numer', { dzienNumeru: null }, 'dzien_numeru 2027-01'],
    ['nie wiadomo, kiedy nadano numer, a zapłata w maju', { dzienNumeru: null, metodaKasowa: true, zaplacono: '2027-05-10' }, 'dzien_numeru 2027-01 2027-05'],

    ['metoda kasowa, zapłata w tym samym miesiącu', { metodaKasowa: true, zaplacono: '2027-01-20' }, '2027-01'],
    ['metoda kasowa, zapłata miesiąc później', { metodaKasowa: true, zaplacono: '2027-02-10' }, '2027-02'],
    ['metoda kasowa, zapłata po pół roku, bez pytania o otrzymanie', { metodaKasowa: true, zaplacono: '2027-07-10' }, '2027-07'],
    ['metoda kasowa bez zapłaty', { metodaKasowa: true }, 'bez_zaplaty'],
    ['metoda kasowa, przelew z ostatniego dnia roboczego', { metodaKasowa: true, zaplacono: '2027-01-29' }, 'pytanie wplyw 2027-01 2027-02'],
    ['wpływ tego samego dnia', { metodaKasowa: true, zaplacono: '2027-01-29', wplyw: '2027-01-29' }, '2027-01'],
    ['wpływ w lutym', { metodaKasowa: true, zaplacono: '2027-01-29', wplyw: '2027-02-01' }, '2027-02'],
    ['wpływ sprzed przelewu to nie odpowiedź', { metodaKasowa: true, zaplacono: '2027-01-29', wplyw: '2027-01-28' }, 'pytanie wplyw 2027-01 2027-02'],
    ['przelew z końca miesiąca, ale numer późniejszy niż oba miesiące', { metodaKasowa: true, zaplacono: '2027-01-29', dzienNumeru: '2027-03-03' }, '2027-03'],
    ['oba pytania naraz', { metodaKasowa: true, zaplacono: '2027-01-29', dzienNumeru: '2027-06-10' }, 'pytanie wplyw otrzymanie 2027-01 2027-02 2027-06'],

    ['nieznane P_16, zapłata w lutym', { metodaKasowa: null, zaplacono: '2027-02-10' }, 'metoda_nieznana 2027-01 2027-02'],
    ['nieznane P_16 bez zapłaty', { metodaKasowa: null }, 'metoda_nieznana 2027-01'],

    ['korekta zmniejszająca z późnym numerem idzie do miesiąca otrzymania', { zmniejsza: true, dzienNumeru: '2027-06-10', otrzymanie: { dzien: '2027-04-20' } }, '2027-04 korekta'],
    ['korekta zmniejszająca z numerem z miesiąca wystawienia', { zmniejsza: true }, '2027-01'],
    ['korekta zmniejszająca z numerem z następnego miesiąca: pytanie', { zmniejsza: true, dzienNumeru: '2027-02-03' }, 'pytanie otrzymanie 2027-01 2027-02'],
    ['korekta zmniejszająca, wcześniej jej nie było', { zmniejsza: true, dzienNumeru: '2027-02-03', otrzymanie: 'ksef' }, '2027-02'],
    ['korekta zmniejszająca otrzymana w czasie awarii w styczniu', { zmniejsza: true, dzienNumeru: '2027-02-03', otrzymanie: { dzien: '2027-01-28' } }, '2027-01 korekta'],
    ['korekta zmniejszająca od sprzedawcy z metodą kasową', { zmniejsza: true, metodaKasowa: true, zaplacono: '2027-02-10' }, 'korekta_kasowa 2027-01 2027-02'],
  ])('%s', (_nazwa, wejscie, oczekiwany) => {
    expect(wynik(wejscie)).toBe(oczekiwany);
  });

  it('niezmiennik: każda dozwolona odpowiedź daje miesiąc, który bez odpowiedzi miał brak, i nigdy wcześniejszy niż wystawienie', () => {
    let sprawdzone = 0;
    const zle: unknown[] = [];
    for (const numer of ['2027-02-01', '2027-05-04', '2027-06-10', '2028-01-20']) {
      for (const zaplacono of [null, '2027-01-29', '2027-03-31', '2027-04-14', '2027-12-31']) {
        for (const zmniejsza of [false, true]) {
          const w = k({ dzienNumeru: numer, metodaKasowa: zaplacono !== null && !zmniejsza, zaplacono, zmniejsza });
          const bez = okresOdliczenia(w);
          if (bez.stan !== 'brak') continue;
          const dni = Array.from({ length: 24 }, (_, i) => `${shiftMonth('2027-01', i)}-20`);
          for (const wplyw of [null, ...dni]) {
            for (const dzien of [null, ...dni]) {
              const po = okresOdliczenia({ ...w, wplyw, otrzymanie: dzien ? { dzien } : 'ksef' });
              const miesiace = po.stan === 'miesiac' ? [po.miesiac] : po.stan === 'brak' ? po.miesiace : [];
              if (miesiace.length === 0 || miesiace.some((m) => !bez.miesiace.includes(m) || m < '2027-01')) zle.push([w, wplyw, dzien, miesiace]);
              sprawdzone += 1;
            }
          }
        }
      }
    }
    expect(zle).toEqual([]);
    expect(sprawdzone).toBeGreaterThan(5000);
  });

  it('przelew może dojść w następnym miesiącu tylko wtedy, gdy do końca miesiąca nie ma już dnia roboczego', () => {
    // 29.01.2027 to piątek, 31.03.2027 środa, 30.12.2027 czwartek przed roboczym piątkiem, 30.04.2027 piątek.
    const dni = ['2027-01-28', '2027-01-29', '2027-01-30', '2027-01-31', '2027-03-30', '2027-03-31', '2027-04-29', '2027-04-30', '2027-12-30', '2027-12-31'];
    expect(dni.filter(wplywMozeBycPozniej)).toEqual(['2027-01-29', '2027-01-30', '2027-01-31', '2027-03-31', '2027-04-30', '2027-12-31']);
  });
});

describe('00266: rodzaje odpowiedzi', () => {
  it('każda migracja, która zmienia listę rodzajów, powtarza wszystkie wcześniejsze', () => {
    const listy = readdirSync('supabase/migrations').sort().flatMap((plik) => {
      const m = /CONSTRAINT odpowiedzi_ksiegowe_rodzaj_check\s+CHECK \(rodzaj IN \(([^)]*)\)/.exec(readFileSync(`supabase/migrations/${plik}`, 'utf8'));
      return m ? [{ plik, rodzaje: [...m[1]!.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!) }] : [];
    });
    expect(listy.length).toBeGreaterThan(1);
    listy.slice(1).forEach((l, i) => expect(l.rodzaje, l.plik).toEqual(expect.arrayContaining(listy[i]!.rodzaje)));
    expect(listy.at(-1)!.rodzaje).toEqual(expect.arrayContaining(['odliczenie_otrzymanie', 'odliczenie_wplyw']));
  });
});

describe('odpowiedzi i treści', () => {
  const koszt: KosztWTresci = { id: 'k1', numer: 'FZ/1', wystawienie: '2027-01-15', dzienNumeru: '2027-06-10', zaplacono: '2027-01-29' };

  it('odpowiedź z dniem spoza dozwolonych albo w złym kształcie nie jest odpowiedzią', () => {
    const dobre: ['otrzymanie' | 'wplyw', object][] = [
      ['otrzymanie', { otrzymanie: 'ksef' }], ['otrzymanie', { otrzymanie: 'wczesniej', dzien: '2027-01-15' }], ['otrzymanie', { otrzymanie: 'wczesniej', dzien: '2027-06-10' }],
      ['wplyw', { wplyw: '2027-01-29' }], ['wplyw', { wplyw: '2027-02-28' }],
    ];
    for (const [p, o] of dobre) expect(odczytajOdpowiedzOdliczenia(p, koszt, o)).toEqual({ ok: true, odpowiedz: o });
    const zle: ['otrzymanie' | 'wplyw', unknown, string][] = [
      ['otrzymanie', null, 'otrzymanie'], ['otrzymanie', { otrzymanie: 'inne' }, 'otrzymanie'], ['otrzymanie', { otrzymanie: 'wczesniej' }, 'dzien'],
      ['otrzymanie', { otrzymanie: 'wczesniej', dzien: '2027-06-11' }, 'dzien'], ['wplyw', { wplyw: '2027-01-28' }, 'wplyw'], ['wplyw', { wplyw: '2027-03-01' }, 'wplyw'], ['wplyw', { wplyw: '2027-02-30' }, 'wplyw'],
    ];
    for (const [p, o, pole] of zle) expect(odczytajOdpowiedzOdliczenia(p, koszt, o), JSON.stringify(o)).toMatchObject({ ok: false, pole });
    expect(dzienDozwolony({ ...koszt, zaplacono: null }, 'wplyw', '2027-02-01')).toBe(false);
  });

  it('każdy brak i każda uwaga mają numer faktury i drogę dalej, bez trybu rozkazującego i długich myślników', () => {
    const miesiace = ['2027-01'];
    const zdania = [
      ...[true, false].map((zBiurem) => brakOdliczenia(koszt, { stan: 'brak', powod: 'pytanie', pytania: ['otrzymanie', 'wplyw'], miesiace }, zBiurem)),
      ...(['metoda_nieznana', 'dzien_numeru', 'korekta_kasowa'] as const).map((powod) => brakOdliczenia(koszt, { stan: 'brak', powod, pytania: [], miesiace }, false)),
      uwagaOdliczenia(koszt, { stan: 'bez_zaplaty', miesiac: '2027-01' }, { otrzymanie: null, zmniejsza: false })!,
      uwagaOdliczenia(koszt, { stan: 'miesiac', miesiac: '2027-01', wymagaKorekty: true }, { otrzymanie: { dzien: '2027-01-15' }, zmniejsza: false })!,
      brakFakturyZKorekta(koszt, 'KOR/1'),
      ...(['otrzymanie', 'wplyw'] as const).map((pytanie) => {
        const t = pytanieOdliczeniaDlaTelefonu({ pytanie, koszt, odpowiedz: null, miesiace });
        return `${t.tytul} ${t.tresc}`;
      }),
    ];
    for (const z of zdania) {
      expect(z).toContain('FZ/1');
      expect(z).not.toMatch(/[—–]|\b(odpowiedz|sprawdź|wybierz|podaj|zgłoś|popraw|wpisz)\b/i);
    }
    expect(zdania[0]).toMatch(/biuro rachunkowe/);
    // Pytania nie ma jeszcze gdzie zadać (część 2 Z-078), więc brak go nie obiecuje.
    expect(zdania[1]).toMatch(/ustala księgowa/);
    expect(zdania[1]).not.toMatch(/pytanie|aplikacj/i);
    expect(uwagaOdliczenia(koszt, { stan: 'miesiac', miesiac: '2027-06', wymagaKorekty: false }, { otrzymanie: 'ksef', zmniejsza: false })).toBeNull();
  });
});
