/**
 * Wyjątki miesiąca klienta (Z-029, Z-035): dokumenty, które biuro ma obejrzeć, z powodem. Korekta bez przyczyny
 * ma brak z pytaniem w ewidencji i KPiR (Z-076), więc drugiego sygnału tu nie ma.
 * Funkcja czysta. Wyjątek to prośba o obejrzenie, nie ocena podatkowa.
 *
 * Jeden koszt daje jeden wyjątek z połączonymi powodami. Klucz trafia do
 * `biuro_sprawdz_wyjatek` i do dziennika, więc nie ma w nim NIP-u ani nazw.
 */

import { kwotyKlienta, opisZaliczki, type ZaliczkaDoSprawdzenia } from '@/lib/biuro/kwoty-miesiaca';
import { formatMoneyPlain, formatPlnPlain } from '@/lib/flo/money';
import { monthLabel, monthRange } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';

import { kwotaSlownie } from './dokumenty-po-zatwierdzeniu';
import type { DaneKlienta, DaneStanu, FakturaBezPrzyjecia, KosztKlienta, NieWiem, PrzelewBezKosztu } from './miesiac-klienta-dane';

/** Wszystkie progi listy kontrolnej i wyjątków. */
export const PROGI = {
  miesiaceHistorii: 6,
  /** Kwota nietypowa: co najmniej 1 000 zł brutto… */
  nietypowaOdGr: 100_000,
  /** …i ponad trzykrotność mediany kosztów z historii, a gdy są w niej koszty tego samego dostawcy, także ich mediany (Z-147)… */
  krotnoscMediany: 3,
  /** …gdy historia ma co najmniej tyle kosztów. Od tylu kosztów z NIP-em (dokumentów, nie dostawców) ma też sens „nowy dostawca”: w pustej
   * albo krótszej historii (nowy klient biura) nowy byłby prawie każdy i blokowałby zatwierdzenie miesiąca. */
  minKosztowHistorii: 5,
  /** „Co się zmieniło”: większa zmiana sumy to „uwaga”. */
  duzaZmianaProc: 50,
} as const;

export interface Wyjatek {
  klucz: string;
  tytul: string;
  powod: string;
  /** `null`: nie ma czego otworzyć, np. wypływów bez decyzji klienta nie zapisujemy (00196), więc na „Banku” takiego przelewu nie ma. */
  link: string | null;
  /** Zamyka go tylko decyzja przy dokumencie (Z-106): „Sprawdzone” nic by nie zmieniło, a koszt dalej byłby poza KPiR. */
  czekaNaDecyzje?: true;
  /** Koszt bez opisu: nie zamyka go wcześniejszy opis zapisany przez biuro (Z-147), np. gdy późniejszy zapis znowu wymaga opisania. */
  doOpisania?: true;
}

export interface WynikWyjatkow {
  /** Bez kluczy ze `sprawdzone_wyjatki`. */
  otwarte: Wyjatek[];
  /** Czego nie udało się odczytać: pusta lista z błędem to nie „nic do obejrzenia”. */
  bledy: string[];
}

const kwotaKosztu = (k: Pick<KosztKlienta, 'bruttoGr' | 'waluta'>) => kwotaSlownie({ kwotaGr: k.bruttoGr, waluta: k.waluta });

/** Nieopisane koszty, o które nikt nie pyta klienta, bez czytelnych zdjęć, do których program nie ma uwag (Z-162). Ta sama reguła w wierszu „koszty” i w wyjątkach. */
export function kosztyDoOpisania(koszty: readonly KosztKlienta[], oKtorePytamy: ReadonlySet<string>): KosztKlienta[] {
  return koszty.filter((k) => !k.opisany && !k.bezUwag && !oKtorePytamy.has(k.id));
}

/** Podwojona mediana w groszach: przy parzystej liczbie kosztów połowa grosza zostaje liczbą całkowitą. */
function podwojonaMediana(kwotyGr: readonly number[]): number {
  const rosnaco = [...kwotyGr].sort((a, b) => a - b);
  const gorny = rosnaco.length >> 1;
  const dolny = (rosnaco.length - 1) >> 1;
  return rosnaco[dolny]! + rosnaco[gorny]!;
}

