/**
 * Porównanie faktur firmy z KSeF z odczytanym plikiem JPK_V7M (Z-024).
 *
 * Czysta funkcja, bez bazy: faktury czyta `kontrola-jpk-dane.ts`, plik
 * `lib/import/jpk-v7m-parser.ts`. Dopasowanie tylko po numerze KSeF, osobno
 * sprzedaż i zakupy. Kwoty w groszach.
 *
 * Ta funkcja nie zna reguły miesiąca, więc brak faktury z datą z innego
 * miesiąca niż plik i różnica do 1 zł to u niej tylko informacja. Wynik według
 * reguły R-0092-v8 (Z-088) liczy z pola `dopasowanie` funkcja `ocenJpk`
 * z `ocena-jpk.ts` i to ją pokazuje ekran. Niczego nie zmieniamy ani nie
 * wysyłamy: wynik to lista rzeczy do sprawdzenia przez biuro.
 */

import { monthLabel, shiftMonth } from '@/lib/expenses/month';
import { plural } from '@/lib/i18n/plural';
import { canonicalKsefNumber } from '@/lib/import/bank/numer-ksef';
import type { ZmianaPozycji } from '@/lib/biuro/pozycje-korekty';
import type { PlikJpkV7m, RejestrJpkV7m, WierszSprzedazyJpkV7m, WierszZakupuJpkV7m } from '@/lib/import/jpk-v7m-parser';

// ─── Dane wejściowe ─────────────────────────────────────────────

/** `null`: kwoty w złotych nie znamy (np. waluta bez kursu), więc jej nie porównujemy. */
export interface KwotyGr {
  nettoGr: number | null;
  vatGr: number | null;
}

/** To, co ocena (`ocena-jpk.ts`) musi wiedzieć z treści faktury. */
export interface TrescFaktury {
  /** `RodzajFaktury` z KSeF: VAT, ZAL, ROZ, UPR. Korektę mówi `FakturaKsef.korekta`. */
  rodzaj: string;
  /** `brak`: na fakturze nie ma dnia dostawy, więc był to dzień wystawienia, co potwierdza biuro; `niejasna`: okres, dni z różnych miesięcy albo data nie do odczytania. Kilka dni z jednego miesiąca to ostatni z nich (Z-158). */
  dostawa: { dzien: string } | 'brak' | 'niejasna';
  /** Różne stawki pozycji, tak jak zapisane („23”, „zw”, „0 WDT”). */
  stawki: string[];
  waluta: string;
  /** Sprzedawca i nabywca mają polski NIP i polski adres. */
  polskieFirmy: boolean;
  metodaKasowa: boolean;
  marza: boolean;
  /** Faktura do paragonu (FP): ta sprzedaż jest też w raporcie z kasy. */
  doParagonu: boolean;
}

export interface FakturaKsef extends KwotyGr {
  kierunek: RejestrJpkV7m;
  numerKsef: string;
  numerDokumentu: string | null;
  kontrahent: string | null;
  nipKontrahenta: string | null;
  /** `RRRR-MM-DD`. */
  dataWystawienia: string;
  /** Tylko zwykła faktura sprzedaży, bo inne należą do miesiąca wystawienia; `null` też, gdy jej nie znamy. */
  dataSprzedazy: string | null;
  // Pola niżej czyta ocena (`ocena-jpk.ts`). `porownajZJpk` tylko je przekazuje: jego różnice i liczby od nich nie zależą.
  /** `null` albo brak pola: program treści tej faktury nie zna (np. zakup ze skrzynki KSeF). */
  tresc?: TrescFaktury | null;
  korekta?: boolean;
  /** Numery KSeF faktur firmy, których dotyczy ta korekta; pusta lista albo brak pola: program ich nie zna. */
  korygowaneNumeryKsef?: readonly string[];
  /** Ta korekta poprawia też fakturę, której program nie zna. */
  korygujeNieznana?: boolean;
  /** Tylko przy korekcie: co zmienia w pozycjach; `null` albo brak pola: program tego nie wie. */
  zmianaPozycji?: ZmianaPozycji | null;
  /** Korekta dotyczy wszystkich dostaw z okresu, choć wymienia jedną fakturę. */
  korektaOkresu?: boolean;
}

export type RodzajKlienta = 'spolka' | 'dzialalnosc';

