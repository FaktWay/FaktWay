import { describe, expect, it } from 'vitest';

import {
  ZGODA_FILTRA,
  ZGODA_WIEDZY,
  ZGODA_WYJATKU,
  czytajKarte,
  etykietaWazna,
  galazPR,
  idPrzepisow,
  liniePatcha,
  obszaryPrzepisow,
  ocenPR,
  plikiTestowWPolu,
  raport,
  wzrostZapadki,
} from '@/scripts/filtr/straz.mjs';
import { GITHUB_ACTIONS_APP, KONTROLA_WPISU, kontroleZRegul } from '@/scripts/filtr/straz.mjs';

/**
 * „Filtr: straż” (żelazny filtr F2, plan B5.4): logika oceny PR na danych,
 * bez GitHuba. Workflow podaje te same dane z API.
 */

type Zdarzenie = { event: string; label?: { name: string }; actor?: { login: string }; created_at?: string };
type Plik = { plik: string; status: string; poprzedni?: string; patch?: string; tresc?: string };

function mapa() {
  return {
    wersja: 1,
    kod: { katalogi: ['lib/', 'app/', 'components/', 'scripts/'], rozszerzenia: ['.ts', '.tsx', '.mjs'], pomijane: ['**/*.test.ts'] },
    obszary: [
      { id: 'silniki', poziom: 'R1', opis: 'Silniki obliczeń podatków.', sciezki: ['lib/podatki/**'] },
      { id: 'parametry', poziom: 'R1', opis: 'Parametry roku.', sciezki: ['lib/ksiegowosc/parametry/**'] },
      { id: 'szacunki', poziom: 'R2', opis: 'Szacunki na pulpicie.', sciezki: ['lib/pulpit/**'] },
      { id: 'ekrany', poziom: 'R3', opis: 'Ekrany i komponenty.', sciezki: ['components/**/*.tsx'] },
    ],
    wylaczenia: [{ sciezki: ['scripts/filtr/**'], powod: 'Maszyneria filtra chroniona przez straż.' }],
    sygnaly: {
      tresc: [{ id: 'vat', wzorzec: '(?<![A-Za-z])(?:VAT|[Vv]at)|(?<=[a-z])Vat' }],
      nazwy: [{ id: 'podatki', wzorzec: '(?:^|-)(?:vat|tax)' }],
    },
  };
}

const BARTOSZ = 'ezior8888-cpu';
const PUSH = '2026-11-08T20:00:00Z';
const PO_PUSHU = '2026-11-08T21:00:00Z';
const PRZED_PUSHEM = '2026-11-08T19:00:00Z';

const KARTA_R1 = `## Karta zmiany prawnej (filtr)

- Poziom i obszary z mapy: R1, silniki
- Rodzaj: naprawa
- Przepisy z rejestru (id) albo nowy przepis ze źródłem: RP-ZAOKR-01
- Źródło zmiany wiedzy (Dz.U., ISAP, MF, ZUS, podpis księgowej) albo n/d: n/d
- Co zmienia się dla klienta (kwoty, terminy, pliki, teksty, nic): kwota ryczałtu przy groszach
- Zaokrąglenia i kwoty ujemne: art. 63 § 1 OP, sprawdzone dla ujemnych
- Granice czasu (miesiąc, rok, rok składkowy, strefa): n/d
- Waluty, korekty, zaliczki: n/d
- Brak danych: komunikat dla klienta i ścieżka operatora: bez zmian
- Treści (D8) i dane osobowe: n/d
- Dowody: test czerwony przed zmianą, niezmienniki, wyrocznia, przykłady, XSD: \`tests/unit/ryczalt.test.ts\` czerwony przed
- Drugi czytelnik z listą kontrolną (kto, wynik, odpowiedzi na uwagi): /code-review, 2 uwagi poprawione
- Wyjątki od filtra (etykieta, powód) albo brak: brak

## Migracje

Brak.`;

const patch = (...dodane: string[]) => `@@ -1,1 +1,${dodane.length} @@\n${dodane.map((l) => `+${l}`).join('\n')}`;
const zmianaR1: Plik = { plik: 'lib/podatki/ryczalt.ts', status: 'modified', patch: patch('const x = 1;') };
const testR1: Plik = { plik: 'tests/unit/ryczalt.test.ts', status: 'modified', patch: patch('it("x", () => {});') };

function dane(nadpisz: Partial<Parameters<typeof ocenPR>[0]> = {}) {
  const m = mapa();
  return {
    pliki: [] as Plik[],
    mapaMain: m,
    mapaPR: m,
    zapadkaMain: null,
    zapadkaPR: null,
    opis: '',
    etykiety: [] as string[],
    zdarzenia: [] as Zdarzenie[],
    osoby: [BARTOSZ],
    ostatniPush: PUSH,
    galaz: 'ustawienia/test',
    plikiRepo: ['lib/podatki/ryczalt.ts', 'tests/unit/ryczalt.test.ts', 'lib/pulpit/a.ts'],
    przepisy: new Set<string>(),
    ...nadpisz,
  };
}

const zgoda = (nazwa: string, kto = BARTOSZ, kiedy = PO_PUSHU) => ({
  event: 'labeled',
  label: { name: nazwa },
  actor: { login: kto },
  created_at: kiedy,
});

const wymogi = (wynik: ReturnType<typeof ocenPR>) => wynik.bledy.map((b) => b.wymog).join('\n');

