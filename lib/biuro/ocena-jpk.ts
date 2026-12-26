/**
 * Ocena faktur z KSeF względem pliku JPK_V7M (Z-088, reguła R-0092-v8).
 *
 * Czysta funkcja na danych z `porownajZJpk` (pole `dopasowanie`), bez bazy
 * i bez importów serwerowych: ekran przelicza wynik sam, gdy biuro zmieni
 * potwierdzenie albo wyjątek.
 *
 * Wynik inny niż „do sprawdzenia” dostaje tylko faktura, która spełnia całą
 * listę: to, co program widzi sam (`powodyFaktury`, `powodyWierszy`,
 * `powodyKorekt`, a przy korekcie `powodyKorekty`), i to, co potwierdza biuro (`POTWIERDZENIA`). Lista jest
 * zamknięta: czego program nie wie, to „do sprawdzenia” z powodem.
 *
 * Korekta (Z-092) ma wynik tylko wtedy, gdy zmniejsza jedną znaną fakturę z tej
 * listy i jest jej jedyną korektą. Należy do miesiąca, w którym przesłano ją do
 * KSeF, czyli do dnia z jej numeru, a zmniejszenie odliczenia jest obowiązkowe
 * (art. 86 ust. 19a ustawy o VAT).
 *
 * Reguła jest zatwierdzona dla spółek. Działalność i klient o nieznanym
 * rodzaju mają samo dopasowanie numerów i kwot, bez ocen i bez potwierdzeń.
 */