export interface FakturyFirmy {
  nip: string | null;
  /** Wybrany miesiąc, `RRRR-MM`. Zakres faktur opisuje `kontrola-jpk-dane.ts`. */
  miesiac: string;
  faktury: readonly FakturaKsef[];
  /** Rodzaj z `biuro_klienci`; `null` albo brak pola: nieznany, więc bez ocen. */
  rodzaj?: RodzajKlienta | null;
  /**
   * Faktury spoza zakresu, potrzebne tylko do oceny korekt (Z-092): te, które poprawiają korekty z tego miesiąca albo
   * pliku, i dawniejsze korekty. Nie są porównywane z plikiem ani liczone.
   */
  kontekst?: readonly FakturaKsef[];
}

/** Pierwszy dzień odczytu faktur: początek miesiąca przed miesiącem pliku. */
export const poczatekOdczytu = (miesiac: string): string => `${shiftMonth(miesiac, -1)}-01`;

// ─── Wynik ──────────────────────────────────────────────────────

export type RodzajRoznicy = 'brak_w_pliku' | 'dwa_razy' | 'inna_kwota' | 'brak_w_ksef';

/** Krótkie wyjaśnienie do pokazania przy różnicy. */
export const TEKST_UWAGI = {
  sprawdz_miesiac: 'sprawdź miesiąc',
  zaokraglenia: 'różnica zaokrągleń',
  odliczenie_czesciowe: 'w pliku jest niższy VAT: sprawdź, czy to odliczenie częściowe',
  zakup_bez_vat: 'faktura bez VAT: sprawdź, czy podatku nie rozlicza nabywca',
  kwota_do_sprawdzenia: 'tej kwoty nie da się porównać automatycznie: sprawdź ręcznie',
  bez_numeru_ksef: 'dokument jest w pliku, ale bez numeru KSeF',
  inny_rejestr: 'ten numer firma ma w drugim rejestrze',
} as const;
export type UwagaRoznicy = keyof typeof TEKST_UWAGI;

export interface Roznica {
  rodzaj: RodzajRoznicy;
  poziom: 'blad' | 'informacja';
  uwaga: UwagaRoznicy | null;
  rejestr: RejestrJpkV7m;
  numerKsef: string;
  numerDokumentu: string | null;
  kontrahent: string | null;
  nipKontrahenta: string | null;
  dataWystawienia: string;
  /** Kwoty faktury z KSeF; `null` przy `brak_w_ksef`. */
  ksef: KwotyGr | null;
  /** Kwoty wiersza w pliku; przy `brak_w_pliku` `null` albo kwoty wiersza bez numeru KSeF, a przy `dwa_razy` suma wierszy. */
  plik: KwotyGr | null;
  /** Numery wierszy w rejestrze pliku (Lp), których dotyczy różnica. */
  wiersze: number[];
}

export interface LiczbyPorownania {
  /** Faktury z miesiąca pliku oraz te z innego miesiąca, które są w pliku albo mają w nim datę sprzedaży. */
  razem: number;
  /** Bez żadnej różnicy, także bez informacji. */
  zgodne: number;
  /** Niżej tylko błędy. */
  brakWPliku: number;
  dwaRazy: number;
  innaKwota: number;
  /** Numery w pliku, których firma nie ma w tym samym rejestrze; poza `razem`. */
  brakWKsef: number;
  /** Faktury z `razem`, które mają same informacje. */
  doSprawdzenia: number;
  wszystkieWPliku: boolean;
}

export type LiczbaBezNumeru = Record<'OFF' | 'BFK' | 'DI', number>;

/** Wiersz pliku razem z rejestrem, w którym stoi. */
export type WierszPliku = { rejestr: RejestrJpkV7m } & (WierszSprzedazyJpkV7m | WierszZakupuJpkV7m);

export interface DopasowanaFaktura {
  faktura: FakturaKsef;
  /** Wiersze z numerem KSeF tej faktury, z obu rejestrów. */
  wiersze: WierszPliku[];
  /** Tylko, gdy `wiersze` są puste: wiersz jej rejestru bez numeru KSeF z tym samym numerem dokumentu albo z NIP kontrahenta. */
  tenSamDokument: WierszPliku | null;
  tenSamKontrahent: WierszPliku | null;
}

