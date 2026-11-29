import { czyDzien, rokDnia } from '@/lib/kadry/rachunek/data-przychodu';
import type { TypUmowy } from '@/lib/kadry/rachunek/typy';
import { rachunekSpojny, type RachunekZatwierdzony } from '@/lib/kadry/zus/deklaracja';
import { MIESIECY_W_ROKU } from './parametry';

/**
 * Dokumenty roczne za zlecenia i dzieła (plan kadr i płac, K6): PIT-11 na
 * osobę i PIT-4R dla płatnika, liczone z ZATWIERDZONYCH rachunków roku (K4).
 * Czyste funkcje, bez bazy; baza i plik są w `plik.ts` i `xml.ts`.
 *
 * - I-8: PIT-4R = suma zaliczek roku z rachunków, PIT-11 osoby = suma jej
 *   rachunków. Sumy idą dwiema drogami: wprost po rachunkach (PIT-4R) i po
 *   gotowych PIT-11 (`sprawdzSumy`); rozbieżność co do grosza blokuje plik.
 * - I-5: rok dokumentu to rok daty przychodu rachunku, zgodny z rokiem, na
 *   którego parametrach rachunek policzono. Zaliczka należy do miesiąca
 *   przychodu (z pamięci, do potwierdzenia przy odczycie wzoru PIT-4R).
 * - I-6: rachunek korygujący zastępuje pierwotny. Korekta z innego roku niż
 *   poprawiany rachunek albo poprawiająca rachunek spoza wczytanych: odmowa
 *   (dokument roku poprzedniego wymaga decyzji księgowej).
 * - Zakres: zlecenie i dzieło; tytuły (zlecenie, dzieło) liczone osobno.
 *   Rachunek z przychodem zwolnionym z podatku (ulga dla młodych): odmowa,
 *   bo układu tych pozycji w druku nie zgadujemy (I-9).
 * - Dochód = przychód minus koszty uzyskania (z rachunku).
 * Teksty bez cyfr i bez porad (D8, I-15). Ten moduł niczego nie zapisuje.
 */

export type RodzajDokumentuRocznego = 'zasadnicza' | 'korygujaca';

export type PowodOdmowyPit =
  | 'kadry_wylaczone'
  | 'zle_dane_wejscia'
  | 'brak_rachunkow'
  | 'rachunek_niespojny'
  | 'suma_niezgodna'
  | 'ulga_dla_mlodych'
  | 'korekta_inny_rok'
  | 'brak_schematu'
  | 'niesprawdzony_schemat'
  | 'brak_pesel'
  | 'za_duzo_rachunkow'
  | 'dane_platnika'
  | 'blad_bazy'
  | 'brak_klucza';

export interface OdmowaPit {
  powod: PowodOdmowyPit;
  /** Dla klienta: nazwa dokumentu i co zrobić. */
  komunikat: string;
  /** Dla operatora: gdzie to uzupełnić. */
  operator: string;
}

export interface SumyPit {
  przychodGr: number;
  kosztyGr: number;
  dochodGr: number;
  skladkiSpoleczneGr: number;
  skladkaZdrowotnaGr: number;
  zaliczkaGr: number;
}

export interface TytulPit11 extends SumyPit {
  typUmowy: TypUmowy;
  rachunki: string[];
}

export interface Pit11 {
  osobaId: string;
  tytuly: TytulPit11[];
  razem: SumyPit;
}

export interface Pit4r {
  liczbaPodatnikow: number;
  przychodGr: number;
  /** Zaliczki wg miesiąca przychodu; indeks 0 to styczeń. */
  zaliczkiMiesiaceGr: number[];
  zaliczkiRazemGr: number;
  zaliczkiWgUmowyGr: Record<TypUmowy, number>;
}

export interface DokumentyRoczne {
  rok: number;
  rodzaj: RodzajDokumentuRocznego;
  pit11: Pit11[];
  pit4r: Pit4r;
}