describe('poziom PR i klasyfikacja', () => {
  it('PR z samą dokumentacją: R0, bez wymogów', () => {
    const wynik = ocenPR(dane({ pliki: [{ plik: 'docs/notatka.md', status: 'added', patch: patch('VAT') }] }));
    expect(wynik).toMatchObject({ poziom: 'R0', ok: true });
  });

  it('PR R3 (ekran) nie wymaga karty', () => {
    const wynik = ocenPR(dane({ pliki: [{ plik: 'components/x/karta.tsx', status: 'modified', patch: patch('<div/>') }] }));
    expect(wynik).toMatchObject({ poziom: 'R3', ok: true });
  });

  it('plik z sygnałem poza mapą zatrzymuje PR', () => {
    const wynik = ocenPR(dane({ pliki: [{ plik: 'lib/nowe/stawki.ts', status: 'added', patch: patch('const stawkaVat = 23;') }] }));
    expect(wynik.ok).toBe(false);
    expect(wymogi(wynik)).toMatch(/pliki z sygnałem poza mapą ryzyka/);
    expect(wynik.poziom).toBe('R1');
  });

  it('PR, który dopisuje nowy plik do mapy, jest oceniany poziomem z mapy PR', () => {
    const mapaPR = mapa();
    mapaPR.obszary[2].sciezki.push('lib/nowe/**');
    const wynik = ocenPR(
      dane({
        mapaPR,
        opis: KARTA_R1.replace('R1, silniki', 'R2, szacunki'),
        pliki: [{ plik: 'lib/nowe/stawki.ts', status: 'added', patch: patch('const stawkaVat = 23;') }],
      }),
    );
    expect(wynik.poziom).toBe('R2');
    expect(wymogi(wynik)).not.toMatch(/poza mapą/);
  });

  it('mapa z PR nie obniży poziomu: liczy się wyższy, a osłabienie wymaga zgody', () => {
    const mapaPR = mapa();
    mapaPR.obszary[0].poziom = 'R3';
    const wynik = ocenPR(dane({ mapaPR, pliki: [zmianaR1, testR1], opis: KARTA_R1 }));
    expect(wynik.poziom).toBe('R1');
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toContain(ZGODA_FILTRA);
    expect(wymogi(wynik)).toMatch(/potrzebna etykieta zgoda:zmiana-filtra/);
  });

  it('niepoprawna mapa w PR to błąd z treścią problemu', () => {
    const mapaPR = { ...mapa(), obszary: [{ id: 'x', poziom: 'R9', opis: 'zły poziom tutaj', sciezki: ['lib/**'] }] };
    const wynik = ocenPR(dane({ mapaPR, pliki: [{ plik: 'docs/a.md', status: 'modified', patch: patch('a') }] }));
    expect(wymogi(wynik)).toMatch(/mapa ryzyka w PR jest niepoprawna/);
  });

  it('bez mapy na main i w PR straż nie przepuszcza', () => {
    const wynik = ocenPR(dane({ mapaMain: null, mapaPR: null }));
    expect(wynik).toMatchObject({ ok: false, poziom: 'R1' });
  });

  it('przeniesienie pliku R1 poza obszar: wiersz ze starą ścieżką trzyma R1', () => {
    const wynik = ocenPR(
      dane({ pliki: [{ plik: 'docs/ryczalt.md', status: 'renamed', poprzedni: 'lib/podatki/ryczalt.ts', patch: '' }], opis: KARTA_R1 }),
    );
    expect(wynik.poziom).toBe('R1');
    expect(wynik.wiersze.some((w) => w.plik === 'lib/podatki/ryczalt.ts' && w.zmiana === 'przeniesiony')).toBe(true);
  });
});

describe('karta zmiany prawnej', () => {
  it('PR R1 bez karty jest czerwony', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1] }));
    expect(wymogi(wynik)).toMatch(/PR R1 bez karty zmiany prawnej/);
  });

  it('PR R1 z pełną kartą i testem przechodzi', () => {
    expect(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: KARTA_R1 })).ok).toBe(true);
  });

  it('PR R2 wymaga karty, ale nie przepisów z rejestru', () => {
    const r2: Plik = { plik: 'lib/pulpit/a.ts', status: 'modified', patch: patch('x') };
    expect(wymogi(ocenPR(dane({ pliki: [r2] })))).toMatch(/PR R2 bez karty/);
    const karta = KARTA_R1.replace('R1, silniki', 'R2, szacunki').replace('RP-ZAOKR-01', 'n/d');
    expect(ocenPR(dane({ pliki: [r2], opis: karta })).ok).toBe(true);
  });

  it('puste pole karty jest wymienione z nazwy', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: KARTA_R1.replace('kwota ryczałtu przy groszach', '') }));
    expect(wymogi(wynik)).toMatch(/puste pola „Co zmienia się dla klienta”/);
  });

  it('poziom w karcie niższy niż z mapy', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: KARTA_R1.replace('R1, silniki', 'R3') }));
    expect(wymogi(wynik)).toMatch(/poziom w karcie \(R3\) niższy niż z mapy \(R1\)/);
  });

  it('zostawiony szablon rodzaju i nieznany rodzaj', () => {
    const szablon = KARTA_R1.replace('Rodzaj: naprawa', 'Rodzaj: naprawa / nowa funkcja / refaktor bez zmiany zachowania / tylko testy / tylko wiedza');
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: szablon })))).toMatch(/kilka rodzajów naraz/);
    const nieznany = KARTA_R1.replace('Rodzaj: naprawa', 'Rodzaj: porządki');
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: nieznany })))).toMatch(/nieznany rodzaj/);
  });

  it('brak drugiego czytelnika', () => {
    const karta = KARTA_R1.replace('/code-review, 2 uwagi poprawione', 'n/d');
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: karta })))).toMatch(/brak drugiego czytelnika/);
  });

  it('R1 bez przepisów', () => {
    const karta = KARTA_R1.replace('RP-ZAOKR-01', 'n/d');
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: karta })))).toMatch(/R1 bez przepisów/);
  });

  it('gdy rejestr istnieje, id z karty musi w nim być', () => {
    const przepisy = new Set(['RP-PIT-01']);
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: KARTA_R1, przepisy })))).toMatch(/nieznane id w rejestrze: RP-ZAOKR-01/);
    expect(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: KARTA_R1, przepisy: new Set(['RP-ZAOKR-01']) })).ok).toBe(true);
  });

  it('dowody muszą wskazać istniejący plik testu', () => {
    const karta = KARTA_R1.replace('`tests/unit/ryczalt.test.ts`', '`tests/unit/nie-ma.test.ts`');
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: karta })))).toMatch(/dowody wskazują nieistniejące pliki/);
    const bez = KARTA_R1.replace('`tests/unit/ryczalt.test.ts` czerwony przed', 'sprawdzone ręcznie');
    expect(wymogi(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: bez })))).toMatch(/R1 bez plików testów w dowodach/);
  });
});