/** Kwoty, które można porównać: w złotych i czytelne. */
const kwotyWZlotych = (koszty: readonly KosztKlienta[]) => koszty.flatMap((k) => (k.waluta === 'PLN' && k.bruttoGr !== null ? [k.bruttoGr] : []));

type Powod = { etykieta: string; zdanie: string };

export function wyjatki(dane: DaneStanu): WynikWyjatkow {
  const sprzedaz = sprzedazDoObejrzenia(dane);
  const bledy = [dane.koszty, dane.pytania, dane.nieWiem, dane.bezKosztu, dane.zapis, ...(sprzedaz ? [sprzedaz] : [])].flatMap((o) => (o.ok ? [] : [o.komunikat]));
  // Odpowiedzi czyta jeden odczyt dla dwóch części, więc jego awaria daje dwa razy to samo zdanie.
  return { otwarte: bezSprawdzonych(wszystkie(dane), dane.zapis), bledy: [...new Set(bledy)] };
}

/** Pozycja, którą biuro oznaczyło jako sprawdzoną w tym miesiącu. */
export interface SprawdzonyWyjatek extends Wyjatek {
  /** Zapisane klucze, które ją zamykają. Bywa ich kilka, np. po drugim „nie wiem”, więc „Cofnij” zdejmuje wszystkie. */
  zapisane: string[];
  /** Bez „Cofnij”, choć ten miesiąc nie jest zatwierdzony: opiera się na niej inny, już zatwierdzony miesiąc roku. Odmawia też baza (00292). */
  bezCofania?: true;
}

/** Część „Sprawdzone” (Z-147). Nie ma w niej kosztu, który po opisaniu nie ma już żadnego powodu, żeby go oglądać. */
export function sprawdzoneWyjatki(dane: DaneStanu): SprawdzonyWyjatek[] {
  const klucze = kluczeSprawdzonych(dane.zapis);
  return [...wszystkie(dane), ...potwierdzonaSprzedaz(dane)].flatMap((w) => {
    if (w.czekaNaDecyzje || !klucze.some((s) => zamyka(s, w))) return [];
    return [{ ...w, zapisane: klucze.filter((s) => obejmuje(s, w.klucz)) }];
  });
}