export type WynikRoczne = { ok: true; dokumenty: DokumentyRoczne } | { ok: false; odmowa: OdmowaPit };

export interface WejscieRoczne {
  rok: number;
  rodzaj: RodzajDokumentuRocznego;
  /** Wszystkie ZATWIERDZONE rachunki (wystarczą roku dokumentu; korekty z innych lat wykryte po odwołaniu). */
  rachunki: readonly RachunekZatwierdzony[];
}

const DOKUMENT = 'Informacja roczna o dochodach i deklaracja o zaliczkach';
const OPERATOR_SCHEMAT =
  'Schematy XSD ministerstwa nie są w repo: lib/kadry/pit/parametry.ts (przestrzeń nazw i wersja), mapowanie elementów w lib/kadry/pit/xml.ts, podpis w polu sprawdzila po wczytaniu pliku w bramce e-Deklaracji (robi człowiek, plan kadr, sekcja o tym, co czeka na ludzi).';

const TEKSTY: Record<PowodOdmowyPit, { komunikat: string; operator: string }> = {
  kadry_wylaczone: {
    komunikat: `${DOKUMENT} nie powstała: moduł kadr i płac nie jest u Ciebie włączony.`,
    operator: 'Wiersz kadryEnabled w global_feature_flags (lib/kadry/wylacznik.ts); włącza operator po spełnieniu bramy dla klientów (plan kadr, sekcja o wyłączniku).',
  },
  zle_dane_wejscia: {
    komunikat: `${DOKUMENT} nie powstała: wybierz rok i rodzaj dokumentu (zasadniczy albo korygujący).`,
    operator: 'Rok i rodzaj z formularza; błąd po stronie wywołania, nie danych klienta.',
  },
  brak_rachunkow: {
    komunikat: `${DOKUMENT} nie powstała: w wybranym roku nie ma zatwierdzonych rachunków do umów zlecenia i o dzieło (albo wskazana osoba ich nie ma). Zatwierdź rachunki albo wybierz inny rok.`,
    operator: 'Tabela kadry_rachunki (status zatwierdzony, rok z daty przychodu); osoba po osoba_id.',
  },
  rachunek_niespojny: {
    komunikat: `${DOKUMENT} nie powstała: jeden z rachunków tego roku ma kwoty albo rok, które do siebie nie pasują. Nie wpisuj ich ręcznie, napisz do wsparcia FaktWay.`,
    operator: 'Wiersz kadry_rachunki (service_role, odczyt): netto różne od przychodu minus składki, zdrowotna i zaliczka, koszty większe od przychodu, kwota nie jest liczbą całkowitą groszy albo rok wyniku różny od roku daty przychodu. Przyczyną bywa ręczna zmiana wiersza.',
  },
  suma_niezgodna: {
    komunikat: `${DOKUMENT} nie powstała: sumy kontrolne nie zgadzają się z rachunkami. Nie wpisuj ich ręcznie, napisz do wsparcia FaktWay.`,
    operator: 'Błąd agregacji w lib/kadry/pit/roczne.ts (suma po rachunkach różna od sumy po dokumentach osób); zgłoś z rokiem i firmą, bez danych osobowych.',
  },
  ulga_dla_mlodych: {
    komunikat: `${DOKUMENT} nie powstała: w tym roku jest rachunek z przychodem zwolnionym z podatku, a plik jeszcze tego nie obsługuje. Wpisz te dokumenty w bramce e-Deklaracji ręcznie.`,
    operator: 'Rachunek K3 z kwotą zwolnioną z podatku (ulga dla młodych): układ pozycji w druku wymaga decyzji księgowej; PR do lib/kadry/pit/roczne.ts i xml.ts.',
  },
  korekta_inny_rok: {
    komunikat: `${DOKUMENT} nie powstała: w tym roku jest rachunek korygujący, który poprawia rachunek z innego roku (albo takiego, którego nie widzimy wśród rachunków roku). Plik jeszcze nie obsługuje takiej korekty. Wpisz dokumenty w bramce e-Deklaracji ręcznie.`,
    operator: 'Korekta międzyletnia wymaga dokumentu korygującego za rok pierwotny i decyzji księgowej; poza zakresem K6.',
  },
  brak_schematu: {
    komunikat: `${DOKUMENT} jest policzona, ale plik dla bramki e-Deklaracji jeszcze nie jest dostępny. Przepisz kwoty do bramki ręcznie.`,
    operator: OPERATOR_SCHEMAT,
  },
  niesprawdzony_schemat: {
    komunikat: `${DOKUMENT} jest policzona, ale plik czeka na sprawdzenie wczytaniem w bramce e-Deklaracji. Przepisz kwoty do bramki ręcznie.`,
    operator: OPERATOR_SCHEMAT,
  },
  brak_pesel: {
    komunikat: `${DOKUMENT} nie powstała: zleceniobiorca w tym roku nie ma numeru PESEL w karcie. Uzupełnij kartę albo wpisz tę informację w bramce e-Deklaracji ręcznie.`,
    operator: 'Cudzoziemiec z samym dokumentem wymaga innego pola w druku; poza zakresem tego kroku.',
  },
  za_duzo_rachunkow: {
    komunikat: `${DOKUMENT} nie powstała: w tym roku jest zbyt wiele rachunków do jednoczesnego przetworzenia. Napisz do wsparcia FaktWay.`,
    operator: 'LIMIT_RACHUNKOW_ROKU w lib/kadry/zus/parametry.ts; przetwarzanie osoba po osobie zamiast całego roku.',
  },
  dane_platnika: {
    komunikat: `${DOKUMENT} nie powstała: brakuje danych firmy, NIP ma zły format albo nie ma kodu urzędu skarbowego. Wpisz w ustawieniach firmy nazwę, NIP jako same cyfry (bez myślników i bez prefiksu kraju) oraz kod urzędu skarbowego.`,
    operator: 'Tabela tenants: kolumny nip, name i tax_office_code (cztery cyfry).',
  },
  blad_bazy: {
    komunikat: `${DOKUMENT} nie powstała: nie udało się odczytać danych. Spróbuj ponownie za chwilę.`,
    operator: 'Sprawdź błąd w logach aplikacji i tabele kadry_rachunki, kadry_osoby, tenants (service_role), runbook docs/runbooks/wdrozenie-produkcji.md.',
  },
  brak_klucza: {
    komunikat: `${DOKUMENT} nie powstała: nie możemy teraz bezpiecznie odczytać danych zleceniobiorców. Spróbuj później albo napisz do wsparcia FaktWay.`,
    operator: 'Klucz KADRY_DANE_OSOBOWE_KEY (docs/runbooks/rotacja-kluczy.md).',
  },
};