describe('test przy kodzie R1', () => {
  it('kod R1 bez testu wymaga zgoda:wyjatek-filtra', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1], opis: KARTA_R1 }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_WYJATKU]);
    expect(wymogi(wynik)).toMatch(/zgoda:wyjatek-filtra/);
  });

  it('B2: wyjątku od filtra nie ma, także z etykietą Bartosza i powodem w karcie', () => {
    const karta = KARTA_R1.replace('albo brak: brak', 'albo brak: zgoda:wyjatek-filtra, sama zmiana komentarza');
    for (const galaz of ['ustawienia/test', 'wzorce/test', 'claude/test']) {
      const wynik = ocenPR(dane({ pliki: [zmianaR1], opis: karta, etykiety: [ZGODA_WYJATKU], zdarzenia: [zgoda(ZGODA_WYJATKU)], galaz }));
      expect(wynik.ok, galaz).toBe(false);
      expect(wymogi(wynik)).toMatch(/wyjątków od filtra nie ma/);
    }
  });

  it('wyjątek bez powodu w karcie nie przechodzi', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1], opis: KARTA_R1, etykiety: [ZGODA_WYJATKU], zdarzenia: [zgoda(ZGODA_WYJATKU)] }));
    expect(wymogi(wynik)).toMatch(/wyjątek bez uzasadnienia/);
  });

  it('refaktor bez zmiany zachowania nie wymaga nowego testu, ale zostawia uwagę', () => {
    const karta = KARTA_R1.replace('Rodzaj: naprawa', 'Rodzaj: refaktor bez zmiany zachowania');
    const wynik = ocenPR(dane({ pliki: [zmianaR1], opis: karta }));
    expect(wynik.ok).toBe(true);
    expect(wynik.uwagi.join('\n')).toMatch(/Refaktor bez nowych testów/);
  });

  it('nowy komentarz filtr-wyjatek wymaga zgody', () => {
    const plik: Plik = { plik: 'lib/podatki/ryczalt.ts', status: 'modified', patch: patch('// filtr-wyjatek: zaokrąglenie z bazy') };
    const wynik = ocenPR(dane({ pliki: [plik, testR1], opis: KARTA_R1 }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toContain(ZGODA_WYJATKU);
  });
});