/** Samo dopasowanie, bez oceny: zwykły JSON, z którego `ocenJpk` liczy wynik także w przeglądarce. */
export interface DopasowanieJpk {
  miesiac: string;
  rodzaj: RodzajKlienta | null;
  faktury: DopasowanaFaktura[];
  /** Numery KSeF z pliku, których firma nie ma w żadnym rejestrze. */
  obce: { numerKsef: string; wiersze: WierszPliku[] }[];
  /** Wiersze ze znacznikiem OFF, BFK albo DI. */
  bezNumeru: WierszPliku[];
  /** Faktury spoza porównania, potrzebne tylko do oceny korekt (`FakturyFirmy.kontekst`). */
  kontekst?: DopasowanaFaktura[];
}

export interface PorownanieJpk {
  ok: true;
  dopasowanie: DopasowanieJpk;
  /** Najpierw błędy, potem informacje. */
  roznice: Roznica[];
  liczby: LiczbyPorownania;
  /** Wiersze ze znacznikiem zamiast numeru KSeF: policzone, ale nie są różnicą. */
  bezNumeruKsef: Record<RejestrJpkV7m, LiczbaBezNumeru>;
  podsumowanie: string;
}

export interface OdmowaPorownania {
  ok: false;
  kod: 'inny_nip' | 'inny_miesiac';
  /** Po polsku, do pokazania pracownikowi biura. */
  komunikat: string;
}

// ─── Porównanie ─────────────────────────────────────────────────

/** Do tej kwoty (suma różnic netto i VAT, 1 zł) różnica na fakturze to tylko informacja; próg czeka na kartę 113. */
const PROG_ZAOKRAGLEN_GR = 100;

type Wiersz = WierszSprzedazyJpkV7m | WierszZakupuJpkV7m;
type Ocena = Pick<Roznica, 'poziom' | 'uwaga'>;
const BLAD: Ocena = { poziom: 'blad', uwaga: null };
const informacja = (uwaga: UwagaRoznicy): Ocena => ({ poziom: 'informacja', uwaga });

/** Schemat dopuszcza numer z dodatkową kreską i bez niej: to ta sama faktura. */
export const klucz = (numer: string) => canonicalKsefNumber(numer) ?? numer.trim().toUpperCase();
const cyfry = (nip: string | null) => (nip ?? '').replace(/\D/g, '');
const dokument = (numer: string | null) => (numer ?? '').replace(/\s+/g, '').toUpperCase();
/** Numer KSeF zawiera dzień nadania (RRRRMMDD), a faktura nie może być wystawiona później. */
export const dzienNumeru = (numer: string) => /-(\d{4})(\d{2})(\d{2})-/.exec(numer)?.slice(1).join('-') ?? null;

/** Kwoty w marży nie są ani netto, ani podatkiem, więc nie ma ich z czym porównać. */
const kwotyWierszy = (wiersze: readonly Wiersz[]): KwotyGr =>
  wiersze.some((w) => w.marzaBruttoGr !== 0)
    ? { nettoGr: null, vatGr: null }
    : { nettoGr: wiersze.reduce((s, w) => s + w.nettoGr, 0), vatGr: wiersze.reduce((s, w) => s + w.vatGr, 0) };

/** Kwota między zerem a granicą, także przy korekcie na minus. */
const wGranicach = (kwota: number, granica: number) => Math.abs(kwota) <= Math.abs(granica) && kwota * Math.sign(granica) >= 0;

function ocenKwoty(f: FakturaKsef, wPliku: KwotyGr): Ocena | null {
  const nieznana = f.nettoGr === null || f.vatGr === null || wPliku.nettoGr === null || wPliku.vatGr === null;
  const netto = f.nettoGr === null || wPliku.nettoGr === null ? 0 : wPliku.nettoGr - f.nettoGr;
  const vat = f.vatGr === null || wPliku.vatGr === null ? 0 : wPliku.vatGr - f.vatGr;
  if (netto === 0 && vat === 0) return nieznana ? informacja('kwota_do_sprawdzenia') : null;
  if (Math.abs(netto) + Math.abs(vat) <= PROG_ZAOKRAGLEN_GR) return informacja(nieznana ? 'kwota_do_sprawdzenia' : 'zaokraglenia');
  if (f.kierunek === 'zakupy' && Math.abs(netto) <= PROG_ZAOKRAGLEN_GR && f.vatGr !== null && wPliku.vatGr !== null) {
    // W zakupach plik ma tylko podatek do odliczenia: między zerem a kwotą z faktury.
    if (wPliku.vatGr !== f.vatGr && wGranicach(wPliku.vatGr, f.vatGr)) return informacja('odliczenie_czesciowe');
  }
  return BLAD;
}

