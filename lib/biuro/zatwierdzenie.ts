/**
 * Zatwierdzenie miesiąca klienta (Z-035): co je blokuje, o co pyta biuro i skrót
 * danych z ekranu. Funkcje czyste na danych z `miesiac-klienta-dane.ts`: strona
 * pokazuje nimi powody przy przycisku, a akcja liczy to samo jeszcze raz przed zapisem.
 *
 * Kwoty są zawsze z serwera: z programu (`kwotyKlienta`) albo wpisane przez biuro (Z-103); przeglądarka oddaje tylko skrót i odpowiedzi.
 */

import { powodZeZmian, zmianyDokumentow, type ZmianaDokumentu } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import { terminKwotyBiura, zKwotamiBiura, type SkladkaMiesiaca } from '@/lib/biuro/kwota-biura';
import { BEZ_TERMINU, kwotyKlienta, type PozycjaSkladki } from '@/lib/biuro/kwoty-miesiaca';
import { kluczKwot, RODZAJE_KWOT, type KwotaDoZatwierdzenia, type RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import type { DaneKlienta, DaneStanu, ZatwierdzoneKwoty, ZatwierdzonyMiesiac } from '@/lib/biuro/miesiac-klienta-dane';
import { wyjatki } from '@/lib/biuro/wyjatki';
import { monthRange } from '@/lib/expenses/month';
import { formatIsoDatePl, formatTimestampDatePl } from '@/lib/format/iso-date';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { countLabel, plural } from '@/lib/i18n/plural';
import { miesiacZakonczony, PO_KONCU_MIESIACA, skrot, stabilnyJson } from '@/lib/ksiegowosc/ten-miesiac-dane';

export const NAZWY_SKLADEK: Readonly<Record<RodzajKwoty, string>> = {
  zus_spoleczne: 'Składki społeczne ZUS',
  zdrowotna: 'Składka zdrowotna',
};

type Skladki = Pick<DaneKlienta, 'miesiac' | 'wyliczenie' | 'kwotyBiura'>;

/**
 * Składki z ekranu „Kwoty”: program i biuro osobno. Nieodczytane wyliczenie to „brak” programu z powodem przy
 * każdej, a u spółki lista jest pusta. Nieodczytane kwoty biura dają „brak” przy obu: nie wiadomo, czy zamiast
 * kwoty programu nie obowiązuje wpisana.
 *
 * Wpisany ZUS nie psuje zdrowotnej z programu (Z-102): skala i podatek liniowy mają ją zawsze jako „brak”, a ryczałt
 * tylko wtedy z kwotą, gdy próg jest ten sam przy każdych składkach społecznych od zera do pełnych. O wyższe niż pełne
 * pyta `wyzsze_skladki`, także przy wpisanym ZUS. Testy: ksiegowosc-odbior-miesiaca.test.ts, „ZUS wpisany przez biuro”.
 */
export function skladkiZBiurem({ miesiac, wyliczenie, kwotyBiura }: Skladki): SkladkaMiesiaca[] {
  if (wyliczenie.ok && wyliczenie.dane === null) return [];
  const pozycje = kwotyKlienta(wyliczenie.ok ? wyliczenie.dane! : { ok: false, braki: [wyliczenie.komunikat], rozliczenia: [], zaplatyReczne: [] });
  const program = pozycje.filter((p) => p.stan !== 'liczy_program');
  if (kwotyBiura.ok) return zKwotamiBiura(miesiac, program, kwotyBiura.dane);
  return program.map(({ rodzaj }) => {
    const brak: PozycjaSkladki = { rodzaj, stan: 'brak', powod: kwotyBiura.komunikat };
    return { rodzaj, program: brak, biuro: null, doZatwierdzenia: brak };
  });
}

/** Składki, które idą do zatwierdzenia: wpisana przez biuro zastępuje kwotę albo „brak” programu. */
export const skladkiMiesiaca = (dane: Skladki): PozycjaSkladki[] => skladkiZBiurem(dane).map((s) => s.doZatwierdzenia);

/** Kwota programu, która idzie do zatwierdzenia, bo biuro nie wpisało swojej. */
const zatwierdzaKwoteProgramu = (dane: Skladki, rodzaj: RodzajKwoty) =>
  skladkiZBiurem(dane).some((s) => s.rodzaj === rodzaj && s.biuro === null && s.doZatwierdzenia.stan === 'kwota');

/** Kwoty do zapisu; pełne są tylko wtedy, gdy `przeszkody` oddaje pustą listę. */
export function kwotyDoZapisu(dane: Skladki): KwotaDoZatwierdzenia[] {
  return skladkiZBiurem(dane).flatMap(({ rodzaj, biuro, doZatwierdzenia: p }) =>
    p.stan === 'kwota' ? [{ rodzaj, kwota_gr: p.kwotaGr, termin: p.termin, zrodlo: biuro ? ('biuro' as const) : ('program' as const) }] : [],
  );
}

// ─── Skrót ──────────────────────────────────────────────────────

/**
 * Skrót kwot i dokumentów miesiąca, które widać na ekranie: składki programu i biura, koszty i sprzedaż. `null`, gdy
 * którejś części nie odczytano albo to spółka. Żyje tylko od otwarcia strony do kliknięcia i nigdzie się nie zapisuje. Banku, pytań i sprawdzonych wyjątków w nim nie ma:
 * nie zmieniają kwot, a `przeszkody` czytają je przy zapisie jeszcze raz.
 */
export function skrotMiesiaca(dane: DaneKlienta): string | null {
  const { miesiac, koszty, sprzedaz, wyliczenie, kwotyBiura } = dane;
  if (!koszty.ok || !sprzedaz.ok || !wyliczenie.ok || !kwotyBiura.ok || wyliczenie.dane === null) return null;
  const wejscia = wyliczenie.dane.ok ? wyliczenie.dane.pozycje.flatMap((p) => (p.ok && p.rodzaj in NAZWY_SKLADEK ? [[p.rodzaj, p.wejsciaHash]] : [])) : [];
  // Bez osoby i czasu wpisu: ta sama kwota wpisana jeszcze raz to nie zmiana.
  const skladki = skladkiZBiurem(dane).map(({ program, biuro }) => ({ program, biuroGr: biuro?.kwotaGr ?? null }));
  return skrot(stabilnyJson({ miesiac, skladki, wejscia, koszty: koszty.dane.miesiac, sprzedaz: sprzedaz.dane.miesiac, faktury: sprzedaz.dane.faktury, korekty: sprzedaz.dane.korektyBezPrzyczyny, bezPrzyjecia: sprzedaz.dane.bezPrzyjeciaWRoku }));
}

// ─── Przeszkody ─────────────────────────────────────────────────

export const SPOLKA = 'Miesiąca spółki nie zatwierdza się w FaktWay, bo składek właściciela dla spółki nie liczymy.';
/** Jedna pozycja na obie składki (Z-169). Powód braku stoi raz, w „Kwotach”, przy polu tej składki. */
const wpiszKwoty = (rodzaje: readonly RodzajKwoty[]) =>
  `${rodzaje.length > 1 ? 'Wpisz kwoty' : 'Wpisz kwotę'}: ${rodzaje.map((r) => `${NAZWY_SKLADEK[r][0]!.toLowerCase()}${NAZWY_SKLADEK[r].slice(1)}`).join(' i ')}.`;
/** Prawdziwe wszędzie, gdzie stoi ten powód: przycisk „Dokumenty kompletne” jest na stronie klienta i na liście (Z-167). */
const OZNACZ_KOMPLET = 'Gdy masz już wszystkie dokumenty tego miesiąca, oznacz je jako kompletne.';

export const pytaniaCzekaja = (n: number) => `${countLabel(n, ['pytanie', 'pytania', 'pytań'])} do klienta ${plural(n, ['czeka', 'czekają', 'czeka'])} na odpowiedź.`;
export const doObejrzeniaCzeka = (n: number) =>
  `${countLabel(n, ['pozycja', 'pozycje', 'pozycji'])} z listy „Do obejrzenia” ${plural(n, ['czeka', 'czekają', 'czeka'])} na sprawdzenie.`;

/**
 * Komplet dokumentów, gdy faktury klienta nie spływają z KSeF; `null`: spływają albo nie wiadomo. Jeden warunek dla powodu w `przeszkody`
 * i przycisku na stronie klienta (Z-167), więc przy powodzie zawsze jest przycisk; w miesiącu
 * z wysłanymi kwotami zostaje sam przycisk (Z-177). Przy wygasłym certyfikacie baza też oddaje `ksef_podlaczony = false` (00254).
 */
export function kompletBezKsef({ firma, zapis }: Pick<DaneStanu, 'firma' | 'zapis'>): boolean | null {
  return firma.ok && !firma.dane.ksefPodlaczony && zapis.ok ? Boolean(zapis.dane?.dokumenty_komplet_o) : null;
}

/**
 * Miesiąc zamknięty: klient ma obie zatwierdzone kwoty i nie trzeba ich zatwierdzać ponownie. KSeF odłączony później nie jest w nim powodem do
 * decyzji (plan, Z-177, punkt 4): bez KSeF i bez kompletu nie dałoby się go zatwierdzić, więc dokumenty z tamtej chwili biuro miało. Zostają:
 * komplet cofnięty po zatwierdzeniu (znowu powód), pytania, „Do obejrzenia”, zmienione dokumenty i kwoty, a na stronie klienta ostrzeżenie o KSeF.
 */
export function wyslanyIAktualny(dane: ZatwierdzonyMiesiac & Pick<DaneStanu, 'rodzaj' | 'kompletCofniety'>): boolean {
  if (dane.rodzaj !== 'dzialalnosc' || !dane.kompletCofniety.ok || dane.kompletCofniety.dane) return false;
  const kwoty = dane.zatwierdzone.ok ? (dane.zatwierdzone.dane?.kwoty ?? []) : [];
  return kwoty.length > 0 && kwoty.every((k) => k.wyslano_o !== null) && ponowienie(dane) === null;
}

/** Powody, dla których miesiąca nie można teraz zatwierdzić, każdy z tym, co zrobić. Nieodczytana część też blokuje. */
export function przeszkody(dane: DaneStanu, teraz: Date = new Date()): string[] {
  if (dane.rodzaj === 'spolka') return [SPOLKA];
  const { otwarte, bledy } = wyjatki(dane);
  const lista = [...bledy];
  for (const czesc of [dane.firma, dane.zatwierdzone]) if (!czesc.ok) lista.push(czesc.komunikat);

  if (!miesiacZakonczony(dane.miesiac, todayInWarsaw(teraz))) lista.push(PO_KONCU_MIESIACA);
  const pytan = dane.pytania.ok ? dane.pytania.dane.length : 0;
  if (pytan > 0) lista.push(pytaniaCzekaja(pytan));
  if (otwarte.length > 0) lista.push(doObejrzeniaCzeka(otwarte.length));
  // Zatwierdza się zawsze obie składki naraz, więc także ta, której w wyliczeniu w ogóle nie ma, blokuje.
  const skladki = skladkiMiesiaca(dane);
  // Nieudany odczyt wyliczenia, a nie wyłączony moduł: nie ma wtedy skrótu, więc obie wpisane kwoty nie wystarczą,
  // a „braków” z tym powodem już nie widać.
  if (!dane.wyliczenie.ok && skladki.some((p) => p.stan === 'kwota')) lista.push(dane.wyliczenie.komunikat);
  const bezKwoty = RODZAJE_KWOT.filter((rodzaj) => skladki.find((p) => p.rodzaj === rodzaj)?.stan !== 'kwota');
  // Wpisana kwota usuwa każdy „brak” programu, ale nie nieudany odczyt ani brak terminu: te zostają ze swoim zdaniem.
  const odczytane = dane.wyliczenie.ok && dane.kwotyBiura.ok && skladki.length > 0;
  if (odczytane && terminKwotyBiura(dane.miesiac) !== undefined) {
    if (bezKwoty.length > 0) lista.push(wpiszKwoty(bezKwoty));
  } else {
    for (const rodzaj of bezKwoty) {
      const pozycja = skladki.find((p) => p.rodzaj === rodzaj);
      lista.push(`${NAZWY_SKLADEK[rodzaj]}: brak kwoty. ${odczytane ? BEZ_TERMINU : pozycja?.stan === 'brak' ? pozycja.powod : 'Nie udało się jej policzyć.'}`);
    }
  }

  if (dane.firma.ok && kompletBezKsef(dane) === false && !wyslanyIAktualny(dane)) {
    const wygaslO = dane.firma.dane.certyfikatWygaslO;
    lista.push(
      wygaslO === null
        ? `Firma nie jest połączona z KSeF, więc jej faktury nie spływają. ${OZNACZ_KOMPLET}`
        : `Od ${formatTimestampDatePl(wygaslO)} faktury z KSeF nie spływają, bo tego dnia wygasł certyfikat klienta. ${OZNACZ_KOMPLET}`,
    );
  }
  return [...new Set(lista)];
}

// ─── Pytania do biura ───────────────────────────────────────────

/**
 * Czego program sam nie rozstrzygnie (`UWAGA_ZDROWOTNEJ`, `UWAGA_ZUS`). Zatwierdzić można tylko po „nie” na każde zadane pytanie.
 * Odpowiedzi idą tylko do dziennika. Żadne następne zatwierdzenie ich nie czyta, więc zmiana treści pytania nie dotyczy dawnych „nie”.
 */
export const ID_PYTAN = ['sprzedaz_albo_zawieszenie', 'wyzsze_skladki', 'wakacje_albo_zasilek'] as const;
export type IdPytania = (typeof ID_PYTAN)[number];
export type OdpowiedziBiura = Partial<Record<IdPytania, 'tak' | 'nie'>>;

/**
 * Powód „braku” na ekranie zamiast kwoty programu po „tak” na `wakacje_albo_zasilek` (Z-150). Zapis pilnuje osobno: przy „tak” odmawia
 * `odmowaZOdpowiedzi` w akcji. Wyjściem jest kwota biura: po jej wpisaniu `pytaniaDoBiura` już o to nie pyta, więc nikt nie musi zmieniać odpowiedzi na „nie”.
 */
export const BRAK_PO_ZASILKU =
  'Wakacje składkowe, zasiłek i świadczenie rehabilitacyjne obniżają składki społeczne, nawet do zera, a FaktWay liczy je za cały miesiąc. Możesz wpisać kwotę z programu biura, także 0,00 zł.';

export interface PytanieDoBiura {
  id: IdPytania;
  tresc: string;
  /** Dlaczego „tak” blokuje i co wtedy zrobić. */
  gdyTak: string;
}

/**
 * Pytania dotyczą kwoty programu. Gdy żadna nie idzie do zatwierdzenia, nie ma żadnego (Z-133): przy obu kwotach biura
 * sprzedaż rzeczy, zawieszenie, wyższe składki, wakacje składkowe i zasiłek uwzględnił już jego program.
 */
export function pytaniaDoBiura(dane: DaneKlienta): PytanieDoBiura[] {
  if (!RODZAJE_KWOT.some((rodzaj) => zatwierdzaKwoteProgramu(dane, rodzaj))) return [];
  // Obie składki zależą od roku zatwierdzanego miesiąca, a grudzień zatwierdza się już w styczniu.
  const { from, to } = monthRange(dane.miesiac);
  const okres = `od ${formatIsoDatePl(`${dane.miesiac.slice(0, 4)}-01-01`)} do ${formatIsoDatePl(to)}`;
  const pytania: PytanieDoBiura[] = [
    {
      id: 'sprzedaz_albo_zawieszenie',
      tresc: `Czy ${okres} klient sprzedał rzecz używaną w firmie, której nie oznaczono przy fakturze, albo miał zawieszoną działalność, choćby przez część tego czasu, także gdy zawiesił ją wcześniej, albo ją zakończył?`,
      gdyTak:
        'Tego miesiąca nie można teraz zatwierdzić. Sprzedaż takiej rzeczy oznacz przy jej fakturze i sprawdź kwoty jeszcze raz. Rok z zawieszeniem albo zakończeniem działalności rozlicz w swoim programie. ' +
        'Gdy wpiszesz z niego obie kwoty w części „Kwoty”, to pytanie zniknie.',
    },
  ];
  if (ryczaltZKwotaZdrowotnej(dane)) {
    pytania.push({
      id: 'wyzsze_skladki',
      tresc:
        `Czy ${okres} klient zapłacił więcej niż pełne składki społeczne za siebie (za osoby współpracujące, zaległe, z góry, ` +
        `zagraniczne, od wyższej podstawy albo z wyższą stopą wypadkową) albo wybrał na ${dane.miesiac.slice(0, 4)} rok próg składki zdrowotnej z przychodu poprzedniego roku?`,
      gdyTak:
        'Tego miesiąca nie można teraz zatwierdzić. Takie składki mogą obniżyć próg składki zdrowotnej, a FaktWay liczy go tylko z przychodu tego roku. Kwotę tej składki ma program biura. Wpisz ją przy składce zdrowotnej.',
    });
  }
  // Tylko kwota programu: przy wakacjach składkowych (art. 17a) i zasiłku (art. 18 ust. 9 i 10 ustawy o systemie
  // ubezpieczeń społecznych, t.j. Dz.U. 2026 poz. 1474) składka jest niższa albo jej nie ma, a program tego nie wie.
  if (zatwierdzaKwoteProgramu(dane, 'zus_spoleczne')) {
    pytania.push({
      id: 'wakacje_albo_zasilek',
      tresc: `Czy od ${formatIsoDatePl(from)} do ${formatIsoDatePl(to)} klient korzystał z wakacji składkowych albo miał prawo do zasiłku z ZUS lub świadczenia rehabilitacyjnego, choćby za część tego czasu i bez względu na dzień wypłaty?`,
      gdyTak:
        'Kwoty z FaktWay nie można wtedy zatwierdzić, bo każda z tych rzeczy obniża składki społeczne, nawet do zera. ' +
        'Przy składkach społecznych ZUS wpisz kwotę z programu biura, także 0,00 zł.',
    });
  }
  return pytania;
}

/** Tylko przy ryczałcie składki społeczne zmieniają próg, a nie samą podstawę (Z-102), i można wybrać próg z poprzedniego roku (art. 81 ust. 2h, `UWAGA_ZDROWOTNEJ`). Wpisanej przez biuro to nie dotyczy. */
function ryczaltZKwotaZdrowotnej(dane: DaneKlienta): boolean {
  const wyliczenie = dane.wyliczenie.ok ? dane.wyliczenie.dane : null;
  return wyliczenie?.ok === true && wyliczenie.wynik.profil.forma === 'ryczalt' && zatwierdzaKwoteProgramu(dane, 'zdrowotna');
}

export const BEZ_ODPOWIEDZI = 'Przed zatwierdzeniem odpowiedz na pytania nad przyciskiem.';
const ZAMIAST_ODPOWIEDZI = 'Zamiast odpowiedzi o wakacjach składkowych, zasiłku i świadczeniu rehabilitacyjnym możesz wpisać przy składkach społecznych ZUS kwotę z programu biura, także 0,00 zł.';

/** Powód odmowy z odpowiedzi biura albo `null`, gdy na każde pytanie jest „nie”. */
export function odmowaZOdpowiedzi(pytania: readonly PytanieDoBiura[], odpowiedzi: OdpowiedziBiura): string | null {
  const tak = pytania.filter((p) => odpowiedzi[p.id] === 'tak');
  if (tak.length > 0) return tak.map((p) => p.gdyTak).join(' ');
  const bez = pytania.filter((p) => odpowiedzi[p.id] !== 'nie');
  if (bez.length === 0) return null;
  return bez.some((p) => p.id === 'wakacje_albo_zasilek') ? `${BEZ_ODPOWIEDZI} ${ZAMIAST_ODPOWIEDZI}` : BEZ_ODPOWIEDZI;
}

// ─── Zatwierdzony miesiąc ───────────────────────────────────────

const NIE_SPRAWDZONO_DOKUMENTOW = 'Nie udało się sprawdzić, czy po zatwierdzeniu doszły dokumenty.';
const NIECZYTELNA_LISTA = 'Nie wiemy, jakie dokumenty były w tym miesiącu przy zatwierdzeniu, więc nie wiemy, czy coś doszło. Sprawdź kwoty w swoim programie i zatwierdź ponownie.';

export interface Ponowienie {
  powod: string;
  /** Dokumenty zmienione po zatwierdzeniu; tylko przy zdrowotnej z programu biura (Z-149). */
  zmiany: ZmianaDokumentu[];
  /** Kwoty są teraz inne niż zatwierdzone. */
  inneKwoty: boolean;
}

/** Dlaczego zatwierdzony miesiąc trzeba zatwierdzić jeszcze raz; `null`: nie trzeba albo nie był zatwierdzony. */
export function ponowienie(dane: ZatwierdzonyMiesiac): Ponowienie | null {
  const zatwierdzone = dane.zatwierdzone.ok ? dane.zatwierdzone.dane : null;
  if (zatwierdzone === null) return null;
  const samPowod = (powod: string): Ponowienie => ({ powod, zmiany: [], inneKwoty: false });
  // Obecne biuro nie wyśle cudzych kwot (00245); `null` to biuro, którego już nie ma.
  if (zatwierdzone.kwoty.some((k) => k.biuro_id !== dane.biuroId)) return samPowod('Te kwoty zatwierdziło poprzednie biuro. Sprawdź je i zatwierdź ponownie.');
  const teraz = kwotyDoZapisu(dane);
  // Awaria odczytu albo „brak” to nie zmiana kwoty; powód stoi w `przeszkody`.
  if (teraz.length < RODZAJE_KWOT.length) return samPowod('Teraz nie mamy obu kwot, więc nie wiemy, czy zatwierdzone są nadal aktualne.');
  // Bez źródła: ta sama kwota wpisana przez biuro po zatwierdzeniu kwoty programu nic klientowi nie zmienia,
  // a `biuro_wyslij_kwoty` też porównuje kwoty, więc wysłanie idzie. Zapisane źródło mówi, skąd była kwota w chwili zatwierdzenia.
  const inneKwoty = kluczKwot(zatwierdzone.kwoty) !== kluczKwot(teraz);
  // Kwota zdrowotnej z programu zmienia się razem z dokumentami, więc wystarczy porównanie kwot. Wpisana przez biuro nie
  // (Z-149). Składki społeczne od dokumentów nie zależą, więc sama wpisana składka społeczna nic tu nie daje.
  const dokumenty = zdrowotnaZBiura(dane) ? zmianyPo(dane, zatwierdzone) : { zmiany: [], powod: null };
  // Oba powody naraz: poprawka jednej kwoty nie może schować dokumentu, bo ponowne zatwierdzenie zapisze go już na liście.
  const powody = [inneKwoty ? 'Dane się zmieniły i kwoty są teraz inne niż zatwierdzone. Sprawdź je i zatwierdź ponownie.' : null, dokumenty.powod].filter((p) => p !== null);
  return powody.length === 0 ? null : { powod: powody.join(' '), zmiany: dokumenty.zmiany, inneKwoty };
}

export const zdrowotnaZBiura = (dane: Skladki): boolean =>
  kwotyDoZapisu(dane).some((k) => k.rodzaj === 'zdrowotna' && k.zrodlo === 'biuro');

/** Nieudany odczyt to nie „nic nie doszło”. */
function zmianyPo({ koszty, sprzedaz }: ZatwierdzonyMiesiac, { dokumenty, kiedy }: ZatwierdzoneKwoty): { zmiany: ZmianaDokumentu[]; powod: string | null } {
  if (!koszty.ok) return { zmiany: [], powod: `${NIE_SPRAWDZONO_DOKUMENTOW} ${koszty.komunikat}` };
  if (!sprzedaz.ok) return { zmiany: [], powod: `${NIE_SPRAWDZONO_DOKUMENTOW} ${sprzedaz.komunikat}` };
  if (dokumenty === 'nieczytelne') return { zmiany: [], powod: NIECZYTELNA_LISTA };
  const zmiany = zmianyDokumentow({ koszty: koszty.dane.miesiac, faktury: sprzedaz.dane.faktury }, dokumenty, kiedy);
  return { zmiany, powod: zmiany.length > 0 ? powodZeZmian(zmiany) : null };
}

export const powodPonowienia = (dane: ZatwierdzonyMiesiac): string | null => ponowienie(dane)?.powod ?? null;