describe('zmiany chronione', () => {
  it('maszyneria filtra wymaga zgoda:zmiana-filtra', () => {
    for (const plik of ['.github/workflows/ci.yml', 'scripts/filtr/mapa.mjs', '.githooks/pre-push', '.claude/settings.json', 'filtr/zgody.json']) {
      const wynik = ocenPR(dane({ pliki: [{ plik, status: 'modified', patch: patch('x') }] }));
      expect(wynik.wymaganeZgody.map((z) => z.etykieta), plik).toEqual([ZGODA_FILTRA]);
    }
  });

  it('przeniesienie pliku maszynerii poza jej katalog też wymaga zgody', () => {
    const wynik = ocenPR(dane({ pliki: [{ plik: 'docs/stary-straz.mjs', status: 'renamed', poprzedni: 'scripts/filtr/straz.mjs' }] }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toContain(ZGODA_FILTRA);
  });

  it('wiedza prawna wymaga zgoda:wiedza-prawna i źródła w karcie', () => {
    const plik: Plik = { plik: 'lib/ksiegowosc/parametry/2027.ts', status: 'added', patch: patch('export const x = 1;') };
    const bezZrodla = ocenPR(dane({ pliki: [plik, testR1], opis: KARTA_R1, etykiety: [ZGODA_WIEDZY], zdarzenia: [zgoda(ZGODA_WIEDZY)] }));
    expect(wymogi(bezZrodla)).toMatch(/zmiana wiedzy bez źródła/);
    const karta = KARTA_R1.replace('albo n/d: n/d', 'albo n/d: Dz.U. 2026 poz. 1213');
    const zeZrodlem = ocenPR(dane({ pliki: [plik, testR1], opis: karta, etykiety: [ZGODA_WIEDZY], zdarzenia: [zgoda(ZGODA_WIEDZY)], galaz: 'wzorce/d36' }));
    expect(zeZrodlem.ok).toBe(true);
  });

  it('B2: zgoda:wiedza-prawna liczy się tylko na gałęzi wzorce/*', () => {
    const plik: Plik = { plik: 'lib/ksiegowosc/parametry/2027.ts', status: 'added', patch: patch('export const x = 1;') };
    const karta = KARTA_R1.replace('albo n/d: n/d', 'albo n/d: Dz.U. 2026 poz. 1213');
    for (const galaz of ['ustawienia/test', 'claude/filtr-d36', 'agent/nocny-1', 'wzorce', undefined]) {
      const wynik = ocenPR(dane({ pliki: [plik, testR1], opis: karta, etykiety: [ZGODA_WIEDZY], zdarzenia: [zgoda(ZGODA_WIEDZY)], galaz }));
      expect(wynik.ok, String(galaz)).toBe(false);
      expect(wymogi(wynik)).toMatch(/tylko na gałęzi wzorce\//);
    }
  });

  it('B2: gałąź z forka się nie liczy, nawet nazwana ustawienia/*', () => {
    const repo = 'FaktWay/FaktWay';
    expect(galazPR({ head: { ref: 'ustawienia/b2', repo: { full_name: repo } } }, repo)).toBe('ustawienia/b2');
    expect(galazPR({ head: { ref: 'ustawienia/b2', repo: { full_name: 'obcy/FaktWay' } } }, repo)).toBeUndefined();
    expect(galazPR({ head: { ref: 'wzorce/x', repo: null } }, repo)).toBeUndefined();
    expect(galazPR({}, repo)).toBeUndefined();
  });

  it('B2: zgoda:zmiana-filtra liczy się tylko na gałęzi ustawienia/*', () => {
    const plik: Plik = { plik: 'scripts/filtr/mapa.mjs', status: 'modified', patch: patch('x') };
    for (const galaz of ['claude/hamulce', 'codex/x', 'agent/nocny-1', 'renovate/actions', 'wzorce/x', 'ustawienia', undefined]) {
      const wynik = ocenPR(dane({ pliki: [plik], etykiety: [ZGODA_FILTRA], zdarzenia: [zgoda(ZGODA_FILTRA)], galaz }));
      expect(wynik.ok, String(galaz)).toBe(false);
      expect(wymogi(wynik)).toMatch(/tylko na gałęzi ustawienia\//);
    }
    expect(ocenPR(dane({ pliki: [plik], etykiety: [ZGODA_FILTRA], zdarzenia: [zgoda(ZGODA_FILTRA)], galaz: 'ustawienia/b2' })).ok).toBe(true);
  });

  it('dopisanie testu filtra jest wolne, zmiana albo usunięcie linii wymaga zgody', () => {
    const nowy: Plik = { plik: 'tests/filtr/nowy.test.ts', status: 'added', patch: patch('it("a", () => {});') };
    expect(ocenPR(dane({ pliki: [nowy] })).wymaganeZgody).toEqual([]);
    const zmieniony: Plik = { plik: 'tests/filtr/mapa.test.ts', status: 'modified', patch: '@@ -1 +1 @@\n-expect(a).toBe(1);\n+expect(a).toBe(2);' };
    expect(ocenPR(dane({ pliki: [zmieniony] })).wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
    const usuniety: Plik = { plik: 'tests/filtr/mapa.test.ts', status: 'removed', patch: '' };
    expect(ocenPR(dane({ pliki: [usuniety] })).wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
  });

  it('wzrost zapadki wymaga zgody, spadek nie', () => {
    const wzrost = ocenPR(dane({ zapadkaMain: { naruszenia: { 'roundToCents': 5 } }, zapadkaPR: { naruszenia: { 'roundToCents': 6 } } }));
    expect(wzrost.wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
    const spadek = ocenPR(dane({ zapadkaMain: { naruszenia: { 'roundToCents': 5 } }, zapadkaPR: { naruszenia: { 'roundToCents': 4 } } }));
    expect(spadek.wymaganeZgody).toEqual([]);
  });
});

describe('etykiety zgody', () => {
  const kontekst = (zdarzenia: Zdarzenie[], obecne = [ZGODA_FILTRA]) => ({ obecne, zdarzenia, osoby: [BARTOSZ], ostatniPush: PUSH, galaz: 'ustawienia/test' });

  it('ważna: Bartosz, po ostatnim pushu', () => {
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([zgoda(ZGODA_FILTRA)]))).toMatchObject({ wazna: true, kto: BARTOSZ });
  });

  it('nieważna: inna osoba (także agent na koncie z dostępem)', () => {
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([zgoda(ZGODA_FILTRA, 'masloigor')]))).toMatchObject({ wazna: false });
  });

  it('nieważna: nadana przed ostatnim pushem', () => {
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([zgoda(ZGODA_FILTRA, BARTOSZ, PRZED_PUSHEM)]))).toMatchObject({
      wazna: false,
      powod: 'etykieta sprzed ostatniego pushu',
    });
  });

  it('nieważna: brak etykiety albo brak zdarzenia nadania', () => {
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([], []))).toMatchObject({ wazna: false, powod: 'brak etykiety' });
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([]))).toMatchObject({ wazna: false });
  });

  it('liczy się ostatnie nadanie: najpierw ktoś inny, potem Bartosz', () => {
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([zgoda(ZGODA_FILTRA, 'ktos'), zgoda(ZGODA_FILTRA)]))).toMatchObject({ wazna: true });
    expect(etykietaWazna(ZGODA_FILTRA, kontekst([zgoda(ZGODA_FILTRA), zgoda(ZGODA_FILTRA, 'ktos')]))).toMatchObject({ wazna: false });
  });

  it('zmiana maszynerii z ważną etykietą przechodzi', () => {
    const wynik = ocenPR(
      dane({ pliki: [{ plik: 'scripts/filtr/mapa.mjs', status: 'modified', patch: patch('x') }], etykiety: [ZGODA_FILTRA], zdarzenia: [zgoda(ZGODA_FILTRA)] }),
    );
    expect(wynik.ok).toBe(true);
  });
});