/** Kilka wierszy jednej faktury: najpierw każdy z osobna (powtórzenie), potem suma (rozbicie); inaczej pierwszy wiersz z błędem. */
function porownajKwoty(f: FakturaKsef, wiersze: readonly Wiersz[]) {
  const rozne = wiersze.flatMap((w) => {
    const plik = kwotyWierszy([w]);
    const ocena = ocenKwoty(f, plik);
    return ocena ? [{ ocena, plik, wiersze: [w.lp] }] : [];
  });
  if (rozne.length === 0) return null;
  const razem = kwotyWierszy(wiersze);
  const ocenaSumy = ocenKwoty(f, razem);
  if (ocenaSumy === null) return null;
  if (ocenaSumy.poziom === 'informacja') return { ocena: ocenaSumy, plik: razem, wiersze: wiersze.map((w) => w.lp) };
  return rozne.find((r) => r.ocena.poziom === 'blad') ?? rozne[0];
}

/** Baza nie pilnuje, żeby numer KSeF sprzedaży był jeden: kopie to jedna faktura, a kwota, która się różni, jest nieznana. */
function bezKopii(faktury: readonly FakturaKsef[]): Map<string, FakturaKsef> {
  const kopie = new Map<string, FakturaKsef[]>();
  for (const f of faktury) kopie.set(klucz(f.numerKsef), [...(kopie.get(klucz(f.numerKsef)) ?? []), f]);
  const jednaKwota = (kwoty: (number | null)[]) => {
    const znane = new Set(kwoty.filter((k) => k !== null));
    return znane.size === 1 ? [...znane][0] : null;
  };
  const jednaZmiana = (grupa: FakturaKsef[]) => {
    const znane = grupa.filter((f) => f.zmianaPozycji);
    return new Set(znane.map((f) => JSON.stringify(f.zmianaPozycji))).size === 1 ? znane[0].zmianaPozycji : null;
  };
  // Treść tak samo: jedna znana wystarcza, dwie różne (także inny dzień wystawienia) to treść nieznana.
  const jednaTresc = (grupa: FakturaKsef[]): Partial<FakturaKsef> => {
    if (grupa.length === 1) return {};
    const znane = grupa.filter((f) => f.tresc);
    const jedna = new Set(znane.map((f) => JSON.stringify(f.tresc))).size === 1 && grupa.every((f) => f.dataWystawienia === grupa[0].dataWystawienia);
    // Kopie to ten sam dokument, więc wystarczy, że pełną listę poprawianych faktur ma jedna z nich.
    const pelna = grupa.some((f) => f.korygowaneNumeryKsef?.length && !f.korygujeNieznana);
    return {
      tresc: jedna ? znane[0].tresc : null, korekta: grupa.some((f) => f.korekta),
      korygowaneNumeryKsef: [...new Set(grupa.flatMap((f) => f.korygowaneNumeryKsef ?? []))], korygujeNieznana: !pelna,
      zmianaPozycji: jednaZmiana(grupa), korektaOkresu: grupa.some((f) => f.korektaOkresu),
    };
  };
  return new Map([...kopie].map(([numerKsef, grupa]) => [numerKsef, {
    ...grupa[0], ...jednaTresc(grupa), numerKsef, nettoGr: jednaKwota(grupa.map((f) => f.nettoGr)), vatGr: jednaKwota(grupa.map((f) => f.vatGr)),
  }]));
}

function wierszeZNumerem(wiersze: readonly Wiersz[]): Map<string, Wiersz[]> {
  const wynik = new Map<string, Wiersz[]>();
  for (const w of wiersze) {
    if (w.oznaczenie.rodzaj !== 'numer') continue;
    const numer = klucz(w.oznaczenie.numer);
    const grupa = wynik.get(numer);
    if (grupa) grupa.push(w);
    else wynik.set(numer, [w]);
  }
  return wynik;
}