export function odmowaPit(powod: PowodOdmowyPit): OdmowaPit {
  return { powod, ...TEKSTY[powod] };
}

const DZIEN_PIERWSZY = `-${'1'.padStart(2, '0')}-${'1'.padStart(2, '0')}`;
const WZORZEC_ROKU = 'RRRR';

/** Rok dokumentu: liczba całkowita o czterech cyfrach, będąca prawdziwym rokiem kalendarza. */
export function czyRok(rok: number): boolean {
  return Number.isInteger(rok) && String(rok).length === WZORZEC_ROKU.length && czyDzien(`${rok}${DZIEN_PIERWSZY}`);
}

function miesiacIndeks(dzien: string): number {
  return Number(dzien.split('-')[1]) - 1;
}

function pustaSuma(): SumyPit {
  return { przychodGr: 0, kosztyGr: 0, dochodGr: 0, skladkiSpoleczneGr: 0, skladkaZdrowotnaGr: 0, zaliczkaGr: 0 };
}

function dodaj(s: SumyPit, r: RachunekZatwierdzony): void {
  const w = r.wynik;
  s.przychodGr += w.przychodGr;
  s.kosztyGr += w.kosztyGr;
  s.dochodGr += w.przychodGr - w.kosztyGr;
  s.skladkiSpoleczneGr += w.emerytalnaGr + w.rentowaGr + w.chorobowaGr;
  s.skladkaZdrowotnaGr += w.zdrowotnaGr;
  s.zaliczkaGr += w.zaliczkaGr;
}