describe('części pomocnicze', () => {
  it('karta: etykieta z dwukropkiem, linie kontynuacji, komentarze HTML', () => {
    const karta = czytajKarte(
      `## Karta zmiany prawnej (filtr)\n<!-- - Rodzaj: naprawa -->\n- Brak danych: komunikat dla klienta i ścieżka operatora: komunikat A\n  i runbook B\n- Rodzaj: nowa funkcja\n## Dalej`,
    );
    expect(karta).toEqual({ 'brak-danych': 'komunikat A i runbook B', rodzaj: 'nowa funkcja' });
    expect(czytajKarte('## Zmiana\n- Rodzaj: naprawa')).toBeNull();
    expect(czytajKarte('')).toBeNull();
  });

  it('linie patcha, pliki testów w polu, id przepisów, wzrost zapadki', () => {
    expect(liniePatcha('@@ -1,2 +1,2 @@\n-stara\n+nowa\n bez zmian')).toEqual({ dodane: ['nowa'], usuniete: ['stara'] });
    expect(plikiTestowWPolu('`tests/unit/a.test.ts` i lib/xml/b.test.ts, oraz tests/fixtures/x.json')).toEqual([
      'tests/unit/a.test.ts',
      'lib/xml/b.test.ts',
      'tests/fixtures/x.json',
    ]);
    expect([...idPrzepisow({ przepisy: [{ id: 'RP-A-1', podrzedne: [{ id: 'RP-B-2' }] }, { id: 'zle' }] })]).toEqual(['RP-A-1', 'RP-B-2']);
    expect(wzrostZapadki({ a: 1 }, { a: 1, b: 0 })).toEqual(['b: brak → 0']);
  });

  it('raport podaje wymóg, co zrobić, kto daje wyjątek i tabelę plików', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1] }));
    const tekst = raport(wynik);
    expect(tekst).toMatch(/\[FILTR R1\] PR R1 bez karty zmiany prawnej/);
    expect(tekst).toMatch(/Co zrobić:/);
    expect(tekst).toMatch(/Wyjątek:/);
    expect(tekst).toMatch(/\| `lib\/podatki\/ryczalt\.ts` \| silniki \| R1 \|/);
  });
});

describe('poprawki po przeglądzie (drugi czytelnik F2)', () => {
  it('fixture w tests/ nie jest testem dla kodu R1', () => {
    const fixture: Plik = { plik: 'tests/fixtures/ryczalt.json', status: 'modified', patch: patch('{}') };
    expect(ocenPR(dane({ pliki: [zmianaR1, fixture], opis: KARTA_R1 })).wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_WYJATKU]);
  });

  it('karta z kilkoma poziomami bierze najwyższy', () => {
    expect(ocenPR(dane({ pliki: [zmianaR1, testR1], opis: KARTA_R1.replace('R1, silniki', 'R3 i R1, silniki') })).ok).toBe(true);
  });
});

describe('komentarze HTML w opisie (CodeQL F2)', () => {
  it('usuwa komentarze także zagnieżdżone i niezamknięte', async () => {
    const { bezKomentarzyHtml } = await import('@/scripts/filtr/straz.mjs');
    expect(bezKomentarzyHtml('a<!-- x -->b<!-- y -->c')).toBe('abc');
    expect(bezKomentarzyHtml('a<!--<!-- x -->-->b')).toBe('a-->b');
    expect(bezKomentarzyHtml('a<!-- bez końca')).toBe('a');
    expect(bezKomentarzyHtml('bez komentarzy')).toBe('bez komentarzy');
  });
});