/** Sprawdzone i niesprawdzone razem. */
function wszystkie(dane: DaneStanu): Wyjatek[] {
  const pytamy = new Set(dane.pytania.ok ? dane.pytania.dane.flatMap((p) => p.kosztId ?? []) : []);
  const { miesiac: koszty, historia } = dane.koszty.ok ? dane.koszty.dane : { miesiac: [], historia: [] };
  const nieWiem = dane.nieWiem.ok ? dane.nieWiem.dane : [];

  const doOpisania = new Set(kosztyDoOpisania(koszty, pytamy).map((k) => k.id));
  const nipyHistorii = historia.flatMap((k) => k.nip ?? []);
  // Kosztów spółki program nie ocenia (Z-037): zostaje opis i odpowiedź „nie wiem”.
  const zHistoria = dane.rodzaj !== 'spolka';
  const znaneNipy = zHistoria && nipyHistorii.length >= PROGI.minKosztowHistorii ? new Set(nipyHistorii) : null;
  const kwotyHistorii = kwotyWZlotych(historia);
  const mediana2 = zHistoria && kwotyHistorii.length >= PROGI.minKosztowHistorii ? podwojonaMediana(kwotyHistorii) : null;

  const lista: Wyjatek[] = [];
  for (const k of koszty) {
    const powody: Powod[] = [];
    const czeka = k.srodekTrwaly?.stan === 'czeka';
    if (czeka) {
      powody.push({
        etykieta: 'czeka na decyzję',
        zdanie: k.srodekTrwaly?.korekta
          ? `Korekta ${kwotaKosztu(k)} brutto z ${formatIsoDatePl(k.dataWystawienia)} może dotyczyć zakupu powyżej 10 000 zł od tego sprzedawcy, który czeka na decyzję albo jest środkiem trwałym. Do decyzji nie ma jej w KPiR, a miesiąc nie ma kwot. Decyzję zapisuje się przy tej korekcie.`
          : `Koszt ${kwotaKosztu(k)} brutto z ${formatIsoDatePl(k.dataWystawienia)} to zakup powyżej 10 000 zł. Do decyzji, czy to środek trwały, nie ma go w KPiR, a miesiąc nie ma kwot. Decyzję zapisuje się przy tym koszcie.`,
      });
    }
    if (doOpisania.has(k.id)) {
      powody.push({ etykieta: 'koszt do opisania', zdanie: `Koszt ${kwotaKosztu(k)} brutto z ${formatIsoDatePl(k.dataWystawienia)} nie jest opisany.` });
    }
    // Z-106: kto zdecydował o środku trwałym, obejrzał ten dokument, więc dostawca ani kwota nie są już nowe.
    const rozstrzygniety = k.srodekTrwaly !== undefined && !czeka;
    if (!rozstrzygniety && znaneNipy !== null && k.nip !== null && !znaneNipy.has(k.nip)) {
      powody.push({ etykieta: 'nowy dostawca', zdanie: `W ${PROGI.miesiaceHistorii} poprzednich miesiącach nie było kosztu od tego dostawcy (NIP ${k.nip}).` });
    }
    // Kwotę powyżej progu ogląda osoba, która decyduje o środku trwałym (Z-106), więc drugi raz o niej nie mówimy.
    const uDostawcy = k.nip === null ? [] : kwotyWZlotych(historia.filter((h) => h.nip === k.nip));
    if (mediana2 !== null && k.srodekTrwaly === undefined && nietypowa(k, mediana2, uDostawcy)) {
      powody.push({
        etykieta: 'nietypowa kwota',
        zdanie:
          `Kwota ${kwotaKosztu(k)} brutto to ponad ${PROGI.krotnoscMediany} razy więcej niż typowy koszt firmy: ` +
          `mediana z ${kwotyHistorii.length} kosztów z ${PROGI.miesiaceHistorii} poprzednich miesięcy to ${formatMoneyPlain(mediana2 / 200, 'PLN')}.${zwykleUDostawcy(uDostawcy)}`,
      });
    }
    const odpowiedzi = nieWiem.filter((n) => n.kosztId === k.id);
    for (const n of odpowiedzi) powody.push({ etykieta: etykietaNieWiem(n), zdanie: zdanieNieWiem(n) });
    if (powody.length === 0) continue;
    lista.push({
      klucz: kluczKosztu(k, odpowiedzi),
      tytul: `${wielka([...new Set(powody.map((p) => p.etykieta))].join(', '))}: ${k.dostawca}`,
      powod: powody.map((p) => p.zdanie).join(' '),
      link: `/expenses/${k.id}`,
      ...(czeka ? { czekaNaDecyzje: true as const } : {}),
      ...(doOpisania.has(k.id) ? { doOpisania: true as const } : {}),
    });
  }

  // Bez odczytanych kosztów nie wiadomo, czy odpowiedź należy do kosztu miesiąca, a klucz ma być stały.
  const wMiesiacu = new Set(koszty.map((k) => k.id));
  for (const n of nieWiem) {
    if (n.kosztId !== null && (!dane.koszty.ok || wMiesiacu.has(n.kosztId))) continue;
    lista.push({
      klucz: kluczPytania(n.kartaId),
      tytul: wielka(etykietaNieWiem(n)),
      powod: zdanieNieWiem(n),
      link: n.kosztId ? `/expenses/${n.kosztId}` : null,
    });
  }
  if (dane.bezKosztu.ok) lista.push(...dane.bezKosztu.dane.map(wyjatekBezKosztu));

  if (zdrowotnaZProgramu(dane)) lista.push(...wyjatkiSprzedazy(dane), ...wyjatekPrzychodu(dane), ...wyjatkiZaliczek(dane));
  return lista;
}

