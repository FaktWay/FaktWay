import { render } from '@react-email/render';
import { describe, expect, it } from 'vitest';

import TerminRozliczenia from '@/lib/email/templates/TerminRozliczenia';
import { terminDla } from '@/lib/ksiegowosc/kalendarz';
import type { WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { grupyFormy, niezaplacone, terminyNaDzis, trescTerminu, trescWyliczenia } from '@/lib/ksiegowosc/przypomnienia';
import type { PozycjaZeSkrotem, Rozliczenie } from '@/lib/ksiegowosc/ten-miesiac-dane';

/**
 * Przypomnienia modułu księgowości (plan księgowości JDG, K5, sekcja 9):
 * kiedy (5 i 1 dzień przed terminem z kalendarza K1), o czym (rozliczenia
 * bez oznaczonej zapłaty) i jakim tekstem (D8: bez trybu rozkazującego).
 */

const PROFIL: WersjaProfilu = {
  id: 'p1',
  validFrom: '2026-01-01',
  forma: 'ryczalt',
  stawkaDomyslna: 1200,
  zusEtap: 'pelny',
  zusOd: null,
  chorobowe: true,
  nrsZus: null,
  najem: false,
  inneOsoby: 'nie', wylaczenieUlg: 'nie',
};

const wersja = (rodzaj: Rozliczenie['rodzaj'], kwotaGr: number, z: Partial<Rozliczenie> = {}): Rozliczenie => ({
  id: `${rodzaj}-${z.wersja ?? 1}`,
  miesiac: '2026-10',
  rodzaj,
  wersja: 1,
  kwotaGr,
  termin: '2026-11-20',
  status: 'zatwierdzone',
  wejsciaHash: 'a'.repeat(64),
  zatwierdzoneO: '2026-11-02T10:00:00Z',
  zaplaconeO: null,
  spoleczneBezFpGr: 0,
  reczna: false,
  ...z,
});
const szkic = (rodzaj: PozycjaZeSkrotem['rodzaj'], kwotaGr: number): PozycjaZeSkrotem => ({
  ok: true,
  rodzaj,
  kwotaGr,
  termin: null,
  wejscia: {},
  wejsciaHash: 'b'.repeat(64),
});

// Z-099: miesiąc bez żadnej kwoty (`pozycje: null`) to zwykłe przypomnienie klienta, zanim sekcje dostaną podpis.
describe('składki społeczne przy pytaniach z ustawień, gdy miesiąc nie ma żadnej kwoty', () => {
  const rodzaje = (z: Partial<WersjaProfilu>) =>
    niezaplacone({ grupy: ['zus'], rozliczenia: [], pozycje: null, profil: { ...PROFIL, zusOd: '2026-09-01', ...z } });
  const OBIE = [{ rodzaj: 'zus_spoleczne', kwotaGr: null }, { rodzaj: 'zdrowotna', kwotaGr: null }];

  it.each(['ulga_na_start', 'etat_obok'] as const)('etap %s: przy innych osobach w ZUS i bez odpowiedzi składki społeczne są w przypomnieniu', (zusEtap) => {
    for (const inneOsoby of ['tak', 'nie_wiem', null] as const) expect(rodzaje({ zusEtap, inneOsoby, wylaczenieUlg: 'nie' }), String(inneOsoby)).toEqual(OBIE);
  });

  it('wyłączenie ulgi: przy uldze na start przypomnienie o składkach, przy etacie obok nie', () => {
    expect(rodzaje({ zusEtap: 'ulga_na_start', inneOsoby: 'nie', wylaczenieUlg: 'tak' })).toEqual(OBIE);
    expect(rodzaje({ zusEtap: 'etat_obok', inneOsoby: 'nie', wylaczenieUlg: null })).toEqual([OBIE[1]]);
  });

  it('odpowiedzi „nie”: dalej bez składek społecznych', () => {
    for (const zusEtap of ['ulga_na_start', 'etat_obok'] as const) expect(rodzaje({ zusEtap, inneOsoby: 'nie', wylaczenieUlg: 'nie' })).toEqual([OBIE[1]]);
  });
});

describe('kiedy przypominać', () => {
  it('termin 20.11.2026 za październik: 5 dni wcześniej (15.11) i dzień wcześniej (19.11), podatek i ZUS w jednym przypomnieniu', () => {
    // Od K7 także grupa zaliczki PIT (ten sam dzień); o firmie decyduje jej forma (`grupyFormy`).
    expect(terminyNaDzis('2026-11-15').map((t) => [t.miesiac, t.grupy, t.dni, t.etap])).toEqual([['2026-10', ['ryczalt', 'pit', 'zus'], 5, 'termin-5:2026-11-20']]);
    expect(terminyNaDzis('2026-11-19').map((t) => [t.grupy, t.dni])).toEqual([[['ryczalt', 'pit', 'zus'], 1]]);
    expect(grupyFormy(['ryczalt', 'pit', 'zus'], 'ryczalt')).toEqual(['ryczalt', 'zus']);
    expect(grupyFormy(['ryczalt', 'pit', 'zus'], 'liniowy')).toEqual(['pit', 'zus']);
    // VAT (K7.1) nie zależy od formy; firmę zwolnioną z VAT pomija zadanie.
    expect(grupyFormy(['vat'], 'ryczalt')).toEqual(['vat']);
    expect(terminyNaDzis('2026-11-16')).toEqual([]);
  });

  it('VAT (K7.1): termin 25.11.2026 za październik osobno, 5 dni wcześniej (20.11) i dzień wcześniej (24.11)', () => {
    expect(terminyNaDzis('2026-11-20').map((t) => [t.miesiac, t.grupy, t.dni, t.etap])).toEqual([['2026-10', ['vat'], 5, 'termin-5:2026-11-25']]);
    expect(terminyNaDzis('2026-11-24').map((t) => [t.grupy, t.dni, t.etap])).toEqual([[['vat'], 1, 'termin-1:2026-11-25']]);
  });

  it('termin przesunięty z soboty 20.02.2027 na poniedziałek 22.02.2027 liczy się od dnia faktycznego', () => {
    const t = terminyNaDzis('2027-02-17');
    expect(t.map((x) => [x.miesiac, x.etap, x.termin.przesuniety])).toEqual([['2027-01', 'termin-5:2027-02-22', true]]);
    expect(terminyNaDzis('2027-02-15')).toEqual([]);
  });

  it('grudzień: termin w styczniu następnego roku', () => {
    expect(terminyNaDzis('2027-01-19').map((x) => [x.miesiac, x.etap])).toEqual([['2026-12', 'termin-1:2027-01-20']]);
  });
});

describe('o czym przypominać', () => {
  // D31 (FZ-030): `pozycje: null` to miesiąc, który się nie liczy, i daje przypomnienie bez kwoty. Testy wersji K5
  // dostają więc domyślnie policzony szkic zgodny ze skrótem najnowszej wersji (kwota z wersji, jak w runnerze przy
  // policzonym miesiącu); `null` podany wprost to miesiąc bez kwot.
  const zgodnySzkic = (rozliczenia: Rozliczenie[]): PozycjaZeSkrotem[] | null => {
    const ostatnia = rozliczenia.filter((r) => r.rodzaj === 'ryczalt').sort((x, y) => y.wersja - x.wersja)[0];
    return ostatnia ? [{ ...szkic('ryczalt', ostatnia.kwotaGr), wejsciaHash: ostatnia.wejsciaHash } as PozycjaZeSkrotem] : null;
  };
  const ryczalt = (rozliczenia: Rozliczenie[], pozycje?: PozycjaZeSkrotem[] | null) =>
    niezaplacone({ grupy: ['ryczalt'], rozliczenia, pozycje: pozycje === undefined ? zgodnySzkic(rozliczenia) : pozycje, profil: PROFIL });

  it('zatwierdzone bez zapłaty: kwota wersji; zapłacone: nic', () => {
    expect(ryczalt([wersja('ryczalt', 153_600)])).toEqual([{ rodzaj: 'ryczalt', kwotaGr: 153_600 }]);
    expect(ryczalt([wersja('ryczalt', 153_600, { status: 'zaplacone', zaplaconeO: '2026-11-05' })])).toEqual([]);
  });

  it('nowa wersja po zapłaconej poprzedniej: tylko dopłata', () => {
    const rozliczenia = [
      wersja('ryczalt', 150_000, { status: 'zaplacone', zaplaconeO: '2026-11-05' }),
      wersja('ryczalt', 155_600, { id: 'ryczalt-2', wersja: 2 }),
    ];
    expect(ryczalt(rozliczenia)).toEqual([{ rodzaj: 'ryczalt', kwotaGr: 5_600 }]);
  });

  it('bez zatwierdzenia: kwota ze szkicu, a bez szkicu (parametry czekają, D7) samo przypomnienie bez kwoty', () => {
    expect(ryczalt([], [szkic('ryczalt', 153_600)])).toEqual([{ rodzaj: 'ryczalt', kwotaGr: 153_600 }]);
    expect(ryczalt([], null)).toEqual([{ rodzaj: 'ryczalt', kwotaGr: null }]);
  });

  it('ZUS: ulga na start i etat obok bez składek społecznych; kwota zero bez przypomnienia', () => {
    const pozycje = [szkic('zus_spoleczne', 0), szkic('zdrowotna', 49_835)];
    expect(niezaplacone({ grupy: ['zus'], rozliczenia: [], pozycje, profil: { ...PROFIL, zusEtap: 'ulga_na_start', zusOd: '2026-01-01' } })).toEqual([
      { rodzaj: 'zdrowotna', kwotaGr: 49_835 },
    ]);
    expect(niezaplacone({ grupy: ['zus'], rozliczenia: [], pozycje, profil: PROFIL })).toEqual([{ rodzaj: 'zdrowotna', kwotaGr: 49_835 }]);
  });

  it('Z-071, Z-113: o składkach społecznych po uldze mówi silnik, w miesiącu bez pozycji i z brakiem przy pozycji; policzone 0 zł milczy', () => {
    const w = { grupy: ['zus'] as const, rozliczenia: [], profil: { ...PROFIL, zusEtap: 'ulga_na_start' as const, zusOd: '2026-01-01' } };
    const zdrowotna = { rodzaj: 'zdrowotna', kwotaGr: null };
    expect(niezaplacone({ ...w, pozycje: null, brakSkladekSpolecznych: true })).toEqual([{ rodzaj: 'zus_spoleczne', kwotaGr: null }, zdrowotna]);
    expect(niezaplacone({ ...w, pozycje: null, brakSkladekSpolecznych: false })).toEqual([zdrowotna]);
    const pozycje = [szkic('zus_spoleczne', 0), szkic('zdrowotna', 49_835)];
    expect(niezaplacone({ ...w, pozycje, brakSkladekSpolecznych: true })).toEqual([{ rodzaj: 'zdrowotna', kwotaGr: 49_835 }]);
    // Sekcja ZUS bez podpisu: brak przy pozycji nie znaczy, że składki są należne.
    const zBrakiem: PozycjaZeSkrotem[] = [{ ok: false, rodzaj: 'zus_spoleczne', termin: null, brak: 'Sekcja czeka na podpis.' }, szkic('zdrowotna', 49_835)];
    expect(niezaplacone({ ...w, pozycje: zBrakiem, brakSkladekSpolecznych: false })).toEqual([{ rodzaj: 'zdrowotna', kwotaGr: 49_835 }]);
  });
});

describe('F11-B5: VAT 0 zł', () => {
  const vat = (przyjete?: boolean) =>
    niezaplacone({ grupy: ['vat'], rozliczenia: [], pozycje: [szkic('vat', 0)], profil: PROFIL, jpkPrzyjete: przyjete });

  it('kwota 0 zł: przypomnienie o JPK_V7M, chyba że MF przyjął plik; kwota dodatnia jak dotąd', () => {
    expect(vat()).toEqual([{ rodzaj: 'vat', kwotaGr: 0 }]);
    expect(vat(true)).toEqual([]);
    expect(niezaplacone({ grupy: ['vat'], rozliczenia: [], pozycje: [szkic('vat', 5_000)], profil: PROFIL, jpkPrzyjete: true })).toEqual([{ rodzaj: 'vat', kwotaGr: 5_000 }]);
  });

  it('inne grupy przy kwocie 0 zł dalej bez przypomnienia', () => {
    expect(niezaplacone({ grupy: ['ryczalt'], rozliczenia: [], pozycje: [szkic('ryczalt', 0)], profil: PROFIL })).toEqual([]);
  });

  it('treść: fakty o VAT 0 zł i terminie JPK_V7M, razem z pozycjami do zapłaty', () => {
    const [t] = terminyNaDzis('2026-11-20');
    expect(trescTerminu({ miesiac: '2026-10', termin: t.termin, dni: 5, pozycje: [{ rodzaj: 'vat', kwotaGr: 0 }] }).tresc).toBe(
      'Za 5 dni, 25.11.2026, mija termin za październik 2026. VAT do zapłaty za październik 2026: 0,00 zł; JPK_V7M za ten miesiąc ma ten sam termin. Według Twoich danych i stawek na 2026 r.',
    );
    const razem = trescTerminu({ miesiac: '2026-10', termin: t.termin, dni: 1, pozycje: [{ rodzaj: 'zdrowotna', kwotaGr: 100 }, { rodzaj: 'vat', kwotaGr: 0 }] }).tresc;
    expect(razem).toContain('Bez oznaczonej zapłaty: składka zdrowotna 1,00 zł.');
    expect(razem).toContain('VAT do zapłaty za październik 2026: 0,00 zł');
    expect(razem).not.toMatch(/[—–]|Zapłać|zalecamy|powinieneś/);
  });
});

describe('treść', () => {
  const [termin] = terminyNaDzis('2026-11-15');

  it('przypomnienie o terminie: data, miesiąc, rozliczenia z kwotami albo bez', () => {
    const t = trescTerminu({
      miesiac: '2026-10',
      termin: termin.termin,
      dni: 5,
      pozycje: [
        { rodzaj: 'ryczalt', kwotaGr: 153_600 },
        { rodzaj: 'zdrowotna', kwotaGr: null },
      ],
    });
    expect(t.tytul).toBe('Termin 20.11.2026: rozliczenie za październik 2026');
    expect(t.tresc).toBe('Za 5 dni, 20.11.2026, mija termin za październik 2026. Bez oznaczonej zapłaty: ryczałt 1536,00 zł, składka zdrowotna. Według Twoich danych i stawek na 2026 r.');
    expect(t.adres).toBe('/reports/ten-miesiac?month=10&year=2026');
    expect(trescTerminu({ miesiac: '2026-10', termin: termin.termin, dni: 1, pozycje: [] }).tresc).toMatch(/^Jutro, 20\.11\.2026/);
  });

  it('wyliczony miesiąc i teksty bez trybu rozkazującego i długich myślników (D8)', () => {
    const t = trescWyliczenia({ miesiac: '2026-10', pozycje: [{ rodzaj: 'ryczalt', kwotaGr: 153_600 }, { rodzaj: 'zus_spoleczne', kwotaGr: 192_676 }] });
    expect(t.tytul).toBe('Rozliczenie za październik 2026 jest wyliczone');
    expect(t.tresc).toBe('Do zapłaty: ryczałt 1536,00 zł, składki społeczne 1926,76 zł. Według Twoich danych i stawek na 2026 r. Szczegóły i zatwierdzenie są w zakładce „Ten miesiąc”.');
    const wszystko = [t.tytul, t.tresc, trescTerminu({ miesiac: '2026-10', termin: termin.termin, dni: 5, pozycje: [{ rodzaj: 'ryczalt', kwotaGr: 1 }] }).tresc].join(' ');
    expect(wszystko).not.toMatch(/[—–]|Zapłać|Sprawdź|Uzupełnij|Otwórz|Pamiętaj/);
  });
});

describe('podpis kwot (NZ-TRESC-02)', () => {
  // Termin składek za styczeń 2027 (20.02 to sobota, więc 22.02).
  const styczen = { termin: terminDla({ rodzaj: 'zus', rok: 2027, miesiac: 1 })! };

  it('styczeń: przy składce zdrowotnej z kwotą także rok składkowy, bez niej sam rok stawek', () => {
    const zZdrowotna = trescTerminu({ miesiac: '2027-01', termin: styczen.termin, dni: 5, pozycje: [{ rodzaj: 'ryczalt', kwotaGr: 100 }, { rodzaj: 'zdrowotna', kwotaGr: 49_835 }] });
    expect(zZdrowotna.tresc).toMatch(
      /Według Twoich danych i stawek na 2027 r\.; składka zdrowotna według stawek roku składkowego od lutego 2026 r\. do stycznia 2027 r\.$/,
    );
    const bezZdrowotnej = trescTerminu({ miesiac: '2027-01', termin: styczen.termin, dni: 5, pozycje: [{ rodzaj: 'ryczalt', kwotaGr: 100 }, { rodzaj: 'zdrowotna', kwotaGr: null }] });
    expect(bezZdrowotnej.tresc).toMatch(/Według Twoich danych i stawek na 2027 r\.$/);
    expect(trescWyliczenia({ miesiac: '2027-01', pozycje: [{ rodzaj: 'zdrowotna', kwotaGr: 49_835 }] }).tresc).toContain('roku składkowego od lutego 2026 r. do stycznia 2027 r.');
  });

  it('styczeń przy ryczałcie: podpis bez roku składkowego; skala i liniowy z nim (Z-021)', () => {
    const pozycje = [{ rodzaj: 'zdrowotna' as const, kwotaGr: 49_835 }];
    const tresci = (forma: 'ryczalt' | 'skala' | 'liniowy') => [
      trescTerminu({ miesiac: '2027-01', termin: styczen.termin, dni: 5, pozycje, forma }).tresc,
      trescWyliczenia({ miesiac: '2027-01', pozycje, forma }).tresc,
    ];
    for (const t of tresci('ryczalt')) {
      expect(t).toContain('Według Twoich danych i stawek na 2027 r.');
      expect(t).not.toContain('roku składkowego');
    }
    for (const t of [...tresci('skala'), ...tresci('liniowy')]) expect(t).toContain('roku składkowego od lutego 2026 r. do stycznia 2027 r.');
  });

  it('przypomnienie bez kwot (parametry czekają na księgową) nie ma podpisu kwot', () => {
    const t = trescTerminu({ miesiac: '2026-10', termin: styczen.termin, dni: 1, pozycje: [{ rodzaj: 'ryczalt', kwotaGr: null }, { rodzaj: 'zdrowotna', kwotaGr: null }] });
    expect(t.tresc).not.toMatch(/Według Twoich danych|zł/);
  });

  it('mail: podpis raz, z treści przypomnienia', async () => {
    const t = trescTerminu({ miesiac: '2026-10', termin: styczen.termin, dni: 5, pozycje: [{ rodzaj: 'ryczalt', kwotaGr: 153_600 }] });
    const html = await render(TerminRozliczenia({ tytul: t.tytul, tresc: t.tresc, adres: t.adres }));
    expect(html.match(/według Twoich danych/gi)).toHaveLength(1);
  });
});

describe('F11-B2: dane zmienione po zatwierdzeniu', () => {
  // Październik zatwierdzony (ryczałt 1536 zł) i zapłacony; potem faktura za
  // usługę z 31.10, więc szkic według bieżących danych to 1836 zł (inny skrót
  // wejść). Strona pokazuje dopłatę 300 zł, przypomnienie musi ją wymienić.
  it('szkic z innym skrótem niż zapłacona wersja: przypomnienie o różnicy 300 zł, nie cisza', () => {
    const zmieniony = { ...szkic('ryczalt', 183_600), wejsciaHash: 'b'.repeat(64) } as PozycjaZeSkrotem;
    expect(
      niezaplacone({
        grupy: ['ryczalt'],
        rozliczenia: [wersja('ryczalt', 153_600, { status: 'zaplacone', zaplaconeO: '2026-11-02' })],
        pozycje: [zmieniony],
        profil: PROFIL,
      }),
    ).toEqual([{ rodzaj: 'ryczalt', kwotaGr: 30_000 }]);
  });

  it('szkic z tym samym skrótem co wersja: kwota z wersji, jak dotąd (zapłacone, bez przypomnienia)', () => {
    expect(
      niezaplacone({
        grupy: ['ryczalt'],
        rozliczenia: [wersja('ryczalt', 153_600, { status: 'zaplacone', zaplaconeO: '2026-11-02' })],
        pozycje: [{ ...szkic('ryczalt', 153_600), wejsciaHash: 'a'.repeat(64) } as PozycjaZeSkrotem],
        profil: PROFIL,
      }),
    ).toEqual([]);
  });
});

describe('FZ-030: brak w bieżących danych po zatwierdzeniu', () => {
  // Zaliczkę zatwierdzono, a potem bieżące dane dały brak (np. braki ewidencji albo strażnik F13): „Ten miesiąc”
  // pokazuje brak, więc przypomnienie nie może podać kwoty zatwierdzonej wersji.
  const brak = (rodzaj: PozycjaZeSkrotem['rodzaj']): PozycjaZeSkrotem => ({ ok: false, rodzaj, termin: null, brak: 'Ewidencja przychodów ma braki w miesiącach: październik 2026.' });
  const grupa = (rodzaj: PozycjaZeSkrotem['rodzaj']) =>
    [rodzaj === 'zdrowotna' || rodzaj === 'zus_spoleczne' ? 'zus' : rodzaj] as Parameters<typeof niezaplacone>[0]['grupy'];
  const profilDla = (rodzaj: PozycjaZeSkrotem['rodzaj']) => (rodzaj === 'pit' ? { ...PROFIL, forma: 'skala' as const, stawkaDomyslna: null } : PROFIL);

  it('zatwierdzona wersja bez zapłaty, a szkic to brak: przypomnienie bez kwoty, nie kwota zatwierdzonej wersji (każde rozliczenie)', () => {
    for (const rodzaj of ['ryczalt', 'pit', 'zus_spoleczne', 'zdrowotna', 'vat'] as const) {
      const wynik = niezaplacone({ grupy: grupa(rodzaj), rozliczenia: [wersja(rodzaj, 153_600)], pozycje: [brak(rodzaj)], profil: profilDla(rodzaj) });
      expect(wynik.filter((p) => p.rodzaj === rodzaj), rodzaj).toEqual([{ rodzaj, kwotaGr: null }]);
    }
  });

  it('dopłata po zapłaconej wersji (nowsza zatwierdzona bez zapłaty), a szkic to brak: przypomnienie bez kwoty, nie cisza', () => {
    const rozliczenia = [
      wersja('ryczalt', 150_000, { status: 'zaplacone', zaplaconeO: '2026-11-05' }),
      wersja('ryczalt', 155_600, { id: 'ryczalt-2', wersja: 2 }),
    ];
    expect(niezaplacone({ grupy: ['ryczalt'], rozliczenia, pozycje: [brak('ryczalt')], profil: PROFIL })).toEqual([{ rodzaj: 'ryczalt', kwotaGr: null }]);
  });

  it('D32: najnowsza wersja wyliczona zapłacona, a szkic to brak: przypomnienie bez kwoty (może zostać dopłata)', () => {
    expect(niezaplacone({
      grupy: ['ryczalt'],
      rozliczenia: [wersja('ryczalt', 153_600, { status: 'zaplacone', zaplaconeO: '2026-11-02' })],
      pozycje: [brak('ryczalt')],
      profil: PROFIL,
    })).toEqual([{ rodzaj: 'ryczalt', kwotaGr: null, poZaplacie: true }]);
  });

  it('D32: treść przy zapłaconej wersji nie pisze „bez oznaczonej zapłaty”, tylko że bieżącej kwoty teraz nie liczymy', () => {
    const [t] = terminyNaDzis('2026-11-15');
    const tylko = trescTerminu({ miesiac: '2026-10', termin: t.termin, dni: 5, pozycje: [{ rodzaj: 'ryczalt', kwotaGr: null, poZaplacie: true }] });
    expect(tylko.tresc).toBe(
      'Za 5 dni, 20.11.2026, mija termin za październik 2026. Z oznaczoną zapłatą, ale bieżącej kwoty teraz nie liczymy, więc nie wiadomo, czy zostaje dopłata: ryczałt.',
    );
    const razem = trescTerminu({
      miesiac: '2026-10', termin: t.termin, dni: 1,
      pozycje: [{ rodzaj: 'ryczalt', kwotaGr: null, poZaplacie: true }, { rodzaj: 'zdrowotna', kwotaGr: 83_058 }],
    }).tresc;
    expect(razem).toContain('Bez oznaczonej zapłaty: składka zdrowotna 830,58 zł.');
    expect(razem).toContain('nie wiadomo, czy zostaje dopłata: ryczałt.');
    expect(razem).not.toContain('Bez oznaczonej zapłaty: ryczałt');
  });

  it('D31: zatwierdzone 0 zł przy miesiącu bez kwot: przypomnienie bez kwoty (bieżących danych nie liczymy, więc 0 zł nie jest pewne)', () => {
    expect(niezaplacone({ grupy: ['pit'], rozliczenia: [wersja('pit', 0)], pozycje: null, profil: PROFIL })).toEqual([{ rodzaj: 'pit', kwotaGr: null }]);
    // VAT 0 zł przy miesiącu bez kwot: bez kwoty jak każda pozycja, nie zdanie o JPK_V7M (to zdanie tylko przy policzonym 0 zł).
    expect(niezaplacone({ grupy: ['vat'], rozliczenia: [wersja('vat', 0)], pozycje: null, profil: PROFIL })).toEqual([{ rodzaj: 'vat', kwotaGr: null }]);
  });

  it('D32: najnowsza zapłacona to zapłata spoza wyliczenia (kwota z PUE ZUS), a szkic to brak: cisza', () => {
    expect(niezaplacone({
      grupy: ['zus'],
      rozliczenia: [wersja('zus_spoleczne', 192_676, { status: 'zaplacone', zaplaconeO: '2026-11-02', reczna: true })],
      pozycje: [brak('zus_spoleczne'), szkic('zdrowotna', 0)],
      profil: PROFIL,
    })).toEqual([]);
  });

  it('D31: miesiąc się nie liczy w ogóle (pozycje null): przypomnienie bez kwoty, nie kwota zatwierdzonej wersji', () => {
    expect(niezaplacone({ grupy: ['ryczalt'], rozliczenia: [wersja('ryczalt', 153_600)], pozycje: null, profil: PROFIL })).toEqual([{ rodzaj: 'ryczalt', kwotaGr: null }]);
    // Zapłacona najnowsza wersja przy miesiącu bez kwot: cisza jak dotąd (D32 dotyczy braku w szkicu pozycji).
    expect(niezaplacone({
      grupy: ['ryczalt'], rozliczenia: [wersja('ryczalt', 153_600, { status: 'zaplacone', zaplaconeO: '2026-11-02' })], pozycje: null, profil: PROFIL,
    })).toEqual([]);
  });

  it('F11-B1: ulga na start z brakiem składek i zatwierdzoną wersją 0 zł: składki społeczne bez kwoty, nie cisza', () => {
    const wynik = niezaplacone({
      grupy: ['zus'],
      rozliczenia: [wersja('zus_spoleczne', 0)],
      pozycje: [brak('zus_spoleczne'), szkic('zdrowotna', 49_835)],
      profil: { ...PROFIL, zusEtap: 'ulga_na_start', zusOd: '2026-01-01' },
      brakSkladekSpolecznych: true,
    });
    expect(wynik).toEqual([{ rodzaj: 'zus_spoleczne', kwotaGr: null }, { rodzaj: 'zdrowotna', kwotaGr: 49_835 }]);
  });

  it('VAT 0 zł zatwierdzony, a VAT w szkicu to brak: przypomnienie o VAT bez kwoty (stanu JPK_V7M przy braku nie sprawdzamy)', () => {
    expect(niezaplacone({ grupy: ['vat'], rozliczenia: [wersja('vat', 0)], pozycje: [brak('vat')], profil: PROFIL })).toEqual([{ rodzaj: 'vat', kwotaGr: null }]);
  });
});

describe('Z-112: zdania w miesiącu, który prowadzi biuro', () => {
  const termin = terminDla({ rodzaj: 'zus', rok: 2026, miesiac: 11 })!;
  const tresc = (pozycje: Parameters<typeof trescTerminu>[0]['pozycje']) => trescTerminu({ miesiac: '2026-11', termin, dni: 1, pozycje }).tresc;
  /** Listy form z NZ-TRESC-01 i NZ-TRESC-04 (tests/filtr/niezmienniki/braki.test.ts). */
  const ROZKAZ = /(?<!\p{L})(?:zapłać\p{L}*|musisz|należy|sprawdź|podaj|wpisz|zapytaj|skontaktuj|pamiętaj|oznacz|zaznacz)(?!\p{L})/iu;

  it('kwotę podaje biuro: osobne zdanie obok zdania o zapłacie, także dla pozycji po oznaczonej zapłacie', () => {
    const t = tresc([{ rodzaj: 'zdrowotna', kwotaGr: null }, { rodzaj: 'ryczalt', kwotaGr: null, zdanie: 'biuro' }, { rodzaj: 'vat', kwotaGr: null, poZaplacie: true, zdanie: 'biuro' }]);
    expect(t).toBe('Jutro, 21.12.2026, mija termin za listopad 2026. Bez oznaczonej zapłaty: składka zdrowotna. Kwotę podaje biuro: ryczałt, VAT.');
  });

  it('nie wiadomo, czy miesiąc prowadzi biuro: sam termin, bez kwoty z modułu i bez słów o zapłacie', () => {
    const pozycje = niezaplacone({ grupy: ['zus'], rozliczenia: [], pozycje: [szkic('zus_spoleczne', 192_676), szkic('zdrowotna', 83_058)], profil: PROFIL, biuro: 'nieznane' });
    expect(tresc(pozycje)).toBe('Jutro, 21.12.2026, mija termin za listopad 2026. Rozliczenia z tym terminem: składki społeczne, składka zdrowotna.');
  });

  it('NZ-TRESC-04: bez trybu rozkazującego i długich myślników', () => {
    for (const zdanie of ['biuro', 'sam-termin'] as const) {
      const t = tresc([{ rodzaj: 'pit', kwotaGr: null, zdanie }]);
      expect(t).not.toMatch(ROZKAZ);
      expect(t).not.toMatch(/[—–]/);
    }
  });
});

describe('Z-161: kto zapłacił jedną kwotę od biura, nie dostaje wezwania do zapłaty innej', () => {
  const termin = terminDla({ rodzaj: 'zus', rok: 2026, miesiac: 11 })!;
  const KWOTY = [0, 83_058, 90_000, 95_000];

  /**
   * Wszystkie historie do trzech wysłanych wersji, w których klient po każdej oznacza zapłatę, cofa ją albo nic nie robi.
   * Wysłanie przenosi oznaczenie z ostatniej wersji o tej samej kwocie, jak `biuro_wyslij_kwoty` (00245).
   */
  function* historie(dotad: { kwota_gr: number; zaplacono_o: string | null }[] = []): Generator<typeof dotad> {
    if (dotad.length > 0) yield dotad;
    if (dotad.length === 3) return;
    for (const kwota_gr of KWOTY) {
      const przeniesione = dotad.findLast((w) => w.kwota_gr === kwota_gr)?.zaplacono_o ?? null;
      for (const zaplacono_o of new Set([przeniesione, null, '2026-12-11T10:00:00Z'])) yield* historie([...dotad, { kwota_gr, zaplacono_o }]);
    }
  }

  it('każda historia do trzech wersji: „Bez oznaczonej zapłaty” tylko bez żadnej zapłaty, a zdanie o zmianie tylko po innej kwocie', () => {
    let ile = 0;
    const po = { wezwanie: 0, zmiana: 0, cisza: 0 };
    for (const historia of historie()) {
      ile++;
      const wersje = historia.map((w) => ({ ...w, rodzaj: 'zdrowotna' as const }));
      const obecna = wersje.at(-1)!;
      const pozycje = niezaplacone({ grupy: ['zus'], rozliczenia: [], pozycje: null, profil: null, biuro: { wyslane: [obecna], wczesniejsze: wersje.slice(0, -1).reverse() } });
      const opis = JSON.stringify(historia);
      if (obecna.kwota_gr === 0 || obecna.zaplacono_o) {
        expect(pozycje, opis).toEqual([]);
        po.cisza++;
        continue;
      }
      const tresc = trescTerminu({ miesiac: '2026-11', termin, dni: 5, pozycje, miesiacBiura: true }).tresc;
      // Co klient ma oznaczone jako zapłacone: ostatni stan każdej kwoty.
      const stan = new Map(historia.map((w) => [w.kwota_gr, w.zaplacono_o !== null]));
      const zaplacilInna = [...stan].some(([gr, zaplacona]) => gr > 0 && zaplacona);
      expect(tresc.includes('Bez oznaczonej zapłaty'), opis).toBe(!zaplacilInna);
      expect(tresc.includes('Biuro zmieniło kwotę'), opis).toBe(stan.size > 1);
      expect(tresc.includes('o dopłatę albo zwrot można zapytać biuro') || tresc.includes('O dopłatę albo zwrot można zapytać biuro'), opis).toBe(stan.size > 1);
      expect(tresc, opis).not.toMatch(/\d\s*zł/);
      po[zaplacilInna ? 'zmiana' : 'wezwanie']++;
    }
    // Pętla naprawdę przeszła przez wszystkie trzy wyniki.
    expect(ile).toBeGreaterThan(500);
    expect(Math.min(po.wezwanie, po.zmiana, po.cisza)).toBeGreaterThan(50);
  });

  it('NZ-TRESC-04: zdania o zmianie bez trybu rozkazującego i długich myślników, a bez biura bez odesłania do niego', () => {
    for (const zmiana of ['po-zaplacie', 'bez-oznaczenia'] as const) {
      const tresc = (miesiacBiura: boolean) => trescTerminu({ miesiac: '2026-11', termin, dni: 1, miesiacBiura, pozycje: [{ rodzaj: 'zdrowotna', kwotaGr: null, zmiana }] }).tresc;
      expect(tresc(true)).not.toMatch(/(?<!\p{L})(?:zapłać\p{L}*|musisz|należy|sprawdź|podaj|wpisz|zapytaj|skontaktuj|pamiętaj|oznacz|zaznacz)(?!\p{L})|[—–]/iu);
      expect(tresc(false)).not.toContain('zapytać');
    }
  });
});