describe('R1 w obszarze bez reguły w rejestrze', () => {
  // Rejestr (`filtr/przepisy/`) ma reguły tylko dla części obszarów R1. Karta
  // w obszarze bez żadnej reguły nie ma czego przytoczyć, więc uczciwy „brak
  // reguły w rejestrze” przechodzi, a obcy identyfikator nie jest wymuszany.
  const kartaBezReguly = KARTA_R1.replace('RP-ZAOKR-01', 'brak reguły w rejestrze dla obszaru silniki, zmiana nie liczy kwot');
  const pokryte = (...obszary: string[]) => ({ obszaryPrzepisow: new Set(obszary) });

  it('obszar bez reguł: uzasadniony brak reguły przechodzi', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']), ...pokryte('parametry') }));
    expect(wymogi(wynik)).not.toMatch(/R1 bez id reguły/);
    expect(wynik.ok).toBe(true);
  });

  it('obszar z regułą w rejestrze: nadal trzeba wskazać id', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']), ...pokryte('silniki') }));
    expect(wymogi(wynik)).toMatch(/R1 bez id reguły z rejestru/);
  });

  it('samo „brak” bez słowa o regule nie wystarcza', () => {
    const karta = KARTA_R1.replace('RP-ZAOKR-01', 'brak, bo tak');
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: karta, przepisy: new Set(['RP-PIT-01']), ...pokryte('parametry') }));
    expect(wymogi(wynik)).toMatch(/R1 bez id reguły z rejestru/);
  });

  it('obszary mieszane: skoro jeden ma regułę, id nadal obowiązuje', () => {
    const m = mapa();
    m.obszary.push({ id: 'platnosci', poziom: 'R1', opis: 'Płatności.', sciezki: ['lib/platnosci/**'] });
    const platnosci: Plik = { plik: 'lib/platnosci/a.ts', status: 'modified', patch: patch('const y = 2;') };
    const wynik = ocenPR(
      dane({ mapaMain: m, mapaPR: m, pliki: [zmianaR1, platnosci, testR1], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']), ...pokryte('silniki') }),
    );
    expect(wymogi(wynik)).toMatch(/R1 bez id reguły z rejestru/);
  });

  it('obszary bez reguł, ale PR ma też obszar z regułą w innym pliku: id nadal obowiązuje', () => {
    const wynik = ocenPR(
      dane({ pliki: [zmianaR1, testR1, { plik: 'lib/ksiegowosc/parametry/x.ts', status: 'modified', patch: patch('const z = 3;') }], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']), ...pokryte('parametry') }),
    );
    expect(wymogi(wynik)).toMatch(/R1 bez id reguły z rejestru/);
  });

  it('bez informacji o obszarach reguł straż działa jak dotąd', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']) }));
    expect(wymogi(wynik)).toMatch(/R1 bez id reguły z rejestru/);
  });

  it('pusty zbiór obszarów z rejestru to brak danych, nie „każdy obszar bez reguły”', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']), ...pokryte() }));
    expect(wymogi(wynik)).toMatch(/R1 bez id reguły z rejestru/);
  });

  it('plik w obszarze R1 i R2: reguła obszaru R2 nie zmusza do id (liczą się tylko obszary R1)', () => {
    // Jak `lib/support/retention.ts`: `retencja` (R1, bez reguły) i `tresci` (R2, z regułą).
    const m = mapa();
    m.obszary.push({ id: 'retencja', poziom: 'R1', opis: 'Retencja danych fakturowych.', sciezki: ['lib/retencja/**'] });
    m.obszary.push({ id: 'tresci', poziom: 'R2', opis: 'Treści dla klienta w ekranach.', sciezki: ['lib/retencja/teksty/**'] });
    const plik: Plik = { plik: 'lib/retencja/teksty/a.ts', status: 'modified', patch: patch('const t = 1;') };
    const karta = KARTA_R1.replace('R1, silniki', 'R1, retencja, tresci').replace('RP-ZAOKR-01', 'brak reguły w rejestrze dla obszaru retencja');
    const wynik = ocenPR(dane({ mapaMain: m, mapaPR: m, pliki: [plik, testR1], opis: karta, przepisy: new Set(['RP-PIT-01']), ...pokryte('tresci') }));
    expect(wymogi(wynik)).not.toMatch(/R1 bez id reguły/);
  });

  it('komunikat nazywa obszary R1, które mają regułę', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaR1, testR1], opis: kartaBezReguly, przepisy: new Set(['RP-PIT-01']), ...pokryte('silniki') }));
    const blad = wynik.bledy.find((b) => /R1 bez id reguły/.test(b.wymog));
    expect(blad?.coZrobic).toMatch(/Obszary R1 z regułą w rejestrze: silniki/);
  });
});

describe('obszaryPrzepisow', () => {
  it('zbiera obszary tylko z przepisów z id RP-…', () => {
    const json = { przepisy: [{ id: 'RP-A-01', obszary: ['x.a', 'x.b'] }, { id: 'nie-regula', obszary: ['x.c'] }, { id: 'RP-B-01' }] };
    expect([...obszaryPrzepisow(json)].sort()).toEqual(['x.a', 'x.b']);
  });

  it('prawdziwy rejestr: kpir ma regułę, obszar spoza mapy nie', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const obszary = new Set<string>();
    for (const plik of readdirSync('filtr/przepisy').filter((p) => p.endsWith('.json'))) {
      obszaryPrzepisow(JSON.parse(readFileSync(`filtr/przepisy/${plik}`, 'utf8')), obszary);
    }
    expect(obszary.has('ksiegowosc.kpir')).toBe(true);
    expect(obszary.has('obszar-spoza-mapy')).toBe(false);
  });
});