/**
 * Czy składkę zdrowotną ma podać program (Z-136). Tylko wtedy sprzedaż, przychód od stycznia i zaliczki są do obejrzenia: przy skali,
 * podatku liniowym, wyłączonym module i kwocie wpisanej przez biuro bierze ją ono ze swojego programu, a składki społeczne
 * od sprzedaży nie zależą. Gdy nie wiadomo (nieudany odczyt), pozycje zostają.
 */
function zdrowotnaZProgramu({ rodzaj, wyliczenie, kwotyBiura }: Pick<DaneKlienta, 'rodzaj' | 'wyliczenie' | 'kwotyBiura'>): boolean {
  if (rodzaj === 'spolka' || (kwotyBiura.ok && kwotyBiura.dane.some((k) => k.rodzaj === 'zdrowotna'))) return false;
  if (!wyliczenie.ok || wyliczenie.dane === null) return true;
  const forma = wyliczenie.dane.ok ? wyliczenie.dane.wynik.profil.forma : wyliczenie.dane.forma;
  return forma === undefined || forma === 'ryczalt';
}

/** Faktury spółki nic nie zmieniają: jej miesiąca program nie rozlicza. */
const sprzedazDoObejrzenia = ({ rodzaj, sprzedaz }: Pick<DaneKlienta, 'rodzaj' | 'sprzedaz'>) => (rodzaj === 'spolka' ? null : sprzedaz);

/** Dokument na 0 zł (np. korekta danych nabywcy) nie zmienia przychodu w żadnym miesiącu, tak jak w ewidencji. */
function wyjatkiSprzedazy(dane: Pick<DaneKlienta, 'rodzaj' | 'sprzedaz'>): Wyjatek[] {
  const sprzedaz = sprzedazDoObejrzenia(dane);
  if (!sprzedaz?.ok) return [];
  return sprzedaz.dane.bezPrzyjeciaWRoku.filter((f) => f.nettoGr !== 0).map(wyjatekBezPrzyjecia);
}

const kluczeSprawdzonych = (zapis: DaneKlienta['zapis']): string[] => (zapis.ok && zapis.dane?.sprawdzone_wyjatki) || [];

/** Zapisane klucze, na których opiera się zatwierdzenie miesiąca: z jego wiersza i przychód od stycznia, potwierdzony może w innym miesiącu (Z-147). */
export function kluczeDoZatwierdzenia({ zapis, wyliczenie }: Pick<DaneKlienta, 'zapis' | 'wyliczenie'>): string[] {
  const przychod = wyliczenie.ok && wyliczenie.dane?.ok ? wyliczenie.dane.przychodOdStycznia : null;
  return [...new Set([...kluczeSprawdzonych(zapis), ...(przychod?.stan === 'znany' && przychod.potwierdzony ? [przychod.potwierdzony.klucz] : [])])];
}

function bezSprawdzonych(lista: readonly Wyjatek[], zapis: DaneKlienta['zapis']): Wyjatek[] {
  const sprawdzone = kluczeSprawdzonych(zapis);
  return lista.filter((w) => w.czekaNaDecyzje || !sprawdzone.some((s) => zamyka(s, w)));
}

/**
 * Potwierdzony przychód od stycznia i sprawdzone zaliczki: z listy zdejmuje je już odczyt, więc układamy je tak, jakby
 * nikt ich nie kliknął. Potwierdzenie z innego miesiąca też tu jest, ale cofa się je w tamtym miesiącu (`sprawdzoneWyjatki`).
 */