import {
  dzienNumeru, klucz, poczatekOdczytu, porownajZJpk, type DopasowanaFaktura, type DopasowanieJpk, type FakturaKsef, type FakturyFirmy, type KwotyGr, type TrescFaktury,
  type WierszPliku,
} from '@/lib/biuro/kontrola-jpk';
import { shiftMonth } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { plural, type PluralForms } from '@/lib/i18n/plural';
import type { RejestrJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { dekodujOdwolaniaXml } from '@/lib/xml/odwolania-znakow';

// ─── Potwierdzenia biura ────────────────────────────────────────

export type GrupaPotwierdzen = 'spolka' | 'sprzedaz' | 'zakupy' | 'korekty';

/** Treść potwierdzeń: biuro potwierdza każdą grupę raz, dla całego pliku. */
export const POTWIERDZENIA: Record<GrupaPotwierdzen, { tytul: string; punkty: readonly string[] }> = {
  spolka: {
    tytul: 'o spółce',
    punkty: [
      'Spółka ma siedzibę w Polsce i jest czynnym podatnikiem VAT.',
      'Rozlicza VAT co miesiąc i bez metody kasowej, także we wcześniejszych miesiącach.',
    ],
  },
  sprzedaz: {
    tytul: 'o sprzedaży',
    punkty: [
      'Sprzedaż nie szła przez kasę ani na bon.',
      'Towar doręczono w miesiącu nadania. Nie był dany na próbę ani do magazynu kupującego.',
      'Nikt nie zapłacił przed miesiącem dostawy.',
      'Nic nie jest rozliczane okresami ani częściami, nie trwało ponad rok i nie jest z listy w art. 19a ust. 5 ustawy o VAT (np. najem, media, budowa).',
      'Prace, które umowa każe odebrać, odebrano w miesiącu ich skończenia.',
      'Gdy na fakturze nie ma dnia dostawy, był to dzień wystawienia.',
    ],
  },
  zakupy: {
    tytul: 'o zakupach',
    punkty: [
      'Towar dotarł nie później niż w miesiącu numeru KSeF. Nie był dany na próbę ani do magazynu kupującego.',
      'Nic nie jest rozliczane okresami ani częściami, nie trwało ponad rok i nie jest z listy w art. 19a ust. 5 ustawy o VAT (np. najem, media, budowa).',
      'Zakup nie był na bon i nie służy sprzedaży w procedurze marży.',
      'Gdy na fakturze nie ma dnia dostawy, był to dzień wystawienia.',
      'Faktura nie przyszła wcześniej poza KSeF i nie odliczono jej w innym miesiącu.',
    ],
  },
  korekty: {
    tytul: 'o korektach',
    punkty: [
      'Potwierdzenia o sprzedaży i o zakupach są prawdziwe także dla faktur, które te korekty poprawiają.',
      'Przyczyną korekty był opust, obniżka ceny, zwrot albo za wysoki podatek.',
      'Zwrócona rzecz wróciła najpóźniej w miesiącu przesłania korekty do KSeF.',
      'Korekta nie przyszła wcześniej poza KSeF.',
      'Do poprawianej faktury nie było ulgi na złe długi.',
      'Podatek z poprawianego zakupu odliczono raz, w całości, w zwykłym pliku, najpóźniej w miesiącu przesłania korekty, i nie cofnięto go za niezapłaconą fakturę.',
    ],
  },
};

export type Potwierdzenia = Record<GrupaPotwierdzen, boolean> & {
  /** Numery KSeF faktur, których potwierdzenie nie dotyczy. */
  wyjatki: readonly string[];
};

export const BRAK_POTWIERDZEN: Potwierdzenia = { spolka: false, sprzedaz: false, zakupy: false, korekty: false, wyjatki: [] };

// ─── Wynik ──────────────────────────────────────────────────────

export type WynikOceny = 'zgodne' | 'blad' | 'niezgodne_kwoty' | 'informacja' | 'do_sprawdzenia';

export type KodOceny =
  | 'zgodne'
  | 'brak_w_pliku'
  | 'zly_miesiac'
  | 'za_wczesnie'
  | 'niezgodne_kwoty'
  | 'mozna_odliczyc'
  | 'nizszy_vat'
  | 'ta_sama_kwota'
  | 'do_sprawdzenia';

export interface PozycjaOceny {
  /** `null` tylko przy samym dopasowaniu: numer i kwota się zgadzają, a oceny nie ma. */
  wynik: WynikOceny | null;
  kod: KodOceny;
  /** Krótko, np. „błąd: brak w pliku”. */
  tytul: string;
  powody: string[];
  /** Potwierdzenia, bez których tej faktury nie da się ocenić. */
  czekaNa: GrupaPotwierdzen[];
  /** Właściwy miesiąc (`RRRR-MM`) przy złym miesiącu. */
  miesiac: string | null;
  rejestr: RejestrJpkV7m;
  /** `null`: wiersz pliku bez numeru KSeF. */
  numerKsef: string | null;
  numerDokumentu: string | null;
  kontrahent: string | null;
  nipKontrahenta: string | null;
  dataWystawienia: string;
  ksef: KwotyGr | null;
  /** Kwoty z pliku (przy kilku różnych wierszach suma, przy powtórzonym jeden); `null`, gdy faktury nie ma w jej rejestrze. */
  plik: KwotyGr | null;
  /** Netto albo VAT różni się choćby o grosz: widać to od razu, bez potwierdzeń. */
  inneKwoty: boolean;
  /** Numer faktury w pliku jest inny niż na fakturze (Z-158): też widać to od razu, bez potwierdzeń. */
  innyNumer: boolean;
  wiersze: { rejestr: RejestrJpkV7m; lp: number }[];
}

/** Faktura z innego miesiąca, której w tym pliku nie ma: to nie różnica. */
export interface FakturaPozaMiesiacem {
  rejestr: RejestrJpkV7m;
  numerKsef: string;
  numerDokumentu: string | null;
  kontrahent: string | null;
  /** Miesiąc sprzedaży albo numeru KSeF zakupu i korekty; `null`, gdy program go nie ustala. */
  miesiac: string | null;
  tekst: string;
}

export interface LiczbyOceny {
  /** Faktury z listy `faktury`, bez tych z innego miesiąca. */
  razem: number;
  zgodne: number;
  brakWPliku: number;
  zlyMiesiac: number;
  zaWczesnie: number;
  niezgodneKwoty: number;
  informacje: number;
  doSprawdzenia: number;
  /** Wiersze pliku, do których firma nie ma faktury; poza `razem`. */
  wierszeDoSprawdzenia: number;
  /** Tylko przy samym dopasowaniu. */
  tejSamejKwoty?: number;
}

export interface OcenaJpk {
  tryb: 'ocena' | 'dopasowanie';
  /** Najpierw błędy i niezgodne kwoty, potem do sprawdzenia, informacje i zgodne. */
  faktury: PozycjaOceny[];
  /** Numery, których firma nie ma, i wiersze bez numeru KSeF: zawsze do sprawdzenia. */
  wierszePliku: PozycjaOceny[];
  pozaMiesiacem: FakturaPozaMiesiacem[];
  liczby: LiczbyOceny;
  /** O co jeszcze pytamy biuro. */
  brakujePotwierdzen: GrupaPotwierdzen[];
  podsumowanie: string;
}

// ─── Daty i kwoty ───────────────────────────────────────────────

const MIESIACE = ['stycznia', 'lutego', 'marca', 'kwietnia', 'maja', 'czerwca', 'lipca', 'sierpnia', 'września', 'października', 'listopada', 'grudnia'];
const nazwa = (miesiac: string) => MIESIACE[Number(miesiac.slice(5, 7)) - 1];
/** „stycznia 2027 r.” */
const miesiacSlownie = (miesiac: string) => `${nazwa(miesiac)} ${miesiac.slice(0, 4)} r.`;
const okres = (od: string, doMiesiaca: string) =>
  `od ${od.slice(0, 4) === doMiesiaca.slice(0, 4) ? nazwa(od) : miesiacSlownie(od)} do ${miesiacSlownie(doMiesiaca)}`;
const miesiacZ = (dzien: string) => dzien.slice(0, 7);

/** Odliczyć wolno w miesiącu numeru KSeF albo w jednym z trzech następnych (art. 86 ust. 10, 10b i 11 ustawy o VAT). */
const ostatniMiesiacOdliczenia = (miesiacNumeru: string) => shiftMonth(miesiacNumeru, 3);
const miesiacNumeru = (f: FakturaKsef) => dzienNumeru(f.numerKsef)?.slice(0, 7) ?? null;

/** Bez dnia dostawy na fakturze to dzień wystawienia (potwierdza to biuro); `null`, gdy program go nie zna. */
function dzienDostawy(f: FakturaKsef): string | null {
  if (!f.tresc || f.tresc.dostawa === 'niejasna') return null;
  return f.tresc.dostawa === 'brak' ? f.dataWystawienia : f.tresc.dostawa.dzien;
}

/** Kwoty w marży nie są ani netto, ani podatkiem, więc nie ma ich z czym porównać. */
const sumaWierszy = (wiersze: readonly WierszPliku[]): KwotyGr =>
  wiersze.some((w) => w.marzaBruttoGr !== 0)
    ? { nettoGr: null, vatGr: null }
    : { nettoGr: wiersze.reduce((s, w) => s + w.nettoGr, 0), vatGr: wiersze.reduce((s, w) => s + w.vatGr, 0) };

const rozne = (a: number | null, b: number | null) => a !== null && b !== null && a !== b;
const nieznane = (k: KwotyGr) => k.nettoGr === null || k.vatGr === null;

// ─── Lista: co program sprawdza sam ─────────────────────────────

const STAWKI = new Set(['23', '8', '5']);
const RODZAJE: Record<string, string> = { ZAL: 'zaliczkowa', ROZ: 'rozliczająca zaliczkę', UPR: 'uproszczona' };

/** Wspólne dla faktury i korekty. */
function powodyTresci(f: FakturaKsef, t: TrescFaktury): string[] {
  const powody: string[] = [];
  if (t.metodaKasowa) powody.push('sprzedawca rozlicza ją metodą kasową, więc miesiąc zależy od zapłaty');
  if (t.marza) powody.push('faktura jest w procedurze marży');
  if (t.doParagonu) powody.push('to faktura do paragonu, a ta sprzedaż jest też w raporcie z kasy');
  if (!t.polskieFirmy) powody.push('sprzedawca albo nabywca nie jest polską firmą z NIP');
  if (t.waluta !== 'PLN') powody.push(`faktura jest w walucie ${t.waluta}`);
  if (t.stawki.length === 0 || t.stawki.some((s) => !STAWKI.has(s))) powody.push('któraś pozycja ma stawkę inną niż 23, 8 albo 5 %');
  if (nieznane(f)) powody.push('program nie zna kwot tej faktury w złotych');
  return powody;
}

function powodyFaktury(f: FakturaKsef): string[] {
  const t = f.tresc;
  if (!t) return ['program nie zna treści tej faktury (dnia dostawy, stawek, metody kasowej)'];
  const powody: string[] = [];
  if (t.rodzaj !== 'VAT') powody.push(RODZAJE[t.rodzaj] ? `to faktura ${RODZAJE[t.rodzaj]}` : `rodzaj faktury to ${t.rodzaj}`);
  powody.push(...powodyTresci(f, t));

  const dostawa = dzienDostawy(f);
  if (dostawa === null) return [...powody, 'faktura nie ma jednego dnia dostawy dla wszystkich pozycji'];
  if (f.kierunek === 'sprzedaz') {
    if (f.dataWystawienia > `${shiftMonth(miesiacZ(dostawa), 1)}-15`) powody.push('fakturę wystawiono po 15. dniu miesiąca po dostawie');
    return powody;
  }
  const numer = miesiacNumeru(f);
  if (numer === null) return [...powody, 'z numeru KSeF nie da się odczytać dnia'];
  if (miesiacZ(f.dataWystawienia) !== numer) powody.push(`numer KSeF jest z ${miesiacSlownie(numer)}, a fakturę wystawiono ${formatIsoDatePl(f.dataWystawienia)}`);
  if (miesiacZ(dostawa) > numer) powody.push(`dostawa była ${formatIsoDatePl(dostawa)}, po miesiącu numeru KSeF`);
  return powody;
}

function powodyWierszy({ faktura: f, wiersze, tenSamDokument, tenSamKontrahent }: DopasowanaFaktura): string[] {
  const powody: string[] = [];
  const wlasne = wiersze.filter((w) => w.rejestr === f.kierunek);
  if (wlasne.length > 1) powody.push('ten numer jest w pliku więcej niż raz');
  if (wlasne.length < wiersze.length) powody.push(`ten numer jest w pliku w drugim rejestrze (${f.kierunek === 'sprzedaz' ? 'zakupów' : 'sprzedaży'})`);
  for (const w of wlasne) {
    if (w.typDokumentu !== null) powody.push(`wiersz w pliku ma oznaczenie ${w.typDokumentu}`);
    if ('korektaPodstawy' in w && w.korektaPodstawy) powody.push('wiersz w pliku ma pole KorektaPodstawyOpodt (ulga na złe długi)');
    if ('importTowarow' in w && w.importTowarow) powody.push('wiersz w pliku ma oznaczenie IMP (import towarów)');
    if ('kwotyPozaNabyciem' in w && w.kwotyPozaNabyciem) powody.push('wiersz w pliku ma kwoty w innych polach niż K_40-K_43');
    if (w.marzaBruttoGr !== 0) powody.push('wiersz w pliku ma kwotę w procedurze marży');
  }
  if (tenSamDokument) powody.push(`w pliku jest wiersz bez numeru KSeF z tym samym numerem dokumentu (Lp ${tenSamDokument.lp})`);
  else if (tenSamKontrahent) powody.push(`w pliku jest wiersz bez numeru KSeF z NIP tego kontrahenta (Lp ${tenSamKontrahent.lp})`);
  return [...new Set(powody)];
}

/** Wielkość liter i zbędne spacje nie zmieniają numeru, każdy inny znak tak. */
const zapisNumeru = (numer: string) => numer.replace(/\s+/g, ' ').trim().toUpperCase();

/**
 * Z-158 (§ 10 ust. 2 pkt 1 lit. c i § 11 ust. 4 pkt 3 rozporządzenia o JPK_VAT): numer faktury z pliku inny niż na fakturze.
 * Wiersz łączy się z fakturą po numerze KSeF, więc sam numer faktury trzeba porównać osobno. Numeru, którego program nie zna, nie porównuje.
 * Dawny import zapisał „/” jako „&#47;” (`numer-z-importu.ts`), więc oba zapisy takiego numeru są dobre.
 */
function powodyNumeru(f: FakturaKsef, wlasne: readonly WierszPliku[]): string[] {
  const numer = f.numerDokumentu?.trim();
  if (!numer) return [];
  const dobre = new Set([zapisNumeru(numer), zapisNumeru(dekodujOdwolaniaXml(numer))]);
  const inne = new Map<string, string>();
  for (const { numerDokumentu } of wlasne) {
    const zapis = zapisNumeru(numerDokumentu);
    if (!dobre.has(zapis) && !inne.has(zapis)) inne.set(zapis, numerDokumentu);
  }
  // Art. 109 ust. 3e pkt 1 ustawy o VAT (Dz.U. 2024 poz. 361, tekst z api.sejm.gov.pl): korektę ewidencji przesyła się w 14 dni od dnia
  // „stwierdzenia przez podatnika, że przesłana ewidencja zawiera błędy”. Termin od doręczenia wezwania urzędu to osobny ust. 3g.
  return [...inne.values()].map((wPliku) =>
    `numer faktury w pliku to „${wPliku}”, a na fakturze „${numer}”: przed wysłaniem pliku popraw go w programie biura, a po wysłaniu popraw samą ewidencję, w 14 dni od stwierdzenia błędu`);
}

const cyfry = (nip: string | null) => (nip ?? '').replace(/\D/g, '');
/** NIP i nazwa, bo korekta poprawia czasem sam NIP nabywcy albo go nie ma. */
function kluczeKontrahenta(f: FakturaKsef): string[] {
  const nip = cyfry(f.nipKontrahenta);
  const nazwaFirmy = (f.kontrahent ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
  return [...(nip ? [`${f.kierunek} NIP ${nip}`] : []), ...(nazwaFirmy ? [`${f.kierunek} nazwa ${nazwaFirmy}`] : [])];
}

/** Korekty, które dotyczą faktury albo mogą jej dotyczyć: ten sam kontrahent, wystawione w jej dniu albo później, bez znanej faktury. */
function powodyKorekt(faktury: readonly FakturaKsef[]): (f: FakturaKsef, pozaTa?: FakturaKsef) => string[] {
  const znane = new Map<string, FakturaKsef[]>();
  const nieznanegoCelu = new Map<string, FakturaKsef>();
  for (const k of faktury) {
    if (!k.korekta) continue;
    const cele = k.korygowaneNumeryKsef ?? [];
    for (const numer of cele) znane.set(klucz(numer), [...(znane.get(klucz(numer)) ?? []), k]);
    if (cele.length > 0 && !k.korygujeNieznana) continue;
    // Wystarczy najpóźniejsza korekta kontrahenta: jest w dniu faktury albo po nim, gdy choć jedna jest.
    const klucze = kluczeKontrahenta(k);
    for (const kto of klucze.length > 0 ? klucze : [`${k.kierunek} nieznany`]) {
      const dotad = nieznanegoCelu.get(kto);
      if (!dotad || dotad.dataWystawienia < k.dataWystawienia) nieznanegoCelu.set(kto, k);
    }
  }
  const opis = (k: FakturaKsef) => `${k.numerDokumentu ? `${k.numerDokumentu} ` : ''}z ${formatIsoDatePl(k.dataWystawienia)}`;
  return (f, pozaTa) => {
    if (f.korekta) return [];
    const wlasna = znane.get(f.numerKsef)?.filter((k) => k !== pozaTa).at(-1);
    if (wlasna) return [`ta faktura ma korektę ${opis(wlasna)}`];
    // Korekta bez NIP i bez nazwy może dotyczyć każdego.
    const mozliwa = [...kluczeKontrahenta(f), `${f.kierunek} nieznany`].map((kto) => nieznanegoCelu.get(kto)).find((k) => k && k.dataWystawienia >= f.dataWystawienia);
    return mozliwa ? [`kontrahent ma korektę ${opis(mozliwa)}, a program nie wie, której faktury dotyczy`] : [];
  };
}

/**
 * Lista dla korekty (Z-092): zmniejsza jedną znaną fakturę, jest jej jedyną korektą, nie sprowadza jej do zera i nie zmienia
 * stawki, a poprawiana faktura sama spełnia listę. Zakup musi mieć podatek odliczony w całości, o ile widać go w tym pliku.
 */
function powodyKorekty(d: DopasowanieJpk, korekty: ReturnType<typeof powodyKorekt>, wyjatki: ReadonlySet<string>): (k: FakturaKsef) => string[] {
  const adres = (kierunek: RejestrJpkV7m, numer: string) => `${kierunek} ${klucz(numer)}`;
  const znane = new Map([...(d.kontekst ?? []), ...d.faktury].map((p) => [adres(p.faktura.kierunek, p.faktura.numerKsef), p]));
  return (k) => {
    const cele = k.korygowaneNumeryKsef ?? [];
    if (cele.length > 1 || (cele.length === 1 && k.korygujeNieznana)) return ['korekta poprawia kilka faktur'];
    const cel = cele.length === 1 ? adres(k.kierunek, cele[0]) : '';
    const pozycja = znane.get(cel);
    if (!pozycja || pozycja.faktura.korekta) return ['program nie zna faktury, którą poprawia ta korekta'];
    const f = pozycja.faktura;
    if (!k.tresc) return ['program nie zna treści tej korekty'];

    const powody: string[] = [];
    if (k.korektaOkresu) powody.push('korekta dotyczy wszystkich dostaw z okresu, a nie jednej faktury');
    if (k.tresc.rodzaj !== 'KOR') powody.push('to korekta zaliczki albo faktury rozliczającej zaliczkę');
    powody.push(...powodyTresci(k, k.tresc));

    // Wiersz bez numeru KSeF z samym NIP kontrahenta nie musi być tą fakturą, bo ona bywa z innego miesiąca.
    const zFaktury = [...powodyFaktury(f), ...korekty(f, k), ...powodyWierszy({ ...pozycja, tenSamKontrahent: null })];
    if (wyjatki.has(f.numerKsef)) zFaktury.push('biuro wskazało, że potwierdzenie jej nie dotyczy');
    if (zFaktury.length > 0) powody.push(`faktura, którą poprawia ta korekta (${f.numerDokumentu ?? f.numerKsef}), wymaga sprawdzenia: ${zFaktury.join(', ')}`);

    const z = k.zmianaPozycji;
    if (!z) powody.push('program nie umie porównać pozycji faktury przed korektą i po niej');
    else if (z.innaStawka || z.stawki.some((s) => !f.tresc?.stawki.includes(s))) powody.push('korekta zmienia stawkę VAT albo dopisuje pozycję');
    else if (!z.wDol) powody.push('któraś poprawiana pozycja nie ma niższego netto i VAT');
    if (!nieznane(k) && !nieznane(f)) {
      if (k.nettoGr! >= 0 || k.vatGr! >= 0) powody.push('korekta nie zmniejsza netto i VAT');
      else if (f.nettoGr! + k.nettoGr! <= 0 || f.vatGr! + k.vatGr! <= 0) powody.push('to korekta do zera');
    }

    // Tego samego dnia korekta mogła powstać przed dostawą, a program zna tylko dni.
    const dostawa = dzienDostawy(f);
    if (dostawa !== null && k.dataWystawienia <= dostawa) powody.push(`korektę wystawiono ${formatIsoDatePl(k.dataWystawienia)}, nie po dniu dostawy (${formatIsoDatePl(dostawa)})`);
    const numer = miesiacNumeru(k);
    if (numer === null) return [...powody, 'z numeru KSeF korekty nie da się odczytać dnia'];
    if (k.kierunek === 'sprzedaz') return powody;

    if (miesiacZ(k.dataWystawienia) !== numer) powody.push(`numer KSeF korekty jest z ${miesiacSlownie(numer)}, a wystawiono ją ${formatIsoDatePl(k.dataWystawienia)}`);
    const odliczone = pozycja.wiersze.filter((w) => w.rejestr === 'zakupy');
    if (odliczone.length > 0) {
      const kwoty = sumaWierszy(odliczone);
      if (kwoty.nettoGr !== f.nettoGr || kwoty.vatGr !== f.vatGr) powody.push('poprawiany zakup ma w tym pliku inną kwotę niż na fakturze');
      // Przed odliczeniem nie ma czego zmniejszać: korekta idzie wtedy do miesiąca odliczenia (art. 86 ust. 19a, zdanie drugie).
      if (d.miesiac > numer) powody.push('poprawiany zakup odliczono dopiero w tym pliku, po miesiącu przesłania korekty');
    } else if (numer === d.miesiac && miesiacNumeru(f) === numer) {
      // Odliczyć wolno najwcześniej w miesiącu numeru KSeF, a w pliku za ten miesiąc zakupu nie ma.
      powody.push('poprawianego zakupu nie ma w tym pliku, więc podatku z niego jeszcze nie odliczono');
    }
    return powody;
  };
}

// ─── Miesiąc faktury, której w pliku nie ma ─────────────────────

/** Czy sprzedaż może należeć do miesiąca pliku. Gdy miesiąc zależy od czegoś, czego nie znamy, to tak. */
function mozeNalezec(f: FakturaKsef, miesiac: string, potwierdzone: boolean): boolean {
  const numer = miesiacNumeru(f);
  if (f.korekta) return miesiacZ(f.dataWystawienia) === miesiac || numer === miesiac;
  const dostawa = dzienDostawy(f);
  if (!f.tresc || dostawa === null || numer === null || f.tresc.rodzaj !== 'VAT' || f.tresc.metodaKasowa) return true;
  if (f.tresc.dostawa === 'brak' && !potwierdzone) return true;
  const miesiace = [miesiacZ(f.dataWystawienia), miesiacZ(dostawa), numer].sort();
  return miesiace[0] <= miesiac && miesiac <= miesiace[2];
}

/**
 * Faktura, której nie ma w pliku i która do niego nie należy: wpis poza listą różnic. `null`: ma stać na liście.
 * `potwierdzone`: spółka ma wszystkie potwierdzenia, na które czeka ta faktura. Bez nich dzień dostawy nie przesądza o miesiącu
 * (metoda kasowa, art. 19a ust. 5), więc faktura, która może należeć do miesiąca pliku, zostaje na liście.
 */
function pozaMiesiacem(f: FakturaKsef, miesiac: string, naLiscie: boolean, potwierdzone: boolean): Pick<FakturaPozaMiesiacem, 'miesiac' | 'tekst'> | null {
  const inne = `wystawiona ${formatIsoDatePl(f.dataWystawienia)}`;
  const numer = miesiacNumeru(f);
  if (f.korekta && naLiscie && potwierdzone && numer !== null) {
    return numer === miesiac ? null : { miesiac: numer, tekst: `korekta ${inne} ma numer KSeF z ${miesiacSlownie(numer)}, więc należy do tego miesiąca` };
  }
  if (f.kierunek === 'zakupy') {
    if (numer === null || numer === miesiac) return null;
    if (f.korekta) return { miesiac: null, tekst: `korekta ${inne} ma numer KSeF z ${miesiacSlownie(numer)}; jej miesiąca program nie ustala` };
    return { miesiac: numer, tekst: `numer KSeF jest z ${miesiacSlownie(numer)}, a podatek mógł być odliczony w pliku za inny miesiąc` };
  }
  const dostawa = dzienDostawy(f);
  const bezDnia = f.tresc?.dostawa === 'brak';
  if (naLiscie && dostawa !== null && potwierdzone) {
    const wlasciwy = miesiacZ(dostawa);
    const wedlug = bezDnia ? 'na fakturze nie ma dnia dostawy, a według dnia wystawienia' : 'według dnia dostawy';
    return wlasciwy === miesiac ? null : { miesiac: wlasciwy, tekst: `${wedlug} (${formatIsoDatePl(dostawa)}) należy do ${miesiacSlownie(wlasciwy)}` };
  }
  if (mozeNalezec(f, miesiac, potwierdzone)) return null;
  return {
    miesiac: null,
    tekst: `${f.korekta ? 'korekta' : 'faktura'} ${inne} ma daty spoza miesiąca tego pliku${bezDnia ? ' i nie ma dnia dostawy' : ''}; jej miesiąca program nie ustala`,
  };
}

// ─── Ocena ──────────────────────────────────────────────────────

type Werdykt = Pick<PozycjaOceny, 'wynik' | 'kod' | 'tytul' | 'powody'> & { miesiac?: string };

/** Wynik faktury z całej listy, już po potwierdzeniach. `plik`: `null`, gdy jej w nim nie ma (wtedy należy do miesiąca pliku). */
function werdykt(f: FakturaKsef, wPliku: KwotyGr | null, miesiac: string): Werdykt {
  if (f.korekta) return werdyktKorekty(f, wPliku, miesiac);
  const inneNetto = wPliku !== null && rozne(f.nettoGr, wPliku.nettoGr);
  const innyVat = wPliku !== null && rozne(f.vatGr, wPliku.vatGr);
  const kwoty = inneNetto || innyVat ? ['kwoty w pliku też są inne niż na fakturze'] : [];
  const niezgodne: Werdykt = { wynik: 'niezgodne_kwoty', kod: 'niezgodne_kwoty', tytul: 'niezgodne kwoty', powody: ['kwoty w pliku są inne niż na fakturze'] };
  const zgodne: Werdykt = { wynik: 'zgodne', kod: 'zgodne', tytul: 'zgodne', powody: [] };

  if (f.kierunek === 'sprzedaz') {
    if (wPliku === null) return { wynik: 'blad', kod: 'brak_w_pliku', tytul: 'błąd: brak w pliku', powody: [`sprzedaż należy do ${miesiacSlownie(miesiac)}, a w pliku jej nie ma`] };
    const wlasciwy = miesiacZ(dzienDostawy(f) ?? f.dataWystawienia);
    if (wlasciwy !== miesiac) {
      return { wynik: 'blad', kod: 'zly_miesiac', tytul: 'błąd: zły miesiąc', miesiac: wlasciwy, powody: [`sprzedaż należy do ${miesiacSlownie(wlasciwy)}, a jest w pliku za ${miesiacPliku(miesiac)}`, ...kwoty] };
    }
    return kwoty.length > 0 ? niezgodne : zgodne;
  }

  const od = miesiacNumeru(f) ?? miesiac;
  const wolno = okres(od, ostatniMiesiacOdliczenia(od));
  if (wPliku === null) {
    return { wynik: 'informacja', kod: 'mozna_odliczyc', tytul: 'informacja: brak w tym pliku', powody: [`nie ma jej w tym pliku; podatek wolno odliczyć ${wolno}`] };
  }
  if (miesiac < od) return { wynik: 'blad', kod: 'za_wczesnie', tytul: 'błąd: odliczone za wcześnie', powody: [`podatek wolno odliczyć ${wolno}`, ...kwoty] };
  if (miesiac > ostatniMiesiacOdliczenia(od)) return doSprawdzenia(wPliku, [`podatek wolno było odliczyć ${wolno}`, ...kwoty], kwoty.length > 0);
  if (innyVat && wPliku.vatGr !== null && f.vatGr !== null) {
    // W pliku jest tylko podatek do odliczenia. Kwota poniżej zera nie jest częścią podatku z faktury.
    if (wPliku.vatGr > f.vatGr) return niezgodne;
    if (wPliku.vatGr < 0) return doSprawdzenia(wPliku, ['VAT w pliku jest ujemny, a na fakturze dodatni'], true);
    // Reguła nie mówi, co przy niższym VAT i innym netto naraz.
    if (inneNetto) return doSprawdzenia(wPliku, ['w pliku jest niższy VAT i inne netto niż na fakturze'], true);
    return { wynik: 'informacja', kod: 'nizszy_vat', tytul: 'informacja: niższy VAT w pliku', powody: ['VAT w pliku jest niższy niż na fakturze; odliczenie bywa częściowe'] };
  }
  return inneNetto ? doSprawdzenia(wPliku, ['VAT jest ten sam, a netto w pliku inne'], true) : zgodne;
}

/** Korekta zmniejszająca z całej listy (Z-092): należy do miesiąca z jej numeru KSeF, także przy zakupie. */
function werdyktKorekty(k: FakturaKsef, wPliku: KwotyGr | null, miesiac: string): Werdykt {
  const wlasciwy = miesiacNumeru(k) ?? miesiac;
  const nalezy = `korekta należy do ${miesiacSlownie(wlasciwy)}, bo wtedy przesłano ją do KSeF`;
  if (wPliku === null) {
    const obowiazek = k.kierunek === 'zakupy' ? ['zmniejszenie odliczonego podatku jest obowiązkowe'] : [];
    return { wynik: 'blad', kod: 'brak_w_pliku', tytul: 'błąd: brak w pliku', powody: [`${nalezy}, a w pliku jej nie ma`, ...obowiazek] };
  }
  const inneKwoty = rozne(k.nettoGr, wPliku.nettoGr) || rozne(k.vatGr, wPliku.vatGr);
  if (inneKwoty && k.kierunek === 'zakupy') return doSprawdzenia(wPliku, ['kwoty w pliku są inne niż na korekcie zakupu'], true);
  if (wlasciwy !== miesiac) {
    return { wynik: 'blad', kod: 'zly_miesiac', tytul: 'błąd: zły miesiąc', miesiac: wlasciwy, powody: [`${nalezy}, a jest w pliku za ${miesiacPliku(miesiac)}`, ...(inneKwoty ? ['kwoty w pliku też są inne niż na korekcie'] : [])] };
  }
  return inneKwoty
    ? { wynik: 'niezgodne_kwoty', kod: 'niezgodne_kwoty', tytul: 'niezgodne kwoty', powody: ['kwoty w pliku są inne niż na korekcie'] }
    : { wynik: 'zgodne', kod: 'zgodne', tytul: 'zgodne', powody: [] };
}

/** „styczeń” do zdania „w pliku za …”. */
const MIANOWNIK = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const miesiacPliku = (miesiac: string) => `${MIANOWNIK[Number(miesiac.slice(5, 7)) - 1]} ${miesiac.slice(0, 4)} r.`;

function doSprawdzenia(wPliku: KwotyGr | null, powody: string[], inneKwoty: boolean): Werdykt {
  if (wPliku === null) return { wynik: 'do_sprawdzenia', kod: 'brak_w_pliku', tytul: 'brak w pliku, do sprawdzenia', powody };
  if (inneKwoty) return { wynik: 'do_sprawdzenia', kod: 'niezgodne_kwoty', tytul: 'inna kwota, do sprawdzenia', powody };
  return { wynik: 'do_sprawdzenia', kod: 'do_sprawdzenia', tytul: 'do sprawdzenia', powody };
}

const GRUPY = ['spolka', 'sprzedaz', 'zakupy', 'korekty'] as const;
/** Potwierdzenia, od których zależy wynik faktury. */
const grupyFaktury = (f: FakturaKsef): GrupaPotwierdzen[] => ['spolka', f.kierunek, ...(f.korekta ? ['korekty' as const] : [])];
const KOLEJNOSC: (WynikOceny | null)[] = ['blad', 'niezgodne_kwoty', 'do_sprawdzenia', 'informacja', 'zgodne', null];

export function ocenJpk(d: DopasowanieJpk, potwierdzenia: Potwierdzenia = BRAK_POTWIERDZEN): OcenaJpk {
  const spolka = d.rodzaj === 'spolka';
  const wyjatki = new Set(spolka ? potwierdzenia.wyjatki.map(klucz) : []);
  const korekty = powodyKorekt([...d.faktury, ...(d.kontekst ?? [])].map((p) => p.faktura));
  const zKorekty = powodyKorekty(d, korekty, wyjatki);
  const faktury: PozycjaOceny[] = [];
  const poza: FakturaPozaMiesiacem[] = [];

  for (const pozycja of d.faktury) {
    const { faktura: f, wiersze } = pozycja;
    const wlasne = wiersze.filter((w) => w.rejestr === f.kierunek);
    // Powtórzony wiersz z kwotą faktury to powtórzenie, a nie inna kwota.
    const powtorka = wlasne.length > 1 && wlasne.every((x) => x.nettoGr === f.nettoGr && x.vatGr === f.vatGr);
    const wPliku = wlasne.length > 0 ? sumaWierszy(powtorka ? wlasne.slice(0, 1) : wlasne) : null;
    const inneKwoty = wPliku !== null && (rozne(f.nettoGr, wPliku.nettoGr) || rozne(f.vatGr, wPliku.vatGr));
    const powodyListy = f.korekta ? zKorekty(f) : powodyFaktury(f);
    const brakuje = grupyFaktury(f).filter((g) => !potwierdzenia[g]);
    const wyjatek = wyjatki.has(f.numerKsef);

    if (wiersze.length === 0 && !pozycja.tenSamDokument && !wyjatek) {
      const inny = pozaMiesiacem(f, d.miesiac, spolka && powodyListy.length === 0, !spolka || brakuje.length === 0);
      if (inny) {
        poza.push({ rejestr: f.kierunek, numerKsef: f.numerKsef, numerDokumentu: f.numerDokumentu, kontrahent: f.kontrahent, ...inny });
        continue;
      }
    }

    const innyNumer = powodyNumeru(f, wlasne);
    let czekaNa: GrupaPotwierdzen[] = [];
    let w: Werdykt;
    if (spolka) {
      const powody = [
        ...(wyjatek ? ['biuro wskazało, że potwierdzenie nie dotyczy tej faktury'] : []),
        ...powodyListy, ...powodyWierszy(pozycja), ...korekty(f),
      ];
      const pelny = powody.length > 0 ? doSprawdzenia(wPliku, powody, inneKwoty) : werdykt(f, wPliku, d.miesiac);
      if (pelny.wynik !== 'do_sprawdzenia') czekaNa = brakuje;
      w = czekaNa.length === 0
        ? pelny
        : doSprawdzenia(wPliku, [`czeka na potwierdzenie biura: ${czekaNa.map((g) => POTWIERDZENIA[g].tytul).join(' i ')}`], inneKwoty);
      // Sam numer nie jest powodem, żeby nie pytać o potwierdzenia: po nich może wyjść zły miesiąc, a ten wynik zostaje.
      if (innyNumer.length > 0) {
        w = w.wynik === 'zgodne' || w.wynik === 'informacja'
          ? doSprawdzenia(wPliku, [...w.powody, ...innyNumer], inneKwoty)
          : { ...w, powody: [...w.powody, ...innyNumer] };
      }
    } else {
      const powody = [
        ...(wPliku === null && wiersze.length === 0 ? ['nie ma jej w pliku'] : []),
        ...(inneKwoty ? ['kwoty w pliku są inne niż na fakturze'] : []),
        ...(wPliku !== null && (nieznane(f) || nieznane(wPliku)) ? ['tej kwoty nie da się porównać automatycznie'] : []),
        // Samo dopasowanie: oznaczenia wierszy reguły nie dotyczą, a powtórzony numer i drugi rejestr tak.
        ...(wiersze.length === 1 && wPliku !== null ? [] : powodyWierszy(pozycja)),
        ...innyNumer,
      ];
      w = powody.length > 0 ? doSprawdzenia(wPliku, powody, inneKwoty) : { wynik: null, kod: 'ta_sama_kwota', tytul: 'ta sama kwota', powody: [] };
    }
    faktury.push({
      wynik: w.wynik, kod: w.kod, tytul: w.tytul, powody: w.powody, czekaNa, miesiac: w.miesiac ?? null,
      rejestr: f.kierunek, numerKsef: f.numerKsef, numerDokumentu: f.numerDokumentu, kontrahent: f.kontrahent, nipKontrahenta: f.nipKontrahenta,
      dataWystawienia: f.dataWystawienia, ksef: { nettoGr: f.nettoGr, vatGr: f.vatGr }, plik: wPliku, inneKwoty, innyNumer: innyNumer.length > 0, wiersze: miejsca(wiersze),
    });
  }
  faktury.sort((a, b) => KOLEJNOSC.indexOf(a.wynik) - KOLEJNOSC.indexOf(b.wynik));

  const wierszePliku = [
    ...d.obce.map((o) => ocenaWiersza(o.wiersze, o.numerKsef, 'tego numeru KSeF nie ma wśród faktur firmy')),
    ...d.bezNumeru.map((w) => ocenaWiersza([w], null, `wiersz bez numeru KSeF (${w.oznaczenie.rodzaj})`)),
  ];
  const ile = (warunek: (p: PozycjaOceny) => boolean) => faktury.filter(warunek).length;
  const liczby: LiczbyOceny = {
    razem: faktury.length,
    zgodne: ile((p) => p.wynik === 'zgodne'),
    brakWPliku: ile((p) => p.wynik === 'blad' && p.kod === 'brak_w_pliku'),
    zlyMiesiac: ile((p) => p.kod === 'zly_miesiac'),
    zaWczesnie: ile((p) => p.kod === 'za_wczesnie'),
    niezgodneKwoty: ile((p) => p.wynik === 'niezgodne_kwoty'),
    informacje: ile((p) => p.wynik === 'informacja'),
    doSprawdzenia: ile((p) => p.wynik === 'do_sprawdzenia'),
    wierszeDoSprawdzenia: wierszePliku.length,
    ...(spolka ? {} : { tejSamejKwoty: ile((p) => p.wynik === null) }),
  };
  return {
    tryb: spolka ? 'ocena' : 'dopasowanie', faktury, wierszePliku, pozaMiesiacem: poza, liczby,
    brakujePotwierdzen: GRUPY.filter((g) => faktury.some((p) => p.czekaNa.includes(g))),
    podsumowanie: zdanieOceny(liczby),
  };
}

/**
 * Ile faktur z KSeF należy do miesiąca, niezależnie od pliku i od odpowiedzi biura. Ta sama liczba z chwili
 * kontroli i z dziś mówi, ile faktur doszło (`kontrola-jpk-zapis.ts`).
 *
 * Miesiąc wyznacza ta sama reguła co na ekranie, jak po wszystkich potwierdzeniach: bez nich faktura z początku
 * następnego miesiąca bez dnia dostawy też „może należeć” i dawałaby fałszywe „doszły”.
 * Granice: gdy jedna faktura dojdzie, a inna wypadnie z miesiąca (np. odczytano jej treść), liczba się nie zmieni.
 * Późniejsza korekta z innego miesiąca też jej nie zmienia, bo nie jest fakturą tego miesiąca.
 */
export function liczbaFakturMiesiaca(firma: FakturyFirmy): number {
  const { miesiac } = firma;
  const [od, doDnia] = [poczatekOdczytu(miesiac), `${shiftMonth(miesiac, 1)}-15`];
  // Tylko faktury, które odczyt znajduje sam. Te znalezione po numerze z pliku byłyby w jednej liczbie, a w drugiej nie.
  // Korekta tylko po miesiącu numeru: jej ocena zależy od poprawianej faktury, a tę odczyt znajduje z plikiem i bez niego w innym miejscu.
  const faktury = firma.faktury.filter((f) => (f.kierunek === 'zakupy' || (f.dataWystawienia >= od && f.dataWystawienia <= doDnia))
    && ((f.kierunek === 'sprzedaz' && !f.korekta) || miesiacNumeru(f) === miesiac));
  const wynik = porownajZJpk({ ...firma, faktury }, {
    naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: firma.nip ?? '', rok: Number(miesiac.slice(0, 4)), miesiac: Number(miesiac.slice(5, 7)), cel: 'zlozenie' },
    sprzedaz: [], zakupy: [],
  });
  if (!wynik.ok) throw new Error(wynik.komunikat);
  return ocenJpk(wynik.dopasowanie, { spolka: true, sprzedaz: true, zakupy: true, korekty: true, wyjatki: [] }).faktury.length;
}

const miejsca = (wiersze: readonly WierszPliku[]) => wiersze.map(({ rejestr, lp }) => ({ rejestr, lp }));

function ocenaWiersza(wiersze: readonly WierszPliku[], numerKsef: string | null, powod: string): PozycjaOceny {
  const w = wiersze[0];
  return {
    wynik: 'do_sprawdzenia', kod: 'do_sprawdzenia', tytul: 'do sprawdzenia', powody: [powod], czekaNa: [], miesiac: null, rejestr: w.rejestr, numerKsef,
    numerDokumentu: w.numerDokumentu, kontrahent: null, nipKontrahenta: w.nipKontrahenta, dataWystawienia: w.dataWystawienia,
    ksef: null, plik: sumaWierszy(wiersze), inneKwoty: false, innyNumer: false, wiersze: miejsca(wiersze),
  };
}

// ─── Zdanie podsumowania ────────────────────────────────────────

export function zdanieOceny(l: LiczbyOceny): string {
  const czesci: string[] = [];
  if (l.razem === 0) czesci.push('Nie ma faktur z KSeF do porównania');
  else czesci.push(l.tejSamejKwoty === undefined ? `${l.zgodne} z ${l.razem} zgodne` : `Bez różnic: ${l.tejSamejKwoty} z ${l.razem}`);
  const dodaj = (n: number, jeden: string, formy: PluralForms) => {
    if (n > 0) czesci.push(n === 1 ? `${jeden} ${formy[0]}` : `${n} ${plural(n, formy)}`);
  };
  if (l.brakWPliku > 0) czesci.push(`${l.brakWPliku === 1 ? 'jednej faktury' : `${l.brakWPliku} faktur`} z KSeF nie ma w pliku`);
  dodaj(l.zlyMiesiac, 'jedna', ['faktura jest w pliku za zły miesiąc', 'faktury są w pliku za zły miesiąc', 'faktur jest w pliku za zły miesiąc']);
  dodaj(l.zaWczesnie, 'jedna', ['faktura jest odliczona za wcześnie', 'faktury są odliczone za wcześnie', 'faktur jest odliczonych za wcześnie']);
  dodaj(l.niezgodneKwoty, 'jedna', ['faktura ma niezgodne kwoty', 'faktury mają niezgodne kwoty', 'faktur ma niezgodne kwoty']);
  dodaj(l.informacje, 'jedna', ['informacja', 'informacje', 'informacji']);
  dodaj(l.doSprawdzenia, 'jedna', ['faktura do sprawdzenia', 'faktury do sprawdzenia', 'faktur do sprawdzenia']);
  dodaj(l.wierszeDoSprawdzenia, 'jeden', ['wiersz pliku do sprawdzenia', 'wiersze pliku do sprawdzenia', 'wierszy pliku do sprawdzenia']);
  return czesci.join('; ');
}