describe('mapa i zapadka PR liczone względem punktu rozejścia z main (przegląd #786)', () => {
  // main poszedł dalej: dopisał obszar, którego mapa z głowy PR jeszcze nie ma.
  const mapaMainNowsza = () => {
    const m = mapa();
    m.obszary.push({ id: 'nowe', poziom: 'R1', opis: 'Obszar dopisany w main po rozejściu.', sciezki: ['lib/nowe/**'] });
    return m;
  };
  // PR dopisuje własny obszar do mapy z punktu rozejścia.
  const mapaPRzWlasnymObszarem = () => {
    const m = mapa();
    m.obszary.push({ id: 'pr', poziom: 'R1', opis: 'Obszar z PR.', sciezki: ['lib/pr/**'] });
    return m;
  };
  const zmianaMapy: Plik = { plik: 'filtr/mapa-ryzyka.json', status: 'modified', patch: patch('{}') };
  const repo = ['lib/podatki/ryczalt.ts', 'tests/unit/ryczalt.test.ts', 'lib/pulpit/a.ts', 'lib/nowe/a.ts'];

  it('wpisy dopisane w main po rozejściu nie są osłabieniem mapy z PR', () => {
    const wynik = ocenPR(
      dane({ pliki: [zmianaMapy], mapaMain: mapaMainNowsza(), mapaBazyPR: mapa(), mapaPR: mapaPRzWlasnymObszarem(), plikiRepo: repo }),
    );
    expect(wynik.wymaganeZgody).toEqual([]);
  });

  it('osłabienie zrobione w PR względem punktu rozejścia nadal wymaga zgody', () => {
    const bezSilnikow = mapa();
    bezSilnikow.obszary = bezSilnikow.obszary.filter((o) => o.id !== 'silniki');
    const wynik = ocenPR(dane({ pliki: [zmianaMapy], mapaMain: mapaMainNowsza(), mapaBazyPR: mapa(), mapaPR: bezSilnikow, plikiRepo: repo }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
  });

  it('bez punktu rozejścia porównanie zostaje względem main (jak dotąd, ostrzej)', () => {
    const wynik = ocenPR(dane({ pliki: [zmianaMapy], mapaMain: mapaMainNowsza(), mapaPR: mapaPRzWlasnymObszarem(), plikiRepo: repo }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
  });

  it('zapadka: spadek w main po rozejściu nie jest wzrostem w PR, własny wzrost PR jest', () => {
    const bezZmiany = ocenPR(
      dane({ zapadkaMain: { naruszenia: { roundToCents: 4 } }, zapadkaBazyPR: { naruszenia: { roundToCents: 5 } }, zapadkaPR: { naruszenia: { roundToCents: 5 } } }),
    );
    expect(bezZmiany.wymaganeZgody).toEqual([]);
    const wzrost = ocenPR(
      dane({ zapadkaMain: { naruszenia: { roundToCents: 4 } }, zapadkaBazyPR: { naruszenia: { roundToCents: 5 } }, zapadkaPR: { naruszenia: { roundToCents: 6 } } }),
    );
    expect(wzrost.wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
  });
});

describe('mapa z punktu rozejścia w starszym układzie', () => {
  it('nieczytelna mapa bazy PR: porównanie wraca do main, a nie wywraca straży', () => {
    const zmianaMapy: Plik = { plik: 'filtr/mapa-ryzyka.json', status: 'modified', patch: patch('{}') };
    const bezSilnikow = mapa();
    bezSilnikow.obszary = bezSilnikow.obszary.filter((o) => o.id !== 'silniki');
    const zepsuta = { wersja: 0, obszary: null } as unknown as ReturnType<typeof mapa>;
    const wynik = ocenPR(dane({ pliki: [zmianaMapy], mapaBazyPR: zepsuta, mapaPR: bezSilnikow }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toEqual([ZGODA_FILTRA]);
  });
});

// B2 etapu 0, ostatnia część: zgodę wiedzy zastępuje wymagana kontrola „Wpis księgowej AI”
// (scripts/ci/wpis-ksiegowej.mjs), ale tylko na gałęzi wzorce/* i tylko gdy ruleset main
// naprawdę jej wymaga. Odczyt rulesetu nieudany: lista pusta, etykieta dalej potrzebna.
describe('B2: wpis księgowej AI zamiast etykiety wiedzy', () => {
  const parametry: Plik = { plik: 'lib/ksiegowosc/parametry/2027.ts', status: 'added', patch: patch('export const x = 1;') };
  const zeZrodlem = KARTA_R1.replace('albo n/d: n/d', 'albo n/d: R-0007 v2, ksiegowa 0123abc');

  it('wzorce/* z wymaganą kontrolą wpisu: bez etykiety wiedzy', () => {
    const wynik = ocenPR(dane({ pliki: [parametry, testR1], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
    expect(wymogi(wynik)).toBe('');
    expect(wynik.ok).toBe(true);
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).not.toContain(ZGODA_WIEDZY);
  });

  it('bez kontroli wpisu w rulesecie etykieta wiedzy dalej potrzebna', () => {
    for (const wymaganeKontrole of [[], ['Filtr: straż'], undefined]) {
      const wynik = ocenPR(dane({ pliki: [parametry, testR1], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole, bazaPR: 'main' }));
      expect(wynik.ok, JSON.stringify(wymaganeKontrole)).toBe(false);
      expect(wymogi(wynik)).toMatch(/potrzebna etykieta zgoda:wiedza-prawna/);
    }
  });

  it('kontrola wpisu nie zwalnia gałęzi spoza wzorce/*', () => {
    for (const galaz of ['claude/x', 'ustawienia/x', 'agent/nocny-1', 'wzorce', 'wzorce/', undefined]) {
      const wynik = ocenPR(dane({ pliki: [parametry, testR1], opis: zeZrodlem, galaz, wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
      expect(wynik.ok, String(galaz)).toBe(false);
      expect(wymogi(wynik)).toMatch(/zgoda:wiedza-prawna/);
    }
  });

  it('kontrola wpisu nie zwalnia ze źródła w karcie', () => {
    const wynik = ocenPR(dane({ pliki: [parametry, testR1], opis: KARTA_R1, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
    expect(wymogi(wynik)).toMatch(/zmiana wiedzy bez źródła/);
  });

  it('kontrola wpisu nie zwalnia z zgody na maszynerię', () => {
    const maszyneria: Plik = { plik: 'scripts/filtr/straz.mjs', status: 'modified', patch: patch('// x') };
    const wynik = ocenPR(dane({ pliki: [parametry, testR1, maszyneria], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toContain(ZGODA_FILTRA);
    expect(wynik.ok).toBe(false);
  });

  it('zmieniony złoty plik testu (wiedza) idzie zgodą wiedzy, nie zgodą maszynerii', () => {
    const zloty: Plik = { plik: 'tests/filtr/zlote-pliki/jpk-v7m3.xml', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-<a>1</a>\n+<a>2</a>' };
    const wynik = ocenPR(dane({ pliki: [zloty], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).not.toContain(ZGODA_FILTRA);
    const zwykly: Plik = { plik: 'tests/filtr/straz.test.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-a\n+b' };
    expect(ocenPR(dane({ pliki: [zwykly], galaz: 'wzorce/r-0007' })).wymaganeZgody.map((z) => z.etykieta)).toContain(ZGODA_FILTRA);
  });

  it('kontrole z odpowiedzi API reguł gałęzi: tylko required_status_checks', () => {
    const odpowiedz = [
      { type: 'pull_request', parameters: {} },
      {
        type: 'required_status_checks',
        parameters: {
          required_status_checks: [
            { context: 'Filtr: straż', integration_id: GITHUB_ACTIONS_APP },
            { context: KONTROLA_WPISU, integration_id: GITHUB_ACTIONS_APP },
            { context: 'Bez przypięcia' },
            { context: 'Inna aplikacja', integration_id: 1 },
          ],
        },
      },
    ];
    expect(kontroleZRegul(odpowiedz)).toEqual(['Filtr: straż', KONTROLA_WPISU]);
    expect(kontroleZRegul(null)).toEqual([]);
    expect(kontroleZRegul({ message: 'Not Found' })).toEqual([]);
  });

  it('kontrola wpisu liczy się tylko dla PR do main', () => {
    for (const bazaPR of ['stos/x', undefined]) {
      const wynik = ocenPR(dane({ pliki: [parametry, testR1], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR }));
      expect(wynik.ok, String(bazaPR)).toBe(false);
      expect(wymogi(wynik)).toMatch(/zgoda:wiedza-prawna/);
    }
  });

  it('nieudany odczyt rulesetu: etykieta wiedzy potrzebna i uwaga w raporcie', () => {
    const wynik = ocenPR(dane({ pliki: [parametry, testR1], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [], regulyNieznane: true, bazaPR: 'main' }));
    expect(wynik.ok).toBe(false);
    expect(wynik.uwagi.join('\n')).toMatch(/Nie udało się odczytać rulesetu main/);
  });

  it('złoty plik poza wzorce/* dalej wymaga zgody wiedzy; usunięcie na wzorce/* idzie wpisem', () => {
    const zloty: Plik = { plik: 'tests/filtr/zlote-pliki/jpk-v7m3.xml', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-<a>1</a>\n+<a>2</a>' };
    const naClaude = ocenPR(dane({ pliki: [zloty], opis: zeZrodlem, galaz: 'claude/x', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
    expect(naClaude.ok).toBe(false);
    expect(naClaude.wymaganeZgody.map((z) => z.etykieta)).toContain(ZGODA_WIEDZY);
    const usuniety: Plik = { plik: 'tests/filtr/zlote-pliki/jpk-v7m3.xml', status: 'removed', patch: '@@ -1,1 +0,0 @@\n-<a>1</a>' };
    const wynik = ocenPR(dane({ pliki: [usuniety], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
    expect(wynik.wymaganeZgody.map((z) => z.etykieta)).toEqual([]);
  });

  it('przeniesienie między wiedzą a resztą tests/filtr/ i kod złotych testów dalej wymaga zgody filtra', () => {
    const naZewnatrz: Plik = { plik: 'tests/filtr/inne/a.xml', poprzedni: 'tests/filtr/zlote-pliki/a.xml', status: 'renamed' };
    const doWiedzy: Plik = { plik: 'tests/filtr/wyrocznia/x.test.ts', poprzedni: 'tests/filtr/straz.test.ts', status: 'renamed' };
    const kodZlotego: Plik = { plik: 'tests/filtr/zlote-pliki/fa3.test.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-expect(a).toBe(1);\n+expect(a).toBe(2);' };
    const pomocnikWyroczni: Plik = { plik: 'tests/filtr/wyrocznia/pomocnik.ts', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;' };
    const opisWyroczni: Plik = { plik: 'tests/filtr/wyrocznia/SPEC-pit.md', status: 'modified', patch: '@@ -1,1 +1,1 @@\n-a\n+b' };
    for (const p of [naZewnatrz, doWiedzy, kodZlotego, pomocnikWyroczni, opisWyroczni]) {
      const wynik = ocenPR(dane({ pliki: [p], opis: zeZrodlem, galaz: 'wzorce/r-0007', wymaganeKontrole: [KONTROLA_WPISU], bazaPR: 'main' }));
      expect(wynik.wymaganeZgody.map((z) => z.etykieta), p.plik).toContain(ZGODA_FILTRA);
    }
  });
});