function dopasowanieDoOceny(firma: FakturyFirmy, faktury: Record<RejestrJpkV7m, Map<string, FakturaKsef>>, plik: PlikJpkV7m): DopasowanieJpk {
  const wszystkie: WierszPliku[] = (['sprzedaz', 'zakupy'] as const).flatMap((rejestr) => plik[rejestr].map((w) => ({ rejestr, ...w })));
  const numery = new Map<string, WierszPliku[]>();
  const bezNumeru: WierszPliku[] = [];
  const dokumenty = new Map<string, WierszPliku>();
  const kontrahenci = new Map<string, WierszPliku>();
  const zapamietaj = (mapa: Map<string, WierszPliku>, co: string, w: WierszPliku) => {
    if (co && !mapa.has(`${w.rejestr} ${co}`)) mapa.set(`${w.rejestr} ${co}`, w);
  };
  for (const w of wszystkie) {
    if (w.oznaczenie.rodzaj === 'numer') {
      const numer = klucz(w.oznaczenie.numer);
      numery.set(numer, [...(numery.get(numer) ?? []), w]);
      continue;
    }
    bezNumeru.push(w);
    zapamietaj(dokumenty, dokument(w.numerDokumentu), w);
    zapamietaj(kontrahenci, cyfry(w.nipKontrahenta), w);
  }
  const dopasuj = (f: FakturaKsef): DopasowanaFaktura => {
    const wiersze = numery.get(f.numerKsef) ?? [];
    const podobny = (mapa: Map<string, WierszPliku>, co: string) => (wiersze.length === 0 ? (mapa.get(`${f.kierunek} ${co}`) ?? null) : null);
    return {
      faktura: f, wiersze,
      tenSamDokument: podobny(dokumenty, dokument(f.numerDokumentu)), tenSamKontrahent: podobny(kontrahenci, cyfry(f.nipKontrahenta)),
    };
  };
  const kontekst = (['sprzedaz', 'zakupy'] as const).flatMap((k) => [...bezKopii((firma.kontekst ?? []).filter((f) => f.kierunek === k)).values()]);
  return {
    miesiac: firma.miesiac,
    rodzaj: firma.rodzaj ?? null,
    faktury: [...faktury.sprzedaz.values(), ...faktury.zakupy.values()].map(dopasuj),
    obce: [...numery].flatMap(([numerKsef, wiersze]) => (faktury.sprzedaz.has(numerKsef) || faktury.zakupy.has(numerKsef) ? [] : [{ numerKsef, wiersze }])),
    bezNumeru,
    ...(kontekst.length > 0 ? { kontekst: kontekst.map(dopasuj) } : {}),
  };
}

function policzBezNumeru(wiersze: readonly Wiersz[]): LiczbaBezNumeru {
  const wynik: LiczbaBezNumeru = { OFF: 0, BFK: 0, DI: 0 };
  for (const w of wiersze) if (w.oznaczenie.rodzaj !== 'numer') wynik[w.oznaczenie.rodzaj] += 1;
  return wynik;
}