function rowne(a: SumyPit, b: SumyPit): boolean {
  return (
    a.przychodGr === b.przychodGr &&
    a.kosztyGr === b.kosztyGr &&
    a.dochodGr === b.dochodGr &&
    a.skladkiSpoleczneGr === b.skladkiSpoleczneGr &&
    a.skladkaZdrowotnaGr === b.skladkaZdrowotnaGr &&
    a.zaliczkaGr === b.zaliczkaGr
  );
}

function sumaTytulow(t: readonly SumyPit[]): SumyPit {
  const s = pustaSuma();
  for (const x of t) {
    s.przychodGr += x.przychodGr;
    s.kosztyGr += x.kosztyGr;
    s.dochodGr += x.dochodGr;
    s.skladkiSpoleczneGr += x.skladkiSpoleczneGr;
    s.skladkaZdrowotnaGr += x.skladkaZdrowotnaGr;
    s.zaliczkaGr += x.zaliczkaGr;
  }
  return s;
}

function sumaTablicy(t: readonly number[]): number {
  return t.reduce((s, x) => s + x, 0);
}

/**
 * I-8: drugi rachunek sum z gotowych dokumentów. Odmowa, gdy PIT-4R różni się
 * od sumy po PIT-11 co do grosza (przychód, zaliczki razem, w miesiącach i
 * wg umowy), gdy PIT-11 osoby różni się od sumy jej tytułów albo dochód
 * nie jest przychodem minus koszty.
 */
export function sprawdzSumy(d: DokumentyRoczne): OdmowaPit | null {
  const niezgodna = odmowaPit('suma_niezgodna');
  const calosc = pustaSuma();
  for (const p of d.pit11) {
    const z = sumaTytulow(p.tytuly);
    if (!rowne(z, p.razem)) return niezgodna;
    if (p.razem.dochodGr !== p.razem.przychodGr - p.razem.kosztyGr) return niezgodna;
    for (const t of p.tytuly) if (t.dochodGr !== t.przychodGr - t.kosztyGr) return niezgodna;
    calosc.przychodGr += p.razem.przychodGr;
    calosc.zaliczkaGr += p.razem.zaliczkaGr;
  }
  const r = d.pit4r;
  const zgodne =
    r.liczbaPodatnikow === d.pit11.length &&
    r.przychodGr === calosc.przychodGr &&
    r.zaliczkiRazemGr === calosc.zaliczkaGr &&
    r.zaliczkiMiesiaceGr.length === MIESIECY_W_ROKU &&
    sumaTablicy(r.zaliczkiMiesiaceGr) === r.zaliczkiRazemGr &&
    r.zaliczkiWgUmowyGr.zlecenie + r.zaliczkiWgUmowyGr.dzielo === r.zaliczkiRazemGr;
  return zgodne ? null : niezgodna;
}