function potwierdzonaSprzedaz(dane: DaneStanu): (Wyjatek & Pick<SprawdzonyWyjatek, 'bezCofania'>)[] {
  if (!zdrowotnaZProgramu(dane) || !dane.wyliczenie.ok || !dane.wyliczenie.dane?.ok) return [];
  const { przychodOdStycznia: przychod, zaliczkiBezDnia: zaliczki } = dane.wyliczenie.dane;
  const przed = {
    miesiac: dane.miesiac,
    wyliczenie: {
      ok: true as const,
      dane: {
        ...dane.wyliczenie.dane,
        przychodOdStycznia: (przychod.stan === 'znany' && przychod.potwierdzony) || przychod,
        zaliczkiBezDnia: zaliczki.stan === 'odczytane' ? { stan: 'odczytane' as const, niesprawdzone: zaliczki.sprawdzone ?? [] } : zaliczki,
      },
    },
  };
  const bezCofania = przychod.stan === 'znany' && przychod.rokZatwierdzony;
  return [...wyjatekPrzychodu(przed).map((w) => (bezCofania ? { ...w, bezCofania: true as const } : w)), ...wyjatkiZaliczek(przed)];
}

/** Niesprawdzone faktury, przez które policzona składka może być za niska albo za wysoka, choć kwota się nie zmieniła. Nieodczytaną część wykrywa wołający. */
export function sprzedazDoSprawdzenia(dane: Pick<DaneKlienta, 'miesiac' | 'rodzaj' | 'sprzedaz' | 'zapis' | 'wyliczenie' | 'kwotyBiura'>): Wyjatek[] {
  return zdrowotnaZProgramu(dane) ? bezSprawdzonych([...wyjatkiSprzedazy(dane), ...wyjatkiZaliczek(dane)], dane.zapis) : [];
}

/** Tylko wtedy, gdy potwierdzenie odda kwotę składki zdrowotnej (Z-121). */
function wyjatekPrzychodu({ miesiac, wyliczenie }: Pick<DaneKlienta, 'miesiac' | 'wyliczenie'>): Wyjatek[] {
  if (!wyliczenie.ok || wyliczenie.dane === null) return [];
  return kwotyKlienta(wyliczenie.dane).flatMap((p) =>
    p.stan === 'brak' && p.doPotwierdzenia
      ? [{
          klucz: p.doPotwierdzenia.klucz,
          tytul: 'Przychód od stycznia',
          powod:
            `Biuro prowadzi firmę w FaktWay od rozliczenia za ${monthLabel(p.doPotwierdzenia.odMiesiaca)}, a próg składki zdrowotnej zależy od przychodu od 1 stycznia ${p.doPotwierdzenia.rok}. Sprawdź przychód sprzed współpracy, z kasy, z innego programu i z drugiej działalności na ryczałcie. ` +
            `Oznacz jako sprawdzone tylko wtedy, gdy to wszystko jest w FaktWay: potwierdzenie działa w każdym miesiącu ${p.doPotwierdzenia.rok} roku. W innym razie wpisz przy składce zdrowotnej kwotę ze swojego programu.`,
          link: `/reports/ewidencja?year=${miesiac.slice(0, 4)}&month=${Number(miesiac.slice(5, 7))}`,
        }]
      : [],
  );
}

/**
 * Zaliczki bez dnia wykonania (Z-125), także te, które progu w tym miesiącu nie zmieniają: w następnym mogą. Nie ma ich, gdy
 * „brak” ma inny powód, którego sprawdzenie zaliczki nie usunie.
 */
function wyjatkiZaliczek({ miesiac, wyliczenie }: Pick<DaneKlienta, 'miesiac' | 'wyliczenie'>): Wyjatek[] {
  if (!wyliczenie.ok || !wyliczenie.dane?.ok || wyliczenie.dane.zaliczkiBezDnia.stan !== 'odczytane') return [];
  const zdrowotna = kwotyKlienta(wyliczenie.dane).find((p) => p.rodzaj === 'zdrowotna');
  const zalezy = zdrowotna?.stan === 'kwota' || (zdrowotna?.stan === 'brak' && (zdrowotna.zaliczki ?? zdrowotna.doPotwierdzenia) !== undefined);
  return zalezy ? wyliczenie.dane.zaliczkiBezDnia.niesprawdzone.map((z) => wyjatekZaliczki(z, miesiac)) : [];
}