export function porownajZJpk(firma: FakturyFirmy, plik: PlikJpkV7m): PorownanieJpk | OdmowaPorownania {
  const nip = cyfry(firma.nip);
  if (nip !== cyfry(plik.naglowek.nip)) {
    const wybrana = nip ? `wybrana firma ma NIP ${nip}` : 'wybrana firma nie ma wpisanego NIP';
    return { ok: false, kod: 'inny_nip', komunikat: `To plik firmy z NIP ${plik.naglowek.nip}, a ${wybrana}. Wybierz właściwą firmę albo plik.` };
  }
  const miesiacPliku = `${plik.naglowek.rok}-${String(plik.naglowek.miesiac).padStart(2, '0')}`;
  if (miesiacPliku !== firma.miesiac) {
    return {
      ok: false, kod: 'inny_miesiac',
      komunikat: `To plik za ${monthLabel(miesiacPliku)}, a wybrany miesiąc to ${monthLabel(firma.miesiac)}. Zmień miesiąc albo wgraj właściwy plik.`,
    };
  }

  const faktury = {
    sprzedaz: bezKopii(firma.faktury.filter((f) => f.kierunek === 'sprzedaz')),
    zakupy: bezKopii(firma.faktury.filter((f) => f.kierunek === 'zakupy')),
  };
  const wiersze = { sprzedaz: wierszeZNumerem(plik.sprzedaz), zakupy: wierszeZNumerem(plik.zakupy) };
  const roznice: Roznica[] = [];
  const liczby: LiczbyPorownania = {
    razem: 0, zgodne: 0, brakWPliku: 0, dwaRazy: 0, innaKwota: 0, brakWKsef: 0, doSprawdzenia: 0, wszystkieWPliku: true,
  };

  for (const rejestr of ['sprzedaz', 'zakupy'] as const) {
    const drugi = rejestr === 'sprzedaz' ? 'zakupy' : 'sprzedaz';

    for (const f of faktury[rejestr].values()) {
      const wPliku = wiersze[rejestr].get(f.numerKsef) ?? [];
      const innyMiesiac = f.dataWystawienia.slice(0, 7) !== miesiacPliku;
      const opis = {
        rejestr, numerKsef: f.numerKsef, numerDokumentu: f.numerDokumentu, kontrahent: f.kontrahent, nipKontrahenta: f.nipKontrahenta,
        dataWystawienia: f.dataWystawienia, ksef: { nettoGr: f.nettoGr, vatGr: f.vatGr },
      };

      if (wPliku.length === 0) {
        const bezNumeru = f.numerDokumentu === null ? undefined : plik[rejestr].find((w) =>
          w.oznaczenie.rodzaj !== 'numer' && dokument(w.numerDokumentu) === dokument(f.numerDokumentu) && cyfry(w.nipKontrahenta) === cyfry(f.nipKontrahenta));
        const kwotyBezNumeru = bezNumeru ? kwotyWierszy([bezNumeru]) : null;
        let ocena = BLAD;
        if (bezNumeru && kwotyBezNumeru) {
          // OFF to faktura offline, której numeru nie było jeszcze przy składaniu pliku; BFK i DI mówią, że numeru nie ma wcale.
          const zgodna = ocenKwoty(f, kwotyBezNumeru)?.poziom !== 'blad';
          ocena = { poziom: bezNumeru.oznaczenie.rodzaj === 'OFF' && zgodna ? 'informacja' : 'blad', uwaga: 'bez_numeru_ksef' };
        }
        else if (innyMiesiac) ocena = informacja('sprawdz_miesiac');
        // Zwykła faktura ze sprzedażą w innym miesiącu: jej okres wyznacza data sprzedaży (`lib/exports/okres-vat.ts`).
        else if (rejestr === 'sprzedaz' && f.dataSprzedazy !== null && f.dataSprzedazy.slice(0, 7) !== miesiacPliku) ocena = informacja('sprawdz_miesiac');
        // Rejestr zakupów służy odliczeniu podatku, tak samo wybiera zakupy nasz generator (`vatPurchases`).
        else if (rejestr === 'zakupy' && f.vatGr === 0) ocena = informacja('zakup_bez_vat');
        roznice.push({ rodzaj: 'brak_w_pliku', ...ocena, ...opis, plik: kwotyBezNumeru, wiersze: bezNumeru ? [bezNumeru.lp] : [] });
        // Pewnie jest w pliku za swój miesiąc. Faktura przed dostawą, ze sprzedażą w miesiącu pliku, zostaje do sprawdzenia:
        // jej okres zależy od zapłaty, której tu nie znamy (`przed_dostawa` w `lib/exports/okres-vat.ts`).
        if (innyMiesiac && !bezNumeru && f.dataSprzedazy?.slice(0, 7) !== miesiacPliku) continue;
        liczby.razem += 1;
        liczby.wszystkieWPliku = false;
        if (ocena.poziom === 'blad') liczby.brakWPliku += 1;
        else liczby.doSprawdzenia += 1;
        continue;
      }

      // Faktura jest w pliku, więc miesiąc już wybrano: powtórzenie i zła kwota są błędem także przy dacie z innego miesiąca.
      const znalezione: Roznica[] = [];
      if (wPliku.length > 1) {
        znalezione.push({ rodzaj: 'dwa_razy', ...BLAD, ...opis, plik: kwotyWierszy(wPliku), wiersze: wPliku.map((w) => w.lp) });
      }
      const kwoty = porownajKwoty(f, wPliku);
      if (kwoty) znalezione.push({ rodzaj: 'inna_kwota', ...kwoty.ocena, ...opis, plik: kwoty.plik, wiersze: kwoty.wiersze });
      roznice.push(...znalezione);

      liczby.razem += 1;
      if (znalezione.length === 0) liczby.zgodne += 1;
      else if (znalezione.every((r) => r.poziom === 'informacja')) liczby.doSprawdzenia += 1;
      for (const r of znalezione) {
        if (r.poziom === 'informacja') continue;
        if (r.rodzaj === 'dwa_razy') liczby.dwaRazy += 1;
        else liczby.innaKwota += 1;
      }
    }

    for (const [numerKsef, grupa] of wiersze[rejestr]) {
      if (faktury[rejestr].has(numerKsef)) continue;
      const wDrugim = faktury[drugi].get(numerKsef);
      const w = grupa[0];
      const dzien = dzienNumeru(numerKsef);
      // Ta funkcja nie wie, czy wołający czytał faktury spoza dwóch miesięcy, więc „firma jej nie ma” byłoby zgadywaniem.
      const od = poczatekOdczytu(miesiacPliku);
      const nieczytana = w.dataWystawienia < od || w.dataWystawienia.slice(0, 7) > miesiacPliku || (dzien !== null && dzien < od);
      let ocena = BLAD;
      if (wDrugim) ocena = { poziom: 'blad', uwaga: 'inny_rejestr' };
      else if (nieczytana) ocena = informacja('sprawdz_miesiac');
      if (ocena.poziom === 'blad') liczby.brakWKsef += 1;
      roznice.push({
        rodzaj: 'brak_w_ksef', ...ocena, rejestr, numerKsef, numerDokumentu: w.numerDokumentu, kontrahent: null, nipKontrahenta: w.nipKontrahenta,
        dataWystawienia: w.dataWystawienia, ksef: null, plik: kwotyWierszy(grupa), wiersze: grupa.map((x) => x.lp),
      });
    }
  }

  return {
    ok: true,
    roznice: [...roznice.filter((r) => r.poziom === 'blad'), ...roznice.filter((r) => r.poziom === 'informacja')],
    liczby,
    bezNumeruKsef: { sprzedaz: policzBezNumeru(plik.sprzedaz), zakupy: policzBezNumeru(plik.zakupy) },
    podsumowanie: zdaniePodsumowania(liczby),
    dopasowanie: dopasowanieDoOceny(firma, faktury, plik),
  };
}