export function przygotujDokumentyRoczne(wejscie: WejscieRoczne): WynikRoczne {
  const { rok, rodzaj } = wejscie;
  if (!czyRok(rok) || (rodzaj !== 'zasadnicza' && rodzaj !== 'korygujaca')) {
    return { ok: false, odmowa: odmowaPit('zle_dane_wejscia') };
  }
  const wRoku = (r: RachunekZatwierdzony): boolean => czyDzien(r.dataPrzychodu) && rokDnia(r.dataPrzychodu) === rok;

  // Korekta przenosząca rachunek między latami albo poprawiająca nieznany rachunek: odmowa (I-6).
  const poId = new Map(wejscie.rachunki.map((r) => [r.rachunekId, r]));
  for (const r of wejscie.rachunki) {
    if (!r.korygujeId) continue;
    const pierwotny = poId.get(r.korygujeId);
    if (!pierwotny) {
      if (wRoku(r)) return { ok: false, odmowa: odmowaPit('korekta_inny_rok') };
      continue;
    }
    if (wRoku(r) !== wRoku(pierwotny)) return { ok: false, odmowa: odmowaPit('korekta_inny_rok') };
  }

  const zastapione = new Set(wejscie.rachunki.map((r) => r.korygujeId).filter((id): id is string => id !== null));
  const aktywne = wejscie.rachunki.filter((r) => wRoku(r) && !zastapione.has(r.rachunekId));
  if (aktywne.length === 0) return { ok: false, odmowa: odmowaPit('brak_rachunkow') };

  const poOsobach = new Map<string, Map<TypUmowy, TytulPit11>>();
  const miesiace = Array.from({ length: MIESIECY_W_ROKU }, () => 0);
  const wgUmowy: Record<TypUmowy, number> = { zlecenie: 0, dzielo: 0 };
  let przychodGr = 0;
  let zaliczkiRazemGr = 0;

  for (const r of aktywne) {
    const w = r.wynik;
    if (!rachunekSpojny(w) || !Number.isSafeInteger(w.kosztyGr) || w.kosztyGr < 0 || w.kosztyGr > w.przychodGr) {
      return { ok: false, odmowa: odmowaPit('rachunek_niespojny') };
    }
    if (w.rok !== rok || w.dataPrzychodu !== r.dataPrzychodu) return { ok: false, odmowa: odmowaPit('rachunek_niespojny') };
    if (!Number.isSafeInteger(w.zwolnionyZPitGr) || w.zwolnionyZPitGr < 0) return { ok: false, odmowa: odmowaPit('rachunek_niespojny') };
    if (w.zwolnionyZPitGr > 0) return { ok: false, odmowa: odmowaPit('ulga_dla_mlodych') };

    const tytuly = poOsobach.get(r.osobaId) ?? new Map<TypUmowy, TytulPit11>();
    const t = tytuly.get(r.typUmowy) ?? { typUmowy: r.typUmowy, ...pustaSuma(), rachunki: [] };
    dodaj(t, r);
    t.rachunki.push(r.rachunekId);
    tytuly.set(r.typUmowy, t);
    poOsobach.set(r.osobaId, tytuly);

    // Pierwsza droga sum PIT-4R: wprost po rachunkach, bez pośrednictwa PIT-11.
    przychodGr += w.przychodGr;
    zaliczkiRazemGr += w.zaliczkaGr;
    miesiace[miesiacIndeks(r.dataPrzychodu)] += w.zaliczkaGr;
    wgUmowy[r.typUmowy] += w.zaliczkaGr;
  }

  const pit11: Pit11[] = [];
  for (const [osobaId, tytuly] of poOsobach) {
    const lista = [...tytuly.values()].sort((a, b) => (a.typUmowy < b.typUmowy ? 1 : -1));
    pit11.push({ osobaId, tytuly: lista, razem: sumaTytulow(lista) });
  }

  const dokumenty: DokumentyRoczne = {
    rok,
    rodzaj,
    pit11,
    pit4r: { liczbaPodatnikow: pit11.length, przychodGr, zaliczkiMiesiaceGr: miesiace, zaliczkiRazemGr, zaliczkiWgUmowyGr: wgUmowy },
  };
  const niezgodna = sprawdzSumy(dokumenty);
  if (niezgodna) return { ok: false, odmowa: niezgodna };
  return { ok: true, dokumenty };
}