function wyjatekZaliczki(z: ZaliczkaDoSprawdzenia, miesiac: string): Wyjatek {
  const poczatekRoku = `${miesiac.slice(0, 4)}-01-01`;
  // Zamówienie wykonane w poprzednim roku to przychód tamtego roku, więc progu tego roku nie zmienia.
  const wPoprzednimRoku = z.dzien < poczatekRoku ? `, wykonano je przed ${formatIsoDatePl(poczatekRoku)}` : '';
  return {
    klucz: z.klucz,
    tytul: `Zaliczka bez dnia wykonania: ${z.numer}`,
    powod:
      `Nie wiemy, kiedy wykonano zamówienie z zaliczki ${opisZaliczki(z)}, więc nie ma jej w przychodzie, a od przychodu od początku roku zależy składka zdrowotna. ${skadDzien(z)} ` +
      'Jeśli zamówienie wykonano, a dnia nie da się wpisać, wpisz przy składce zdrowotnej kwotę ze swojego programu. ' +
      `Oznacz jako sprawdzone tylko wtedy, gdy do ${formatIsoDatePl(monthRange(miesiac).to)} zamówienia nie wykonano${wPoprzednimRoku} albo zaliczkę zwrócono.${z.trwa ? ' Miesiąc jeszcze trwa, więc po jego zakończeniu zapytamy jeszcze raz.' : ''}`,
    link: `/invoices/${z.id}`,
  };
}

/** Te same przypadki co pole na stronie faktury (`stanWykonania`): dzień wpisuje się tylko przy całej cenie w złotych. */
function skadDzien({ waluta, calaCena, zamowienieGr, zImportu }: ZaliczkaDoSprawdzenia): string {
  if (zImportu) return 'Zaliczka jest z importu, więc dnia wykonania nie da się wpisać, a wartości całego zamówienia nie znamy.';
  if (waluta !== 'PLN') return 'Zaliczka jest w walucie obcej, więc dnia wykonania nie da się wpisać.';
  if (calaCena) return 'Jeśli je wykonano, wpisz ten dzień na stronie faktury.';
  const zamowienie = zamowienieGr === null ? 'Faktura nie podaje wartości zamówienia' : `To część ceny, całe zamówienie to ${formatPlnPlain(zamowienieGr / 100)} brutto`;
  return `${zamowienie}, więc dzień wykonania poda faktura rozliczająca przyjęta w KSeF.${zamowienieGr === null ? '' : ' Gdy zaliczki razem obejmują całą cenę, wpisz go na stronie faktury.'}`;
}

const OPIS_BEZ_PRZYJECIA = {
  wyslana: { tytul: 'Faktura bez przyjęcia w KSeF', stan: 'nie jest przyjęta w KSeF' },
  cofniety: { tytul: 'Faktura cofnięta do szkicu', stan: 'wróciła do szkicu po nieudanej wysyłce do KSeF' },
  dawny: { tytul: 'Stary szkic faktury', stan: 'jest starym szkicem i nie wiemy, czy była już wysyłana do KSeF' },
} as const;

/** Bez niej przychód od początku roku, a z nim próg składki zdrowotnej przy ryczałcie, może być za niski. Znika po przyjęciu w KSeF i po usunięciu szkicu. */
function wyjatekBezPrzyjecia(f: FakturaBezPrzyjecia): Wyjatek {
  const opis = OPIS_BEZ_PRZYJECIA[f.szkic ?? 'wyslana'];
  return {
    klucz: `nieprzyjeta:${f.id}:${f.nettoGr ?? 'brak'}`,
    tytul: `${opis.tytul}: ${f.numer}`,
    powod:
      `Faktura sprzedaży ${f.numer} z ${formatIsoDatePl(f.dataWystawienia)} ${kwotaNetto(f)} ${opis.stan}, więc program jej nie policzył. Od przychodu od początku roku może zależeć składka zdrowotna. ` +
      'Oznacz ją jako sprawdzoną tylko wtedy, gdy tej sprzedaży nie było albo jest w innej fakturze, przyjętej w KSeF i zapisanej w FaktWay. W innym razie nie oznaczaj jej, tylko wpisz przy składce zdrowotnej kwotę ze swojego programu. Ta pozycja wtedy zniknie.',
    link: `/invoices/${f.id}`,
  };
}