// ─── Zdanie podsumowania ────────────────────────────────────────

export function zdaniePodsumowania(l: LiczbyPorownania): string {
  const czesci = [l.razem === 0 ? 'Nie ma faktur z KSeF do porównania' : `${l.zgodne} z ${l.razem} zgodne`];
  const bezBledow = l.brakWPliku + l.dwaRazy + l.innaKwota + l.brakWKsef === 0;
  if (l.razem > 0 && bezBledow && l.wszystkieWPliku) czesci.push('wszystkie faktury z tego miesiąca są w rejestrze');
  if (l.brakWPliku > 0) czesci.push(`${l.brakWPliku === 1 ? 'jednej faktury' : `${l.brakWPliku} faktur`} z KSeF nie ma w rejestrze`);
  if (l.dwaRazy > 0) {
    czesci.push(`${l.dwaRazy === 1 ? 'jedna' : l.dwaRazy} ${plural(l.dwaRazy, ['faktura jest', 'faktury są', 'faktur jest'])} w rejestrze więcej niż raz`);
  }
  if (l.innaKwota > 0) {
    czesci.push(`${l.innaKwota === 1 ? 'jedna' : l.innaKwota} ${plural(l.innaKwota, ['faktura ma', 'faktury mają', 'faktur ma'])} inną kwotę`);
  }
  if (l.brakWKsef > 0) czesci.push(`${l.brakWKsef === 1 ? 'jednego numeru' : `${l.brakWKsef} numerów`} z rejestru nie ma wśród faktur z KSeF w tym samym rejestrze`);
  if (l.doSprawdzenia > 0) {
    czesci.push(`${l.doSprawdzenia === 1 ? 'jedna' : l.doSprawdzenia} ${plural(l.doSprawdzenia, ['faktura', 'faktury', 'faktur'])} do sprawdzenia`);
  }
  return czesci.join('; ');
}