const kwotaNetto = (f: FakturaBezPrzyjecia) => (f.nettoGr === null ? 'bez czytelnej kwoty' : `na ${formatMoneyPlain(f.nettoGr / 100, f.waluta)} netto`);

/**
 * Druga mediana (Z-147) tylko zdejmuje pozycje: stały czynsz w firmie, która zwykle kupuje za kilkaset złotych, wracałby co miesiąc.
 * Dostawca bez NIP-u albo bez wcześniejszego kosztu w złotych nie ma z czym się porównać i liczy się sama mediana firmy.
 */
function nietypowa(k: KosztKlienta, mediana2: number, uDostawcy: readonly number[]): boolean {
  if (k.waluta !== 'PLN' || k.bruttoGr === null || k.bruttoGr < PROGI.nietypowaOdGr) return false;
  const ponad = (podwojona: number) => 2 * k.bruttoGr! > PROGI.krotnoscMediany * podwojona;
  return ponad(mediana2) && (uDostawcy.length === 0 || ponad(podwojonaMediana(uDostawcy)));
}

/** Mediana z samych korekt nie mówi, ile zwykle kosztuje zakup. */
function zwykleUDostawcy(uDostawcy: readonly number[]): string {
  const mediana2 = uDostawcy.length === 0 ? 0 : podwojonaMediana(uDostawcy);
  if (mediana2 <= 0) return '';
  const kwota = formatMoneyPlain(mediana2 / 200, 'PLN');
  return uDostawcy.length === 1 ? ` Poprzedni koszt od tego dostawcy to ${kwota}.` : ` Od tego dostawcy jest to zwykle ${kwota}.`;
}

/**
 * Kwota w kluczu: po jej zmianie sprawdzony wyjątek wraca. Tak samo odpowiedź
 * „nie wiem”, która przyszła po sprawdzeniu kosztu: bez niej w kluczu nikt by jej nie zobaczył.
 * Baza przyjmuje do 200 znaków (00244), stąd końcówka id karty i najwyżej 12 kart (w praktyce są jedna albo dwie).
 */
export function kluczKosztu(k: Pick<KosztKlienta, 'id' | 'bruttoGr'>, odpowiedzi: readonly Pick<NieWiem, 'kartaId'>[]): string {
  return [kluczBezOdpowiedzi(k), ...odpowiedzi.map((n) => n.kartaId.slice(-8)).sort().slice(0, 12)].join(':');
}

/** Pytanie bez kosztu na liście miesiąca. */
export const kluczPytania = (kartaId: string) => `pytanie:${kartaId}`;

/** Przelew bez kosztu (`wyjatekBezKosztu`). */
export const kluczDokumentu = (kartaId: string) => `${kluczPytania(kartaId)}:dokument`;

/** Czy zapisane klucze zamykają pozycję ze starszego miesiąca, tak jak na jego stronie. Klucz samego opisu nie zamyka odpowiedzi klienta: nie ma w nim jej karty. */
export const sprawdzonaPozycja = (w: Pick<Wyjatek, 'klucz' | 'doOpisania'>, zapisane: readonly string[]) => zapisane.some((z) => zamyka(z, w));

const kluczBezOdpowiedzi = ({ id, bruttoGr }: Pick<KosztKlienta, 'id' | 'bruttoGr'>) => `koszt:${id}:${bruttoGr ?? 'brak'}`;

const OPIS = 'opis';
/**
 * Klucz, którym opis zapisany przez biuro oznacza koszt jako sprawdzony (Z-147): taki jak z przycisku, z końcówką, po której
 * widać, że nikt nie kliknął „Sprawdzone” przy koszcie bez opisu. Nie ma w nim odpowiedzi „nie wiem”, więc ona zostawia koszt na liście.
 */
export const kluczOpisanegoKosztu = (k: Pick<KosztKlienta, 'id' | 'bruttoGr'>) => `${kluczBezOdpowiedzi(k)}:${OPIS}`;

const zamyka = (zapisany: string, w: Pick<Wyjatek, 'klucz' | 'doOpisania'>) => obejmuje(zapisany, w.klucz) && !(w.doOpisania && zapisany.split(':').includes(OPIS));

/**
 * Zapisany klucz obejmuje wyjątek o tym samym koszcie i kwocie, gdy ma wszystkie jego odpowiedzi.
 * Może mieć ich więcej: klient mógł potem odpowiedzieć inaczej, a sprawdzony koszt ma nie wracać.
 */
function obejmuje(zapisany: string, klucz: string): boolean {
  if (zapisany === klucz) return true;
  const [typ, id, kwota, ...odpowiedzi] = klucz.split(':');
  const [zTyp, zId, zKwota, ...zOdpowiedzi] = zapisany.split(':');
  return typ === 'koszt' && zTyp === typ && zId === id && zKwota === kwota && odpowiedzi.every((o) => zOdpowiedzi.includes(o));
}

/**
 * Znika sam po dodaniu kosztu. Klucz to karta pytania, więc „Sprawdzone” zamyka pozycję na stałe. Końcówka odróżnia go od „nie wiem”
 * o tej samej karcie: sprawdzone „nie wiem” nie może zamknąć rachunku, o którym klient powiedział później.
 */
function wyjatekBezKosztu(p: PrzelewBezKosztu): Wyjatek {
  const kwota = p.kwota && kwotaSlownie(p.kwota);
  const przelew = [
    p.data === null ? 'Nie znamy dnia przelewu' : `Przelew z ${formatIsoDatePl(p.data)}`,
    ...(p.kwota === null ? ['nie znamy jego kwoty'] : []),
    p.odbiorca === null ? 'wyciąg nie podał odbiorcy' : `odbiorca: ${p.odbiorca}`,
  ].join(', ');
  return {
    klucz: kluczDokumentu(p.kartaId),
    tytul:
      p.odpowiedz === 'mamRachunek'
        ? `Klient ma rachunek${kwota === null ? '' : ` na ${kwota}`}, jeszcze go nie dodał`
        : `Przelew${kwota === null ? '' : ` ${kwota}`} bez dokumentu, klient odpowiedział „Inne”`,
    powod:
      `${przelew}. ` +
      (p.okres === null
        ? WYJASNIJ
        : `Pozycja zniknie sama, gdy w kosztach będzie dokument na tę kwotę w złotych, wystawiony od ${formatIsoDatePl(p.okres.od)} do ${formatIsoDatePl(p.okres.do)} (jeden dokument na jeden przelew). Gdy dokument jest na inną kwotę albo go nie będzie, wyjaśnij to z klientem i oznacz jako sprawdzone.`),
    link: null,
  };
}

const wielka = (tekst: string) => `${tekst[0]!.toUpperCase()}${tekst.slice(1)}`;

const etykietaNieWiem = (n: NieWiem) => (n.brak === 'niezapisana' ? 'odpowiedź klienta się nie zapisała' : n.brak ? 'klient nie odpowiedział' : 'klient nie zna odpowiedzi');

const WYJASNIJ = 'Wyjaśnij to z klientem i oznacz jako sprawdzone.';

function zdanieNieWiem(n: NieWiem): string {
  const pytanie = `pytanie „${n.pytanie}”${n.szczegoly ? ` (${n.szczegoly})` : ''}`;
  if (n.brak === 'niezapisana') return `Klient odpowiedział na ${pytanie}, ale zapis się nie udał i odpowiedzi nie znamy. ${WYJASNIJ}`;
  if (n.brak === 'odlozone') return `Klient zamknął ${pytanie} bez odpowiedzi. ${WYJASNIJ}`;
  if (n.brak === 'wylaczone') return `${wielka(pytanie)} zamknęło się bez odpowiedzi, bo pytania do klienta zostały wyłączone. ${WYJASNIJ}`;
  return n.brak ? `Na ${pytanie} klient nie odpowiedział w terminie. ${WYJASNIJ}` : `Na ${pytanie} klient odpowiedział „Nie wiem, zapytaj biuro”.`;
}
