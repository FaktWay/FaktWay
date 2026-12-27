/**
 * Dane ekranu „Miesiąc klienta” (Z-029): jedna firma, jeden miesiąc.
 *
 * Klient z sesji z tą firmą w nagłówku, bez zmiany aktywnej firmy w ciasteczku.
 * Najpierw `moi_klienci_biura()` (00244): firma, której zalogowany nie prowadzi
 * w biurze z aktywnym membership, nie daje żadnego innego odczytu.
 * Każda część ma własny wynik: awaria jednej to brak w jej wierszu, a nie zero.
 */

import { isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';

import { ID_ODPOWIEDZI } from '@/lib/api/mobile/kontrakt-pytania';
import { dziennikPamietaOd } from '@/lib/audit/retencja';
import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { czytajZapisaneDokumenty, type ZapisaneDokumenty } from '@/lib/biuro/dokumenty-po-zatwierdzeniu';
import { czytajKontroleJpk, type KontrolaJpkMiesiaca } from '@/lib/biuro/kontrola-jpk-zapis';
import { czytajWpisaneKwoty, type KwotaBiura } from '@/lib/biuro/kwota-biura';
import { BEZ_WYLICZENIA, type WyliczenieKlienta, type ZaliczkiBezDnia } from '@/lib/biuro/kwoty-miesiaca';
import { czytajPoprzednioZaplacone, czytajWyslaneKwoty, czytajZatwierdzoneKwoty, type BiuroKwotaRow, type PoprzedniaZaplataRow } from '@/lib/biuro/kwoty-zapis';
import { partiami } from '@/lib/biuro/partiami';
import { firmyZKontemKlienta } from '@/lib/biuro/powiadomienia';
import { poczatekPrzychodu, type PrzychodOdStycznia } from '@/lib/biuro/przychod-od-stycznia';
import type { BiuroMiesiacRow, BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import { czytajStanMiesiaca } from '@/lib/biuro/stan-miesiaca-odczyt';
import { miesiacPytania, opisPytania, trescPytania, type KosztTresci, type OpisPytania } from '@/lib/biuro/tresc-pytania';
import { kluczDokumentu, kluczKosztu, kluczPytania, kosztyDoOpisania, PROGI } from '@/lib/biuro/wyjatki';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { hasCategory } from '@/lib/categorization';
import { isAlwaysAskCategory } from '@/lib/categorization/always-ask';
import { czyReprezentacja } from '@/lib/categorization/kpir-cost';
import { kpirSaleEventDate } from '@/lib/categorization/kpir-revenue';
import { expenseAmountsCurrency } from '@/lib/expenses/amount-currency';
import { czytajZgody, odpowiedzZeZgody, zgodaZamkniecia, type Zgoda } from '@/lib/biuro/zgody-odpowiedzi';
import { nip10 } from '@/lib/expenses/document-identity';
import { monthRange, shiftMonth } from '@/lib/expenses/month';
import { ocrAmountsAwaitingPln } from '@/lib/expenses/ocr-currency-review';
import { stanyPojazdow } from '@/lib/expenses/pojazd-z-ue';
import { bezUwag, KLUCZ_UWAG, uwagiKosztu } from '@/lib/expenses/uwagi-odczytu';
import type { StanZakupu } from '@/lib/expenses/srodek-trwaly';
import { srodkiTrwale } from '@/lib/expenses/srodek-trwaly-dane';
import { outgoingRowToPln } from '@/lib/exports/currency-guard';
import type { FloProposalRow } from '@/lib/flo/db-types';
import {
  brakOdpowiedzi, czyPytanieDoKlienta, czytajZgodyPrzerwanych, jakbyZUwaga, NIE_WIEM, RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE, type BrakOdpowiedzi, type KosztPytania,
} from '@/lib/flo/functions/pytanie-klienta';
import { maWyborOdpowiedzi } from '@/lib/flo/proposals';
import { addDaysToIsoDate, todayInWarsaw } from '@/lib/format/warsaw-date';
import { okresKosztow, przelewyBezKosztu } from '@/lib/import/bank/bez-dokumentu';
import { groszeZBazy, parseBankOperationsRpc } from '@/lib/import/bank/ekran';
import { KOLUMNA_NUMERU_Z_ORYGINALU, numerDokumentu } from '@/lib/import/numer-z-importu';
import { readTenantBusinessStart } from '@/lib/invoices/business-start';
import { fetchSettledAdvancesTotals } from '@/lib/invoices/settled-advances';
import { requireConfiguredKsefEnvironment } from '@/lib/ksef/claim-environment';
import { rodzajFaktury } from '@/lib/ksiegowosc/ewidencja-dane';
import { czytajWersjeProfilu, type Forma } from '@/lib/ksiegowosc/profil';
import { wersjaMiesiaca } from '@/lib/ksiegowosc/ten-miesiac';
import { czytajTenMiesiac, miesiacZakonczony } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { czytajZaliczkiBezDnia } from '@/lib/ksiegowosc/zaliczki';
import { STORED_GROSS_COLUMNS } from '@/lib/ocr/currency';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { readAllById } from '@/lib/pagination/keyset';
import { isUuid } from '@/lib/supabase/active-org';
import { createClientForOrg } from '@/lib/supabase/server';
import type { Json } from '@/types/database';

/** `awaria`: odczyt się nie udał, więc nie wiadomo; bez niej `komunikat` to stan firmy, np. wyłączony moduł. */
export type Odczyt<T> = { ok: true; dane: T } | { ok: false; komunikat: string; awaria?: true };

export interface KosztKlienta {
  id: string;
  dataWystawienia: string;
  dostawca: string;
  /** Dziesięć cyfr albo `null` (brak NIP-u, numer zagraniczny). */
  nip: string | null;
  /** Kwota z bazy w walucie `waluta`; `null`, gdy nieczytelna. */
  bruttoGr: number | null;
  /** `PLN` także po przeliczeniu kursem; inny kod to kwota bez kursu, `null` to waluta nieznana. */
  waluta: string | null;
  opisany: boolean;
  /** Czytelne zdjęcie z kategorią, do którego program nie ma uwag (Z-162): nieopisane, ale nikt nie musi na nie odpowiadać. Brak pola: są uwagi albo nie wiadomo. */
  bezUwag?: true;
  /** Zakup powyżej 10 000 zł (Z-106): czeka na decyzję albo już ją ma. Bez pola: próg go nie dotyczy. */
  srodekTrwaly?: { stan: StanZakupu; korekta: boolean };
  utworzono: string;
  /** Połączone z nim kopie z tego samego miesiąca, np. zdjęcie (Z-149): jako osobnych kosztów ich nie ma. */
  kopie: Pick<KosztKlienta, 'id' | 'utworzono' | 'bruttoGr' | 'waluta'>[];
}

export interface PytanieKlienta {
  id: string;
  kosztId: string | null;
  utworzono: string;
}

/** Pytanie z tego miesiąca, z którym zostaje biuro: odpowiedź „Nie wiem, zapytaj biuro”, żadna albo niezapisana. */
export interface NieWiem extends OpisPytania {
  kartaId: string;
  /** Tylko bez odpowiedzi (Z-124). */
  brak?: BrakOdpowiedzi;
  kosztId: string | null;
}

/** Przelew, przy którym klient odpowiedział „mam rachunek” albo „Inne”, a kosztu na tę kwotę jeszcze nie ma (Z-165). */
export interface PrzelewBezKosztu {
  kartaId: string;
  odpowiedz: 'mamRachunek' | 'inne';
  /** `null` w tym i w następnych polach: karta tego nie podaje. */
  kwota: { kwotaGr: number; waluta: string } | null;
  odbiorca: string | null;
  data: string | null;
  /** Dni wystawienia, z których koszt zamknie tę pozycję; `null`: przelew nie w złotych, bez dnia albo bez kwoty, więc zamyka go tylko „Sprawdzone”. */
  okres: { od: string; do: string } | null;
}

export interface SumaSprzedazy {
  liczba: number;
  /** Netto w złotych: korekta jako różnica, faktura rozliczeniowa bez zaliczek. */
  nettoGr: number;
  /** Bez znanej kwoty w złotych: są w `liczba`, nie ma ich w `nettoGr`. */
  bezKwoty: number;
  /** Wysłane, offline albo odrzucone: bez przyjęcia w KSeF, poza `liczba` i sumą. */
  nieprzyjete: number;
}

/** Przyjęta faktura z datą wystawienia w miesiącu, ta sama, którą liczy `SumaSprzedazy`. */
export interface FakturaMiesiaca {
  id: string;
  numer: string;
  dataWystawienia: string;
  /** Netto w złotych jak w `SumaSprzedazy.nettoGr`; `null`: bez znanej kwoty w złotych. */
  nettoGr: number | null;
  utworzono: string;
}

export interface FakturaDoObejrzenia {
  id: string;
  numer: string;
  dataWystawienia: string;
  /** Różnica netto w walucie `waluta`; `null`, gdy import nie ustalił kwot. */
  nettoGr: number | null;
  waluta: string;
}

/** Przyjęta korekta sprzedaży bez `correction_cause` (00222). Moduł daje przy niej brak z pytaniem (Z-076); tu zostaje tylko w skrócie ekranu, który zatwierdzenie porównuje z danymi (`skrotMiesiaca`). */
export type KorektaBezPrzyczyny = FakturaDoObejrzenia;
/**
 * Wystawiona, ale nieprzyjęta w KSeF (czeka, offline, odrzucona; `szkic: null`): moduł jej nie liczy. Szkic jest tu tylko wtedy,
 * gdy wrócił z nieudanej wysyłki (`cofniety`) albo jest tak stary, że już tego nie wiadomo (`dawny`, Z-121).
 */
export type FakturaBezPrzyjecia = FakturaDoObejrzenia & { szkic: 'cofniety' | 'dawny' | null };

/** Ostatnia zatwierdzona wersja kwot miesiąca. */
export interface ZatwierdzoneKwoty {
  kto: string;
  kiedy: string;
  kwoty: BiuroKwotaRow[];
  /** Dokumenty, które biuro miało wtedy na ekranie (Z-149). */
  dokumenty: ZapisaneDokumenty;
}

export interface WplatyMiesiaca {
  czekaja: number;
  rozliczone: number;
  /** Baza oddaje najwyżej 300 czekających i 50 rozstrzygniętych; `false`: liczba może być za mała. */
  czekajaKomplet: boolean;
  rozliczoneKomplet: boolean;
}

export interface FirmaKlientaBiura {
  nazwa: string;
  /** `ksef_podlaczony` z 00254: prawda także u klienta biura pokazowego, który celowo nie ma danych dostępowych (Z-026). */
  ksefPodlaczony: boolean;
  /** `ksef_certyfikat_wygasl_o` z 00254: chwila wygaśnięcia, `null` przy ważnym certyfikacie i bez jego daty. */
  certyfikatWygaslO: string | null;
}

export interface SprzedazMiesiaca {
  miesiac: SumaSprzedazy;
  poprzedni: SumaSprzedazy;
  faktury: FakturaMiesiaca[];
  korektyBezPrzyczyny: KorektaBezPrzyczyny[];
  /** Z dniem przychodu od 1 stycznia do końca miesiąca, bo składka zdrowotna zależy od przychodu od początku roku. U spółki pusta. */
  bezPrzyjeciaWRoku: FakturaBezPrzyjecia[];
}

export interface DaneKlienta {
  miesiac: string;
  rodzaj: BiuroKlientRow['rodzaj'];
  /** Biuro, które teraz prowadzi firmę. */
  biuroId: string;
  firma: Odczyt<FirmaKlientaBiura>;
  /** `null`: spółka albo działalność bez ustawień podatkowych na ten miesiąc. `bez_modulu`: formy nie czytamy. */
  forma: Odczyt<Forma | 'bez_modulu' | null>;
  koszty: Odczyt<{ miesiac: KosztKlienta[]; historia: KosztKlienta[] }>;
  sprzedaz: Odczyt<SprzedazMiesiaca>;
  pytania: Odczyt<PytanieKlienta[]>;
  nieWiem: Odczyt<NieWiem[]>;
  bezKosztu: Odczyt<PrzelewBezKosztu[]>;
  bank: Odczyt<WplatyMiesiaca>;
  /** `null` dla spółki: składek właściciela działalności jej nie liczymy. Wyłączony moduł to udany odczyt z „brakiem” `BEZ_WYLICZENIA`. */
  wyliczenie: Odczyt<WyliczenieKlienta | null>;
  /** Składki wpisane przez to biuro z jego programu (Z-103); u spółki puste. */
  kwotyBiura: Odczyt<KwotaBiura[]>;
  zapis: Odczyt<BiuroMiesiacRow | null>;
  /** `null`: miesiąca nikt jeszcze nie zatwierdził. */
  zatwierdzone: Odczyt<ZatwierdzoneKwoty | null>;
  /** Biuro cofnęło komplet dokumentów już po zatwierdzeniu (Z-177). Czytane tylko bez KSeF i bez kompletu; poza tym zawsze `false`. */
  kompletCofniety: Odczyt<boolean>;
  /** `null`: pliku JPK_V7M za ten miesiąc nikt jeszcze nie sprawdzał. */
  kontrolaJpk: Odczyt<KontrolaJpkMiesiaca | null>;
  /** Co ma teraz klient: ostatnia wysłana wersja, także poprzedniego biura (Z-126). Pusta: niczego nie dostał. */
  wyslane: Odczyt<BiuroKwotaRow[]>;
  /** Zapłaty kwot innych niż te z `wyslane`, oznaczone przed poprawką (Z-144): najwyżej jedna, ostatnia, na składkę. */
  wczesniejZaplacone: Odczyt<PoprzedniaZaplataRow[]>;
  /** Czy ktoś spoza biura ma konto z dostępem do firmy, czyli zobaczy kwoty (Z-145). */
  klientMaKonto: Odczyt<boolean>;
}

/**
 * Sprawa z miesiąca przed wybranym (Z-168, Z-174): w swoim miesiącu stoi jako pytanie do klienta (`klucz: null`)
 * albo jako pozycja „Do obejrzenia” z tym kluczem, którą zamyka „Sprawdzone” zapisane w tamtym miesiącu.
 */
export interface StarszaSprawa {
  miesiac: string;
  klucz: string | null;
  /** Koszt bez opisu: zamyka go to samo co na stronie jego miesiąca (`Wyjatek.doOpisania`). */
  doOpisania?: true;
  /** Klienta nikt o nią nie pytał, więc liczy się tylko w miesiącu, który prowadzi biuro. Inaczej wróciłyby wszystkie nieopisane koszty sprzed biura. */
  bezPytania?: true;
}
/** `niepelne`: części nie udało się odczytać, więc spraw może być więcej. */
export interface OdczytStarszych {
  sprawy: StarszaSprawa[];
  niepelne: boolean;
  /** Przyjęta sprzedaż poprzedniego miesiąca; `null`: nie wiadomo. Wcześniejszej „Dziś” nie czyta. */
  fakturyPoprzedniego: FakturaMiesiaca[] | null;
}

/** Z tego wynika stan miesiąca (`stan-klienta.ts`) i to, czy da się go zatwierdzić (`przeszkody`). Kontrola JPK zmienia tylko stan. */
export type DaneStanu = Omit<DaneKlienta, 'forma' | 'bank' | 'wyslane' | 'wczesniejZaplacone' | 'klientMaKonto'>;

/** Firma na liście wielu firm: „Dziś” pokazuje też sprawy ze starszych miesięcy. */
export type DaneNaLiscie = DaneStanu & { starsze: OdczytStarszych };

/** Tyle wystarcza, żeby sprawdzić, czy zatwierdzone kwoty są nadal aktualne (`powodPonowienia`). */
export type ZatwierdzonyMiesiac = Pick<DaneKlienta, 'miesiac' | 'biuroId' | 'koszty' | 'sprzedaz' | 'wyliczenie' | 'kwotyBiura' | 'zatwierdzone'>;

/** Do wysłania kwot (Z-054): także sprawdzone wyjątki, bo faktura spoza wyliczenia nie zmienia kwoty (`sprzedazDoSprawdzenia`). */
export type MiesiacDoWysylki = ZatwierdzonyMiesiac & Pick<DaneKlienta, 'rodzaj' | 'zapis'>;

export type WynikMiesiacaKlienta = { ok: true; dane: DaneKlienta } | { ok: false; powod: 'brak_dostepu' | 'odczyt' };

type FirmaBiura = Pick<BiuroKlientRow, 'tenant_id' | 'biuro_id' | 'rodzaj'>;
type Odmowa = { ok: false; powod: 'brak_dostepu' | 'odczyt' };
type Klient = { client: SupabaseClient; userId: string; biuroId: string; rodzaj: BiuroKlientRow['rodzaj'] };

export type OtwartyKlient = ({ ok: true } & Klient) | Odmowa;

/** Zalogowany i firmy, które prowadzi w biurze z aktywnym membership; z `tenantId` tylko ta jedna. */
async function firmyZalogowanego(client: SupabaseClient, tenantId?: string): Promise<{ ok: true; userId: string; firmy: FirmaBiura[] } | Odmowa> {
  try {
    const { data: sesja, error: bladSesji } = await client.auth.getUser();
    // Awaria logowania to nie brak dostępu.
    if (bladSesji && (isAuthRetryableFetchError(bladSesji) || (bladSesji.status ?? 0) >= 500)) throw bladSesji;
    if (bladSesji || !sesja.user) return { ok: false, powod: 'brak_dostepu' };
    const zapytanie = client.rpc('moi_klienci_biura');
    const { data, error } = await (tenantId === undefined ? zapytanie : zapytanie.eq('tenant_id', tenantId));
    if (error) throw new Error(error.message);
    if (!Array.isArray(data)) throw new Error('odpowiedź funkcji nie jest listą');
    return { ok: true, userId: sesja.user.id, firmy: data as FirmaBiura[] };
  } catch (e) {
    console.error('[biuro] miesiąc klienta, dostęp:', e instanceof Error ? e.message : e);
    return { ok: false, powod: 'odczyt' };
  }
}

const klientFirmy = async (tenantId: string) => (await createClientForOrg(tenantId)) as unknown as SupabaseClient;

/** Klient sesji z firmą w nagłówku, gdy zalogowany prowadzi ją w biurze i ma w niej aktywne membership. */
export async function otworzKlienta(tenantId: string): Promise<OtwartyKlient> {
  if (!isUuid(tenantId)) return { ok: false, powod: 'brak_dostepu' };
  const client = await klientFirmy(tenantId);
  const moje = await firmyZalogowanego(client, tenantId);
  if (!moje.ok) return moje;
  const firma = moje.firmy.find((f) => f.tenant_id === tenantId);
  return firma ? { ok: true, client, userId: moje.userId, biuroId: firma.biuro_id, rodzaj: firma.rodzaj } : { ok: false, powod: 'brak_dostepu' };
}

const KWOTY_NIEODCZYTANE = 'Nie udało się odczytać zatwierdzonych kwot.';

/** `miesiac` po `miesiacBiura`; flagę panelu sprawdza strona (`wymagajDostepuDoBiura`). */
export async function czytajMiesiacKlienta(tenantId: string, miesiac: string, teraz: Date = new Date()): Promise<WynikMiesiacaKlienta> {
  const otwarty = await otworzKlienta(tenantId);
  if (!otwarty.ok) return otwarty;
  const { client, rodzaj } = otwarty;
  const wyslaneKwoty = czytajWyslane(client, tenantId, miesiac, rodzaj);
  const [{ stan }, forma, bank, wyslane, wczesniejZaplacone, klientMaKonto, kontrolaJpk] = await Promise.all([
    czytajDaneStanu(otwarty, tenantId, miesiac, teraz, () => czytajFirme(client, tenantId, miesiac)),
    czytajForme(client, tenantId, miesiac, rodzaj),
    czesc('bank', 'Nie udało się odczytać wpływów z wyciągów.', () => czytajWplaty(client, miesiac)),
    wyslaneKwoty,
    czesc('wcześniejsze zapłaty', 'Nie udało się sprawdzić, czy klient zapłacił wcześniej inną kwotę.', async () => czytajWczesniejZaplacone(client, miesiac, await wyslaneKwoty)),
    // Dostęp zalogowanego do tej firmy sprawdził wyżej `otworzKlienta`.
    czesc('konto klienta', 'Nie udało się sprawdzić, czy klient ma konto w FaktWay.', async () => (await firmyZKontemKlienta([tenantId])).has(tenantId)),
    odczytKontroliJpk(client, tenantId, miesiac, 'zawsze'),
  ]);
  return { ok: true, dane: { ...stan, forma, bank, wyslane, wczesniejZaplacone, klientMaKonto, kontrolaJpk } };
}

/**
 * Te same dane co na stronie klienta dla wielu firm (Z-117). Zalogowanego i jego biuro czytamy raz, a nazwa
 * i połączenie z KSeF są w wierszach listy, więc na firmę zostają tylko jej własne odczyty. `null`: firmy nie udało się odczytać.
 * Wiersze czyta to samo żądanie tuż przed tą funkcją, więc połączenie z KSeF jest tak świeże jak lista na ekranie.
 * `moi_klienci_biura` pyta o `auth.uid()`, a nie o firmę z nagłówka, więc jedno wywołanie daje tę samą odpowiedź co `otworzKlienta`
 * dla każdej firmy osobno. Firma spoza niej nie dostaje klienta, więc nic z niej nie czytamy (test na bazie: „odmowa na liście wielu firm”).
 * `koniec` przerywa czytanie po partii, po której dalszych firm już nie trzeba (Z-173).
 */
export async function czytajDaneKlientow(client: SupabaseClient, wiersze: readonly BiuroStanMiesiacaRow[], miesiac: string, teraz: Date, koniec?: (partia: readonly (DaneNaLiscie | null)[]) => boolean): Promise<(DaneNaLiscie | null)[]> {
  const moje = await firmyZalogowanego(client);
  if (!moje.ok) return wiersze.map(() => null);
  const firmy = new Map(moje.firmy.map((f) => [f.tenant_id, f]));
  return partiami(wiersze, async (wiersz) => {
    const firma = firmy.get(wiersz.tenant_id);
    if (!firma) return null;
    try {
      const klient = { client: await klientFirmy(wiersz.tenant_id), userId: moje.userId, biuroId: firma.biuro_id, rodzaj: firma.rodzaj };
      const [{ stan, starsze }, kontrolaJpk] = await Promise.all([
        czytajDaneStanu(klient, wiersz.tenant_id, miesiac, teraz, async () => zWiersza(wiersz)),
        odczytKontroliJpk(klient.client, wiersz.tenant_id, miesiac, 'przy_bledach'),
      ]);
      return { ...stan, kontrolaJpk, starsze: await starsze() };
    } catch (e) {
      console.error('[biuro] stan klienta:', e instanceof Error ? e.message : e);
      return null;
    }
  }, koniec);
}

async function czytajDaneStanu({ client, userId, biuroId, rodzaj }: Klient, tenantId: string, miesiac: string, teraz: Date, czytajNazweIKsef: () => Promise<FirmaKlientaBiura>): Promise<{ stan: Omit<DaneStanu, 'kontrolaJpk'>; starsze: () => Promise<OdczytStarszych> }> {
  const kopie = czytajPolaczoneKopie(client, tenantId);
  kopie.catch(() => undefined);
  const zapisany = czytajZapis(client, tenantId, miesiac);
  zapisany.catch(() => undefined);
  const [firma, koszty, sprzedaz, pytania, odpowiedzi, wyliczenie, kwotyBiura, zapis, zatwierdzone] = await Promise.all([
    czesc('firma', 'Nie udało się odczytać nazwy firmy ani połączenia z KSeF.', czytajNazweIKsef),
    odczytKosztow(client, tenantId, miesiac, kopie),
    czytajSprzedaz(client, tenantId, miesiac, rodzaj, teraz),
    czesc('pytania', 'Nie udało się odczytać pytań do klienta.', async () => czytajPytania(client, tenantId, miesiac, teraz, await kopie)),
    czesc('odpowiedzi', 'Nie udało się odczytać odpowiedzi klienta.', async () => czytajOdpowiedzi(client, tenantId, miesiac, teraz, await kopie)),
    czytajWyliczenie({ client, userId, biuroId, rodzaj }, tenantId, miesiac, teraz, () => zapisany),
    czytajKwotyBiura(client, tenantId, miesiac, rodzaj, biuroId),
    czesc('zapis miesiąca', 'Nie udało się odczytać, co biuro już sprawdziło w tym miesiącu.', () => zapisany),
    czesc('zatwierdzone kwoty', KWOTY_NIEODCZYTANE, async () => czytajZatwierdzone(client, tenantId, miesiac, await zapisany)),
  ]);
  const nieWiem: DaneStanu['nieWiem'] = odpowiedzi.ok ? { ok: true, dane: odpowiedzi.dane.nieWiem } : odpowiedzi;
  const kwoty = zatwierdzone.ok ? zatwierdzone.dane : null;
  const pytajOKomplet = kwoty !== null && firma.ok && !firma.dane.ksefPodlaczony && zapis.ok && !zapis.dane?.dokumenty_komplet_o;
  const [bezKosztu, kompletCofniety]: [DaneStanu['bezKosztu'], DaneStanu['kompletCofniety']] = await Promise.all([
    odpowiedzi.ok
      ? czesc('koszty do przelewów', 'Nie udało się sprawdzić, czy klient dodał rachunki do przelewów.', async () => (await czytajBezKosztu(client, tenantId, [odpowiedzi.dane.przelewy], await kopie))[0]!)
      : odpowiedzi,
    pytajOKomplet
      ? czesc('cofnięty komplet', 'Nie udało się sprawdzić, czy komplet dokumentów cofnięto po zatwierdzeniu.', () => czytajCofnietyKomplet(client, tenantId, miesiac, kwoty.kiedy))
      : { ok: true, dane: false },
  ]);
  return {
    stan: { miesiac, rodzaj, biuroId, firma, koszty, sprzedaz, pytania: pytania.ok ? { ok: true, dane: pytania.dane.miesiaca } : pytania, nieWiem, bezKosztu, wyliczenie, kwotyBiura, zapis, zatwierdzone, kompletCofniety },
    starsze: async () => {
      const otwarte = pytania.ok ? pytania.dane.starsze : [];
      const { starsze, starszePrzelewy } = odpowiedzi.ok ? odpowiedzi.dane : { starsze: [], starszePrzelewy: [] };
      const doOpisania = [...(koszty.ok ? starszeDoOpisania(koszty.dane.historia, otwarte) : []), ...(pytania.ok ? pytania.dane.doOpisania : [])];
      const [pozycje, bezRachunku] = await Promise.all([
        czesc('starsze pozycje', '', async () => kluczeStarszych(client, tenantId, starsze, doOpisania, await kopie)),
        czesc('starsze przelewy', '', async () => (await czytajBezKosztu(client, tenantId, starszePrzelewy, await kopie)).flat().map((p) => ({ miesiac: p.miesiac, klucz: kluczDokumentu(p.kartaId) }))),
      ]);
      return {
        sprawy: [...otwarte.map((p) => ({ miesiac: p.miesiac, klucz: null })), ...(pozycje.ok ? pozycje.dane : []), ...(bezRachunku.ok ? bezRachunku.dane : [])],
        niepelne: [koszty, pytania, odpowiedzi, pozycje, bezRachunku].some((c) => !c.ok),
        fakturyPoprzedniego: sprzedaz.ok ? sprzedaz.dane.fakturyPoprzedniego : null,
      };
    },
  };
}

/** Koszt, który biuro ma opisać w miesiącu przed wybranym. */
interface StarszyKoszt {
  miesiac: string;
  koszt: Pick<KosztKlienta, 'id' | 'bruttoGr'>;
}

/** Koszty do opisania z historii, każdy liczony tak jak na stronie swojego miesiąca: ta sama reguła i tylko pytania z tamtego miesiąca (Z-174). */
function starszeDoOpisania(historia: readonly KosztKlienta[], pytania: readonly StarszePytanie[]): StarszyKoszt[] {
  return [...new Set(historia.map((k) => k.dataWystawienia.slice(0, 7)))].flatMap((miesiac) => {
    const oKtorePytamy = new Set(pytania.flatMap((p) => (p.miesiac === miesiac ? (p.kosztId ?? []) : [])));
    return kosztyDoOpisania(historia.filter((k) => k.dataWystawienia.slice(0, 7) === miesiac), oKtorePytamy).map((koszt) => ({ miesiac, koszt }));
  });
}

/**
 * Pozycje z wcześniejszych miesięcy z tymi samymi kluczami, które daje im strona tamtego miesiąca (`wyjatki`): pytanie o koszt
 * jest przy pozycji kosztu, tak samo koszt do opisania (Z-162, Z-174), a gdy koszt z KSeF, z którym połączono kopię, ma datę z innego miesiąca, stoi osobno.
 */
async function kluczeStarszych(client: SupabaseClient, tenantId: string, starsze: readonly StarszaKarta[], doOpisania: readonly StarszyKoszt[], kopie: Kopie): Promise<StarszaSprawa[]> {
  type Dokument = Pick<KosztKarty, 'id' | 'issue_date' | 'gross_amount'>;
  // Koszt z karty już mamy. Pytamy tylko o koszt z KSeF, gdy karta wskazuje połączoną z nim kopię.
  const zKsef = await readAllByIdInList<Dokument>('koszty z KSeF starszych pytań', starsze.flatMap(({ koszt }) => (koszt && kopie.get(koszt.id)) ?? []), (ids, afterId, limit) => {
    let q = client.from('expenses').select('id, issue_date, gross_amount').eq('tenant_id', tenantId).in('id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<Dokument[]>();
  });
  const poId = new Map(zKsef.map((k) => [k.id, k]));
  const przyKoszcie = new Map<string, StarszyKoszt & { karty: { kartaId: string }[]; doOpisania?: true }>();
  for (const k of doOpisania) przyKoszcie.set(k.koszt.id, { ...k, karty: [], doOpisania: true });
  const osobne: StarszaSprawa[] = [];
  for (const { kartaId, koszt, miesiac } of starsze) {
    const dokumentId = dokument(koszt, kopie);
    const wKosztach = dokumentId === koszt?.id ? koszt : poId.get(dokumentId ?? '');
    if (!wKosztach || miesiacWystawienia(wKosztach) !== miesiac) {
      osobne.push({ miesiac, klucz: kluczPytania(kartaId) });
      continue;
    }
    const pozycja = przyKoszcie.get(wKosztach.id) ?? { koszt: doKlucza(wKosztach), miesiac, karty: [] };
    pozycja.karty.push({ kartaId });
    przyKoszcie.set(wKosztach.id, pozycja);
  }
  return [
    ...osobne,
    ...[...przyKoszcie.values()].map(({ koszt, miesiac, karty, doOpisania: opis }) => ({
      miesiac, klucz: kluczKosztu(koszt, karty), ...(opis ? { doOpisania: opis } : {}), ...(karty.length === 0 ? { bezPytania: true as const } : {}),
    })),
  ];
}

const dniMiesiecy = (miesiace: readonly string[]) => [...new Set(miesiace)].map((m) => `${m}-01`);

export type ZapisStarszego = Pick<BiuroMiesiacRow, 'id' | 'tenant_id' | 'miesiac' | 'sprawdzone_wyjatki' | 'zatwierdzono_o' | 'dokumenty_komplet_o' | 'zatwierdzone_dokumenty'>;

/** Zapisy biura z tych miesięcy, jednym odczytem dla wszystkich firm, tak jak dwa odczyty niżej. Zasady dostępu (00243, 00244, 00271) nie patrzą na firmę z nagłówka.
 * Firma ma jeden wiersz na miesiąc (UNIQUE w 00244), jedno biuro (UNIQUE w 00243) i jedną obowiązującą zdrowotną (indeks w 00271), także po zmianie biura. */
export async function czytajZapisyStarszych(client: SupabaseClient, firmy: readonly string[], miesiace: readonly string[]): Promise<ZapisStarszego[]> {
  return readAllByIdInList<ZapisStarszego>('zapisy starszych miesięcy', firmy, (ids, afterId, limit) => {
    let q = client.from('biuro_miesiace').select('id, tenant_id, miesiac, sprawdzone_wyjatki, zatwierdzono_o, dokumenty_komplet_o, zatwierdzone_dokumenty').in('tenant_id', ids).in('miesiac', dniMiesiecy(miesiace));
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
}

/** Miesiące, w których składkę zdrowotną wpisało biuro, które teraz prowadzi firmę: cudzej kwoty nie oddaje RLS (00271). */
export async function czytajZdrowotneBiura(client: SupabaseClient, firmy: readonly string[], miesiace: readonly string[]): Promise<{ tenant_id: string; miesiac: string }[]> {
  return readAllByIdInList<{ id: string; tenant_id: string; miesiac: string }>('zdrowotne z programu biura', firmy, (ids, afterId, limit) => {
    let q = client.from('biuro_kwoty_wpisane').select('id, tenant_id, miesiac').in('tenant_id', ids).in('miesiac', dniMiesiecy(miesiace)).eq('rodzaj', 'zdrowotna').is('wycofano_o', null);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
}

/** Chwila powiązania każdej firmy z biurem. */
export async function czytajPowiazania(client: SupabaseClient, firmy: readonly string[]): Promise<Pick<BiuroKlientRow, 'tenant_id' | 'created_at'>[]> {
  return readAllByIdInList<Pick<BiuroKlientRow, 'id' | 'tenant_id' | 'created_at'>>('powiązania firm z biurem', firmy, (ids, afterId, limit) => {
    let q = client.from('biuro_klienci').select('id, tenant_id, created_at').in('tenant_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
}

/** Dla wysyłki do wielu firm naraz (Z-054): te same odczyty co na stronie klienta, bez reszty miesiąca. Dostęp do firmy sprawdza `otworzKlienta`, zanim cokolwiek przeczyta. */
export async function czytajMiesiacDoWysylki(tenantId: string, miesiac: string): Promise<{ ok: true; dane: MiesiacDoWysylki } | Odmowa> {
  const otwarty = await otworzKlienta(tenantId);
  if (!otwarty.ok) return otwarty;
  const { client, biuroId, rodzaj } = otwarty;
  const teraz = new Date();
  const zapis = await czesc('zapis miesiąca', KWOTY_NIEODCZYTANE, () => czytajZapis(client, tenantId, miesiac));
  const [koszty, sprzedaz, wyliczenie, kwotyBiura, zatwierdzone] = await Promise.all([
    odczytKosztow(client, tenantId, miesiac, czytajPolaczoneKopie(client, tenantId)),
    czytajSprzedaz(client, tenantId, miesiac, rodzaj, teraz),
    czytajWyliczenie(otwarty, tenantId, miesiac, teraz, async () => {
      if (!zapis.ok) throw new Error(zapis.komunikat);
      return zapis.dane;
    }),
    czytajKwotyBiura(client, tenantId, miesiac, rodzaj, biuroId),
    zapis.ok ? czesc('zatwierdzone kwoty', KWOTY_NIEODCZYTANE, () => czytajZatwierdzone(client, tenantId, miesiac, zapis.dane)) : zapis,
  ]);
  return { ok: true, dane: { miesiac, rodzaj, biuroId, koszty, sprzedaz, wyliczenie, kwotyBiura, zapis, zatwierdzone } };
}

const odczytKosztow = (client: SupabaseClient, tenantId: string, miesiac: string, kopie: Promise<Kopie>): Promise<DaneKlienta['koszty']> =>
  czesc('koszty', 'Nie udało się odczytać kosztów.', async () => czytajKoszty(client, tenantId, miesiac, await kopie));

const odczytKontroliJpk = (client: SupabaseClient, tenantId: string, miesiac: string, liczZmiany: 'zawsze' | 'przy_bledach'): Promise<DaneKlienta['kontrolaJpk']> =>
  czesc('kontrola JPK', 'Nie udało się odczytać wyniku kontroli JPK.', () => czytajKontroleJpk(client, tenantId, miesiac, liczZmiany));

async function czesc<T>(nazwa: string, komunikat: string, odczyt: () => Promise<T>): Promise<Odczyt<T>> {
  try {
    return { ok: true, dane: await odczyt() };
  } catch (e) {
    console.error(`[biuro] miesiąc klienta, ${nazwa}:`, e instanceof Error ? e.message : e);
    return { ok: false, komunikat, awaria: true };
  }
}

/** Ten sam wiersz co na „Dziś” i tablicy klientów (00254), więc połączenie z KSeF i data wygaśnięcia certyfikatu są wszędzie jedne. */
async function czytajFirme(client: SupabaseClient, tenantId: string, miesiac: string): Promise<FirmaKlientaBiura> {
  const stan = await czytajStanMiesiaca(client as unknown as KlientRpc, miesiac);
  if (!stan.ok) throw new Error(stan.powod);
  const wiersz = stan.wiersze.find((w) => w.tenant_id === tenantId);
  if (!wiersz) throw new Error('brak firmy w stanie miesiąca');
  return zWiersza(wiersz);
}

const zWiersza = (w: BiuroStanMiesiacaRow): FirmaKlientaBiura => ({ nazwa: w.nazwa, ksefPodlaczony: w.ksef_podlaczony, certyfikatWygaslO: w.ksef_certyfikat_wygasl_o });

/** `null`: bez ustawień podatkowych na ten miesiąc. */
const formaMiesiaca = async (client: SupabaseClient, tenantId: string, miesiac: string): Promise<Forma | null> =>
  wersjaMiesiaca(await czytajWersjeProfilu(client, tenantId), miesiac)?.forma ?? null;

/** Ustawienia podatkowe to dane modułu księgowości, więc bez włączonego modułu ich nie czytamy (NZ-WYL-01). */
async function czytajForme(client: SupabaseClient, tenantId: string, miesiac: string, rodzaj: BiuroKlientRow['rodzaj']): Promise<DaneKlienta['forma']> {
  if (rodzaj === 'spolka') return { ok: true, dane: null };
  const odczyt = await czesc('forma opodatkowania', 'Nie udało się odczytać formy opodatkowania', async () => {
    const { wlaczony } = await czyKsiegowoscWlaczona(client, tenantId, 'ten_miesiac');
    return wlaczony ? { forma: await formaMiesiaca(client, tenantId, miesiac) } : null;
  });
  if (!odczyt.ok) return odczyt;
  return { ok: true, dane: odczyt.dane === null ? 'bez_modulu' : odczyt.dane.forma };
}

async function czytajZapis(client: SupabaseClient, tenantId: string, miesiac: string): Promise<BiuroMiesiacRow | null> {
  const { data, error } = await client.from('biuro_miesiace').select('*').eq('tenant_id', tenantId).eq('miesiac', `${miesiac}-01`).maybeSingle();
  if (error) throw new Error(error.message);
  return data as BiuroMiesiacRow | null;
}

const ktoTo = (nazwy: ReadonlyMap<string, string>, osoba: string | null) => (osoba === null ? 'konto usunięte' : (nazwy.get(osoba) ?? 'osoba spoza firmy'));

async function czytajKwotyBiura(client: SupabaseClient, tenantId: string, miesiac: string, rodzaj: BiuroKlientRow['rodzaj'], biuroId: string): Promise<DaneKlienta['kwotyBiura']> {
  if (rodzaj === 'spolka') return { ok: true, dane: [] };
  return czesc('kwoty biura', 'Nie udało się odczytać kwot wpisanych przez biuro.', async () => {
    const wiersze = await czytajWpisaneKwoty(client, tenantId, miesiac, biuroId);
    const nazwy = await czytajNazwy(client, wiersze.flatMap((w) => w.wpisal ?? []));
    return wiersze.map((w) => ({ rodzaj: w.rodzaj, kwotaGr: w.kwota_gr, kto: ktoTo(nazwy, w.wpisal), kiedy: w.wpisano_o }));
  });
}

async function czytajZatwierdzone(client: SupabaseClient, tenantId: string, miesiac: string, zapis: BiuroMiesiacRow | null): Promise<ZatwierdzoneKwoty | null> {
  if (!zapis?.zatwierdzono_o) return null;
  const osoba = zapis.zatwierdzil;
  const [wynik, nazwy] = await Promise.all([czytajZatwierdzoneKwoty(client, tenantId, miesiac), czytajNazwy(client, osoba ? [osoba] : [])]);
  if (!wynik.ok) throw new Error(wynik.powod);
  return { kto: ktoTo(nazwy, osoba), kiedy: zapis.zatwierdzono_o, kwoty: wynik.kwoty, dokumenty: czytajZapisaneDokumenty(zapis.zatwierdzone_dokumenty, zapis.zatwierdzono_o) };
}

async function czytajWyslane(client: SupabaseClient, tenantId: string, miesiac: string, rodzaj: BiuroKlientRow['rodzaj']): Promise<DaneKlienta['wyslane']> {
  if (rodzaj === 'spolka') return { ok: true, dane: [] };
  return czesc('wysłane kwoty', 'Nie wiadomo, jaką kwotę ma klient, bo nie udało się jej odczytać.', async () => {
    const wynik = await czytajWyslaneKwoty(client, tenantId, miesiac);
    if (!wynik.ok) throw new Error(wynik.powod);
    return wynik.kwoty;
  });
}

/** Ta sama funkcja bazy (00250) co w aplikacji klienta, więc obie strony czytają tę samą zapłatę. Przed pierwszą wersją nie było nic, a bez odczytu `wyslane` nie ma z czym porównać. */
async function czytajWczesniejZaplacone(client: SupabaseClient, miesiac: string, wyslane: DaneKlienta['wyslane']): Promise<PoprzedniaZaplataRow[]> {
  const wersja = wyslane.ok ? wyslane.dane[0]?.wersja : undefined;
  if (wersja === undefined || wersja === 1) return [];
  const wynik = await czytajPoprzednioZaplacone(client, miesiac, wersja);
  if (!wynik.ok) throw new Error(wynik.powod);
  return wynik.zaplaty;
}

/** RLS oddaje osoby, które mają wspólną aktywną firmę z zalogowanym (00058). */
export async function czytajNazwy(client: SupabaseClient, osoby: string[]): Promise<Map<string, string>> {
  const wiersze = await readAllByIdInList<{ id: string; name: string | null }>('osoby', osoby, (ids, afterId, limit) => {
    let q = client.from('users').select('id, name').in('id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(wiersze.map((w) => [w.id, w.name?.trim() || 'Osoba bez nazwy']));
}

/** Id połączonej kopii → id kosztu z KSeF, który jest dokumentem. */
type Kopie = ReadonlyMap<string, string>;

/** Wszystkie połączone kopie firmy, bez granicy dat: `czytajBezKosztu` pyta też o koszty z innych miesięcy. */
export async function czytajPolaczoneKopie(client: SupabaseClient, tenantId: string): Promise<Kopie> {
  const wiersze = await readAllById<{ id: string; copy_expense_id: string; ksef_expense_id: string }>('połączone kopie', (afterId, limit) => {
    let q = client.from('expense_ksef_copies').select('id, copy_expense_id, ksef_expense_id').eq('tenant_id', tenantId).eq('status', 'linked');
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(wiersze.map((w) => [w.copy_expense_id, w.ksef_expense_id]));
}

/** Kwota brutto kosztu i to, z czego wynika jej waluta. */
interface WierszKwoty {
  id: string;
  issue_date: string;
  gross_amount: number | string | null;
  source: string;
  ksef_invoice_id: string | null;
  ocr_extracted_data: Json | null;
  faktura: { currency: string | null } | null;
}
const KOLUMNY_KWOTY = 'issue_date, gross_amount, source, ksef_invoice_id, ocr_extracted_data, faktura:invoices!expenses_ksef_invoice_id_fkey(currency)';
/** Id i kwota, z których powstaje klucz pozycji kosztu (`kluczKosztu`), i miesiąc, w którym koszt stoi: jedna reguła dla strony miesiąca i starszych spraw. Waluta nie wchodzi do klucza. */
const doKlucza = (w: Pick<WierszKwoty, 'id' | 'gross_amount'>) => ({ id: w.id, bruttoGr: groszeZBazy(w.gross_amount) });
const miesiacWystawienia = (w: Pick<WierszKwoty, 'issue_date'>) => w.issue_date.slice(0, 7);
const walutaKwoty = (w: WierszKwoty) => expenseAmountsCurrency(w, w.faktura?.currency);

interface WierszKosztu extends WierszKwoty {
  seller_name: string | null;
  seller_nip: string | null;
  is_reviewed: boolean;
  is_deductible: boolean;
  net_amount: number | string | null;
  vat_amount: number | string | null;
  vat_deductible_amount: number | string | null;
  document_type: string | null;
  kpir_column: string | null;
  category_label: string | null;
  categorization_method: string | null;
  categorization_confidence: number | string | null;
  created_at: string;
}

/**
 * Czytelne zdjęcie z kategorią (Z-162): jedna reguła dla kosztów miesiąca i dla kosztu z karty. Ocena jest z chwili odczytu, więc kategorię
 * i kwotę sprawdzamy drugi raz, takie jak są teraz. Reprezentację program sam wyłącza z KPiR, więc potwierdza ją biuro. Zmiana kosztu w formularzu oznacza go jako opisany (`buildExpenseUpdatePatch`).
 */
const czytelneZdjecie = (w: Parameters<typeof hasCategory>[0] & Pick<WierszKwoty, 'gross_amount'>, uwagi: unknown, wZlotych: boolean): boolean =>
  bezUwag(uwagi) && hasCategory(w) && !isAlwaysAskCategory(w.category_label ?? '') && !czyReprezentacja(w.category_label) && wZlotych && groszeZBazy(w.gross_amount) !== null;

/** Bez względu na środowisko KSeF, tak jak liczy koszty `biuro_stan_miesiaca` (00244, decyzja w Z-060). */
async function czytajKoszty(client: SupabaseClient, tenantId: string, miesiac: string, kopie: Kopie) {
  const od = monthRange(shiftMonth(miesiac, -PROGI.miesiaceHistorii)).from;
  const wiersze = await readAllById<WierszKosztu>('koszty miesiąca', (afterId, limit) => {
    let q = client
      .from('expenses')
      .select(
        `id, seller_name, seller_nip, net_amount, vat_amount, vat_deductible_amount, document_type, kpir_column, category_label, categorization_method, categorization_confidence, is_reviewed, is_deductible, created_at, ${KOLUMNY_KWOTY}`,
      )
      .eq('tenant_id', tenantId)
      .gte('issue_date', od)
      .lte('issue_date', monthRange(miesiac).to);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<WierszKosztu[]>();
  });
  const srodki = await srodkiTrwale(client, tenantId, wiersze.filter((w) => w.is_deductible && !kopie.has(w.id) && w.issue_date.slice(0, 7) === miesiac));
  // Samochód z innego kraju UE ma swoją sprawę (Z-093), więc o środek trwały nie pytamy drugi raz.
  const pojazdy = srodki.size > 0 ? await stanyPojazdow(client, tenantId) : new Map<string, never>();
  const kwota = (w: WierszKosztu) => ({ ...doKlucza(w), utworzono: w.created_at, waluta: walutaKwoty(w) });
  const miesiacKosztu = new Map(wiersze.map((w) => [w.id, miesiacWystawienia(w)]));
  const kopieKosztu = new Map<string, KosztKlienta['kopie']>();
  for (const w of wiersze) {
    const dokumentId = kopie.get(w.id);
    // Zdjęcie z datą z innego miesiąca stało w tamtym miesiącu, więc tu niczego nie zastępuje.
    if (dokumentId && miesiacKosztu.get(dokumentId) === w.issue_date.slice(0, 7)) kopieKosztu.set(dokumentId, [...(kopieKosztu.get(dokumentId) ?? []), kwota(w)]);
  }
  const koszty = wiersze
    .filter((w) => !kopie.has(w.id))
    .map(
      (w): KosztKlienta => ({
        ...kwota(w),
        dataWystawienia: w.issue_date,
        dostawca: w.seller_name?.trim() || 'dostawca bez nazwy',
        nip: nip10(w.seller_nip),
        opisany: w.is_reviewed,
        ...(!w.is_reviewed && czytelneZdjecie(w, uwagiKosztu(w.ocr_extracted_data), walutaKwoty(w) === 'PLN') ? { bezUwag: true as const } : {}),
        ...(srodki.has(w.id) && !pojazdy.has(w.id) ? { srodekTrwaly: srodki.get(w.id) } : {}),
        kopie: kopieKosztu.get(w.id) ?? [],
      }),
    )
    .sort((a, b) => a.dataWystawienia.localeCompare(b.dataWystawienia) || a.id.localeCompare(b.id));
  const wMiesiacu = (k: KosztKlienta) => k.dataWystawienia.slice(0, 7) === miesiac;
  return { miesiac: koszty.filter(wMiesiacu), historia: koszty.filter((k) => !wMiesiacu(k)) };
}

type WierszBezPrzyjecia = WierszDokumentu & Pick<WierszSprzedazy, 'ksef_status' | 'invoice_kind' | 'invoice_type'> & { sale_date: string | null };

interface WierszSprzedazy extends WierszDokumentu {
  ksef_status: string;
  invoice_kind: string | null;
  advance_invoice_ids: string[] | null;
  ksef_environment: string | null;
  fx_rate: unknown;
  fx_lines: unknown;
  invoice_type: string | null;
  correction_cause: string | null;
}

/** Tyle, żeby nazwać fakturę: numer, data i kwota. */
interface WierszDokumentu {
  id: string;
  issue_date: string;
  net_total: number | string | null;
  currency: string | null;
  amounts_unknown: string | null;
  internal_number: string | null;
  ksef_number: string | null;
  origin: string | null;
  numer_z_oryginalu: string | null;
  created_at: string;
}
const KOLUMNY_DOKUMENTU = `id, issue_date, net_total, currency, amounts_unknown:fa3_data->>lineAmountTotalsUnknown, internal_number, ksef_number, origin, created_at, ${KOLUMNA_NUMERU_Z_ORYGINALU}`;

/** Wystawione, ale nie szkice (00018). */
const BEZ_PRZYJECIA = ['queued', 'sending', 'offline_queued', 'rejected', 'failed'];
const SZKIC = 'draft';
const STATUSY = ['accepted', ...BEZ_PRZYJECIA];

/** Faktury tego i poprzedniego miesiąca po dacie wystawienia, tylko z bieżącego środowiska KSeF. */
async function czytajSprzedaz(client: SupabaseClient, tenantId: string, miesiac: string, rodzaj: BiuroKlientRow['rodzaj'], teraz: Date): Promise<Odczyt<SprzedazMiesiaca & { fakturyPoprzedniego: FakturaMiesiaca[] }>> {
  const poprzedni = shiftMonth(miesiac, -1);
  const odczyt = await czesc('sprzedaż', 'Nie udało się odczytać faktur sprzedaży.', async () => {
    const srodowisko = requireConfiguredKsefEnvironment();
    const wiersze = await readAllById<WierszSprzedazy>('faktury sprzedaży', (afterId, limit) => {
      let q = client
        .from('invoices')
        .select(
          `${KOLUMNY_DOKUMENTU}, ksef_status, invoice_kind, invoice_type, correction_cause, advance_invoice_ids, ksef_environment, ` +
            'fx_rate:fa3_data->exchangeRate, fx_lines:fa3_data->lines',
        )
        .eq('tenant_id', tenantId)
        .eq('direction', 'outgoing')
        .in('ksef_status', STATUSY)
        .or(`ksef_environment.eq.${srodowisko},ksef_environment.is.null`)
        .gte('issue_date', monthRange(poprzedni).from)
        .lte('issue_date', monthRange(miesiac).to);
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit).returns<WierszSprzedazy[]>();
    });
    const idZaliczek = wiersze.flatMap((w) => w.advance_invoice_ids ?? []);
    const [bezPrzyjecia, zaliczki, waluty] = await Promise.all([
      rodzaj === 'spolka' ? [] : czytajBezPrzyjecia(client, tenantId, miesiac, srodowisko, teraz),
      fetchSettledAdvancesTotals(client, tenantId, wiersze),
      readAllByIdInList<{ id: string; currency: string | null }>('waluty zaliczek', idZaliczek, (ids, afterId, limit) => {
        let q = client.from('invoices').select('id, currency').eq('tenant_id', tenantId).in('id', ids);
        if (afterId) q = q.gt('id', afterId);
        return q.order('id', { ascending: true }).limit(limit);
      }),
    ]);
    // Suma zaliczek jest w ich walucie, więc od złotych odejmujemy tylko złote.
    const obce = new Set(waluty.filter((z) => z.currency?.trim().toUpperCase() !== 'PLN').map((z) => z.id));
    return { wiersze, bezPrzyjecia, nettoGr: (w: WierszSprzedazy) => (w.advance_invoice_ids?.some((id) => obce.has(id)) ? null : nettoGr(w, zaliczki.get(w.id)?.net ?? 0)) };
  });
  if (!odczyt.ok) return odczyt;

  const { wiersze, bezPrzyjecia, nettoGr: kwota } = odczyt.dane;
  if (wiersze.some((w) => w.ksef_status === 'accepted' && w.ksef_environment === null)) {
    return { ok: false, komunikat: 'Sprzedaży nie pokazujemy: przyjęta faktura nie ma ustalonego środowiska KSeF. Napisz do nas przez Pomoc.' };
  }
  const zMiesiaca = (m: string) => wiersze.filter((w) => w.issue_date.slice(0, 7) === m);
  const przyjete = (m: string) => zMiesiaca(m).filter((w) => w.ksef_status === 'accepted');
  const suma = (m: string): SumaSprzedazy => {
    const faktury = przyjete(m);
    const kwoty = faktury.map(kwota);
    return {
      liczba: faktury.length,
      nettoGr: kwoty.reduce<number>((razem, k) => razem + (k ?? 0), 0),
      bezKwoty: kwoty.filter((k) => k === null).length,
      nieprzyjete: zMiesiaca(m).length - faktury.length,
    };
  };
  const faktury = (m: string) => przyjete(m).map((w): FakturaMiesiaca => ({ id: w.id, numer: numerFaktury(w), dataWystawienia: w.issue_date, nettoGr: kwota(w), utworzono: w.created_at }));
  return { ok: true, dane: { miesiac: suma(miesiac), poprzedni: suma(poprzedni), faktury: faktury(miesiac), fakturyPoprzedniego: faktury(poprzedni), korektyBezPrzyczyny: korektyBezPrzyczyny(wiersze, miesiac), bezPrzyjeciaWRoku: dokumenty(bezPrzyjecia, ({ szkic }) => ({ szkic })) } };
}

/**
 * Dzień przychodu jak w ewidencji (`dzienPrzychodu`): dzień sprzedaży, gdy był przed wystawieniem, a przy korekcie
 * dzień wystawienia. Faktura z grudnia za usługę z listopada jest więc w listopadzie. Granica: korekta z błędu
 * rachunkowego (D35) też stoi w dniu wystawienia, bo nieprzyjętej nie wiążemy tu z fakturą pierwotną.
 *
 * Szkic wchodzi po nieudanej wysyłce: `reset_ksef_send` (00131) czyści pola wysyłki, a ślad zostawia w dzienniku.
 * Grudzień zatwierdza się już w następnym roku, gdy wpisu ze stycznia może nie być. Szkic starszy niż pamięć dziennika
 * wchodzi więc zawsze: lepiej obejrzeć go raz niż zatwierdzić przychód bez niego.
 */
async function czytajBezPrzyjecia(client: SupabaseClient, tenantId: string, miesiac: string, srodowisko: string, teraz: Date): Promise<(WierszBezPrzyjecia & Pick<FakturaBezPrzyjecia, 'szkic'>)[]> {
  const od = `${miesiac.slice(0, 4)}-01-01`;
  const doDnia = monthRange(miesiac).to;
  const wiersze = await readAllById<WierszBezPrzyjecia>('faktury bez przyjęcia w KSeF', (afterId, limit) => {
    let q = client
      .from('invoices')
      .select(`${KOLUMNY_DOKUMENTU}, ksef_status, sale_date, invoice_kind, invoice_type`)
      .eq('tenant_id', tenantId)
      .eq('direction', 'outgoing')
      .in('ksef_status', [...BEZ_PRZYJECIA, SZKIC])
      .or(`ksef_environment.eq.${srodowisko},ksef_environment.is.null`)
      .gte('issue_date', od)
      .or(`issue_date.lte.${doDnia},sale_date.lte.${doDnia}`);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<WierszBezPrzyjecia[]>();
  });
  const wOkresie = wiersze.filter((w) => {
    const korekta = rodzajFaktury(w.invoice_kind, w.invoice_type) === 'korekta';
    const dzien = korekta ? w.issue_date : kpirSaleEventDate({ saleDate: w.sale_date, issueDate: w.issue_date });
    return dzien >= od && dzien <= doDnia;
  });
  const cofniete = await czytajCofniete(client, tenantId, wOkresie.filter((w) => w.ksef_status === SZKIC).map((w) => w.id));
  const pamietaOd = dziennikPamietaOd(teraz).getTime();
  return wOkresie.flatMap((w): (WierszBezPrzyjecia & Pick<FakturaBezPrzyjecia, 'szkic'>)[] => {
    if (w.ksef_status !== SZKIC) return [{ ...w, szkic: null }];
    if (cofniete.has(w.id)) return [{ ...w, szkic: 'cofniety' }];
    // Wpis o cofnięciu jest zawsze młodszy niż szkic. Bez czytelnej daty wieku nie znamy, więc szkic też jest `dawny`.
    return Date.parse(w.created_at) >= pamietaOd ? [] : [{ ...w, szkic: 'dawny' }];
  });
}

/**
 * Szkice, które były już wysyłane: „Wróć do szkicu” klienta i operatora to ta sama `reset_ksef_send`, a ona cofa tylko fakturę
 * `failed` albo `rejected`. Dziennik firmy z nagłówka czyta każdy jej członek (00008), także pracownik biura (test na bazie).
 */
async function czytajCofniete(client: SupabaseClient, tenantId: string, szkice: string[]): Promise<Set<string>> {
  const wpisy = await readAllByIdInList<{ id: string; entity_id: string }>('faktury cofnięte do szkicu', szkice, (ids, afterId, limit) => {
    let q = client.from('audit_logs').select('id, entity_id').eq('tenant_id', tenantId).eq('entity_type', 'invoice').eq('action', 'invoice.send_reset').in('entity_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Set(wpisy.map((w) => w.entity_id));
}

/** Ostatnie oznaczenie kompletu po zatwierdzeniu z dziennika firmy (`biuro_oznacz_dokumenty`, 00244): sama tabela miesięcy cofnięcia nie pamięta. */
async function czytajCofnietyKomplet(client: SupabaseClient, tenantId: string, miesiac: string, zatwierdzonoO: string): Promise<boolean> {
  const { data, error } = await client
    .from('audit_logs')
    .select('metadata')
    .eq('tenant_id', tenantId)
    .eq('action', 'biuro.documents_marked')
    .eq('metadata->>miesiac', `${miesiac}-01`)
    .gt('created_at', zatwierdzonoO)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  return (data[0]?.metadata as { komplet?: unknown } | undefined)?.komplet === false;
}

function korektyBezPrzyczyny(wiersze: readonly WierszSprzedazy[], miesiac: string): KorektaBezPrzyczyny[] {
  return dokumenty(
    wiersze
      .filter((w) => w.ksef_status === 'accepted' && w.issue_date.slice(0, 7) === miesiac)
      // Ta sama reguła co w ewidencji, więc także korekta z importu, która ma tylko `invoice_type`.
      .filter((w) => rodzajFaktury(w.invoice_kind, w.invoice_type) === 'korekta' && !w.correction_cause),
    () => ({}),
  );
}

const numerFaktury = (w: WierszDokumentu) => (numerDokumentu(w) ?? w.ksef_number ?? '').trim() || 'bez numeru';

function dokumenty<W extends WierszDokumentu, T extends object>(wiersze: readonly W[], reszta: (w: W) => T): (FakturaDoObejrzenia & T)[] {
  return wiersze
    .map((w) => ({
      id: w.id,
      numer: numerFaktury(w),
      dataWystawienia: w.issue_date,
      nettoGr: w.amounts_unknown === 'true' ? null : groszeZBazy(w.net_total),
      waluta: w.currency?.trim().toUpperCase() || 'PLN',
      ...reszta(w),
    }))
    .sort((a, b) => a.dataWystawienia.localeCompare(b.dataWystawienia) || a.id.localeCompare(b.id));
}

function nettoGr(w: WierszSprzedazy, zaliczkiNetto: number): number | null {
  // Import, który nie ustalił kwot, zostawia w kolumnach zera.
  if (w.amounts_unknown === 'true') return null;
  try {
    const netto = groszeZBazy(outgoingRowToPln(w).net_total);
    const zaliczki = groszeZBazy(zaliczkiNetto);
    return netto === null || zaliczki === null ? null : netto - zaliczki;
  } catch {
    return null;
  }
}

type Karta = Pick<FloProposalRow, 'id' | 'kind' | 'status' | 'topic_key' | 'expires_at' | 'payload' | 'title' | 'created_at' | 'approved_at' | 'executed_at' | 'dismissed_reason'>;
export type KosztKarty = Omit<KosztPytania, 'polaczonaKopia'> & KosztTresci & Parameters<typeof hasCategory>[0] & { uwagi: unknown };

const idKosztu = (karta: Pick<Karta, 'payload'>): string | null => {
  const id = karta.payload?.expenseId;
  return isUuid(id) ? id : null;
};

/** Bez `stany`: także zamknięte. */
async function czytajKarty(client: SupabaseClient, tenantId: string, rodzaje: readonly string[], stany?: readonly string[]) {
  const karty = await readAllById<Karta>('karty pytań', (afterId, limit) => {
    let q = client
      .from('flo_proposals')
      .select('id, kind, status, topic_key, expires_at, payload, title, created_at, approved_at, executed_at, dismissed_reason')
      .eq('tenant_id', tenantId)
      .in('kind', [...rodzaje]);
    if (stany) q = q.in('status', [...stany]);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<Karta[]>();
  });
  return zKosztami(client, tenantId, karty);
}

/** Karty z kosztem o id z ładunku; `null`, gdy karta go nie wskazuje albo koszt usunięto. */
export async function zKosztami<K extends Pick<Karta, 'payload'>>(
  client: SupabaseClient,
  tenantId: string,
  karty: readonly K[],
): Promise<{ karta: K; koszt: KosztKarty | null }[]> {
  const koszty = await readAllByIdInList<KosztKarty>('koszty z pytań', karty.flatMap((k) => idKosztu(k) ?? []), (ids, afterId, limit) => {
    let q = client.from('expenses').select(`id, source, ksef_invoice_id, is_reviewed, issue_date, seller_name, kpir_column, category_label, categorization_method, categorization_confidence, uwagi:ocr_extracted_data->${KLUCZ_UWAG}, ${STORED_GROSS_COLUMNS}`).eq('tenant_id', tenantId).in('id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<KosztKarty[]>();
  });
  const poId = new Map(koszty.map((k) => [k.id, k]));
  return karty.map((karta) => ({ karta, koszt: poId.get(idKosztu(karta) ?? '') ?? null }));
}

/** Dokument, na którym stoi koszt: połączona kopia to koszt z KSeF. */
const dokument = (koszt: KosztKarty | null, kopie: Kopie) => koszt && (kopie.get(koszt.id) ?? koszt.id);

async function czytajPytania(client: SupabaseClient, tenantId: string, miesiac: string, teraz: Date, kopie: Kopie): Promise<{ miesiaca: PytanieKlienta[]; starsze: StarszePytanie[]; doOpisania: StarszyKoszt[] }> {
  const historiaOd = shiftMonth(miesiac, -PROGI.miesiaceHistorii);
  const karty = await czytajKarty(client, tenantId, RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE);
  const zgody = await czytajZgodyPrzerwanych(client, tenantId, karty.map(({ karta }) => karta));
  const czekaNaKlienta = (karta: Karta, koszt: KosztKarty | null) => czyPytanieDoKlienta(karta, koszt && { ...koszt, polaczonaKopia: kopie.has(koszt.id) }, teraz, zgody.get(karta.id));
  const zMiesiacem = karty.map((p) => ({ ...p, zMiesiaca: miesiacPytania(p.karta, p.koszt) }));
  const pytania = zMiesiacem.filter(({ karta, koszt }) => czekaNaKlienta(karta, koszt));
  const oKtorePytamy = new Set(pytania.flatMap(({ koszt }) => dokument(koszt, kopie) ?? []));
  return {
    miesiaca: pytania.filter((p) => p.zMiesiaca === miesiac).map(({ karta, koszt }) => ({ id: karta.id, kosztId: dokument(koszt, kopie), utworzono: karta.created_at })),
    // Usunięcie kosztu unieważnia pytanie o niego (Z-020), więc nie ma do czego wracać.
    starsze: pytania.flatMap((p) => (p.zMiesiaca < miesiac && (p.koszt !== null || idKosztu(p.karta) === null) ? [{ miesiac: p.zMiesiaca, kosztId: dokument(p.koszt, kopie) }] : [])),
    // Klienta nie pytamy, bo program nie ma uwag, ale koszt bez kategorii ma opisać biuro (Z-162). Koszty z historii liczy
    // `starszeDoOpisania`. Tu są tylko starsze, których „Dziś” nie czyta: tak długo, jak otwarta jest karta. Bez dodatkowego zapytania.
    doOpisania: zMiesiacem.flatMap(({ karta, koszt, zMiesiaca }) =>
      zMiesiaca < historiaOd && koszt !== null && !koszt.is_reviewed && !oKtorePytamy.has(koszt.id) &&
      !czekaNaKlienta(karta, koszt) && czekaNaKlienta(jakbyZUwaga(karta), koszt) &&
      !czytelneZdjecie(koszt, koszt.uwagi, ocrAmountsAwaitingPln({ currency: koszt.currency, fx: koszt.fx, pln_confirmation: koszt.pln_confirmation } as Json) === null)
        ? [{ koszt: doKlucza(koszt), miesiac: zMiesiaca }]
        : [],
    ),
  };
}

/** Id kart, których sprawę prowadzi już nowsza karta: to samo pytanie zadane jeszcze raz. Klucz tematu jest w bazie NOT NULL (00061), więc różne sprawy się nie zleją. */
function zastapione(karty: readonly Karta[]): Set<string> {
  const odNajnowszej = [...karty].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id));
  const sprawy = new Set<string>();
  return new Set(odNajnowszej.flatMap((k) => (sprawy.has(k.topic_key) ? [k.id] : (sprawy.add(k.topic_key), []))));
}

/**
 * Odpowiedź ze zgody, która zamknęła kartę (Z-109). Karta otwarta i zamknięta drugi raz ma nową zgodę, więc liczy się ostatnia odpowiedź.
 * Pytanie bez odpowiedzi (Z-124) zostaje, dopóki biuro nie zada go jeszcze raz albo nie oznaczy jako sprawdzonego.
 */
async function czytajOdpowiedzi(client: SupabaseClient, tenantId: string, miesiac: string, teraz: Date, kopie: Kopie): Promise<Odpowiedzi> {
  // Celowo bez granicy czasu, tak jak dotąd przy „nie wiem”: miesiąc pytania liczy się z daty kosztu, a tę można poprawić na dowolny późniejszy
  // miesiąc, więc granica po dniu zadania zgubiłaby sprawę. Odczyt idzie stronami, a naraz czeka najwyżej 5 takich pytań (Z-135).
  const wszystkie = await czytajKarty(client, tenantId, RODZAJE_PYTAN_DO_KLIENTA.filter(maWyborOdpowiedzi));
  const stare = zastapione(wszystkie.map(({ karta }) => karta));
  const przerwane = await czytajZgodyPrzerwanych(client, tenantId, wszystkie.map(({ karta }) => karta));
  // Karta, która czeka na klienta (`czytajPytania`), nigdy nie jest też pozycją dla biura. Koszt rozstrzyga tylko przy `expense.review`.
  const brakPrzy = (karta: Karta) => (stare.has(karta.id) || czyPytanieDoKlienta(karta, null, teraz, przerwane.get(karta.id)) ? null : brakOdpowiedzi(karta, teraz));
  const zamkniete = wszystkie
    .map((w) => ({ ...w, brak: brakPrzy(w.karta), zMiesiaca: miesiacPytania(w.karta, w.koszt) }))
    .filter(
      // Koszt usunięty po odpowiedzi: nie ma już czego obejrzeć.
      ({ karta, koszt, brak }) => (karta.status === 'done' || brak !== null) && (koszt !== null || idKosztu(karta) === null),
    );
  const zgody = await czytajZgody(client, tenantId, zamkniete.flatMap(({ karta }) => (karta.status === 'done' ? [karta.id] : [])));
  const dlaBiura = zamkniete.filter(({ karta, brak }) => brak !== null || odpowiedzZeZgody(zgodaZamkniecia(karta, zgody))?.id === NIE_WIEM.id);
  const nieWiem = dlaBiura
    .filter((k) => k.zMiesiaca === miesiac)
    .map(({ karta, koszt, brak }) => ({
      kartaId: karta.id,
      ...(brak === null ? {} : { brak }),
      ...opisPytania(karta, koszt),
      kosztId: dokument(koszt, kopie),
    }));
  const starsze = dlaBiura.flatMap(({ karta, koszt, zMiesiaca }) => (zMiesiaca < miesiac ? [{ kartaId: karta.id, koszt, miesiac: zMiesiaca }] : []));

  const miesiacKarty = new Map(zamkniete.map(({ karta, zMiesiaca }) => [karta.id, zMiesiaca]));
  const przelewy = przelewyZDokumentem(zamkniete.map(({ karta }) => karta), zgody).map((p) => ({ ...p, miesiac: miesiacKarty.get(p.kartaId)! }));
  // Koszt zamyka jeden przelew, także z innego miesiąca, więc o koszt na tę samą kwotę ubiegają się wszystkie takie przelewy firmy.
  const zMiesiaca = (m: string): PrzelewyMiesiaca => {
    const wMiesiacu = przelewy.filter((p) => p.miesiac === m);
    const kwoty = new Set(wMiesiacu.flatMap((p) => (p.okres && p.kwota ? [p.kwota.kwotaGr] : [])));
    return { wMiesiacu, zInnych: przelewy.filter((p) => p.miesiac !== m && p.kwota !== null && kwoty.has(p.kwota.kwotaGr)) };
  };
  const starszeMiesiace = [...new Set(przelewy.flatMap((p) => (p.miesiac < miesiac ? [p.miesiac] : [])))];
  return { nieWiem, starsze, przelewy: zMiesiaca(miesiac), starszePrzelewy: starszeMiesiace.map(zMiesiaca) };
}

/** Otwarte pytanie z miesiąca przed wybranym. */
interface StarszePytanie {
  miesiac: string;
  kosztId: string | null;
}

interface StarszaKarta {
  kartaId: string;
  koszt: KosztKarty | null;
  miesiac: string;
}

interface Odpowiedzi {
  nieWiem: NieWiem[];
  /** Takie same pozycje z miesięcy przed wybranym, także te, które biuro już sprawdziło. */
  starsze: StarszaKarta[];
  przelewy: PrzelewyMiesiaca;
  /** To samo dla każdego miesiąca przed wybranym, w którym jest taki przelew. */
  starszePrzelewy: PrzelewyMiesiaca[];
}

type PrzelewZMiesiaca = PrzelewBezKosztu & { miesiac: string };

interface PrzelewyMiesiaca {
  /** Przelewy, przy których klient odpowiedział „mam rachunek” albo „Inne”. */
  wMiesiacu: PrzelewZMiesiaca[];
  /** Takie same przelewy na te same kwoty z pozostałych miesięcy. */
  zInnych: PrzelewZMiesiaca[];
}

function przelewyZDokumentem(karty: readonly Karta[], zgody: readonly Zgoda[]): PrzelewBezKosztu[] {
  return karty.flatMap((karta) => {
    if (karta.kind !== 'payment.unknown' || karta.status !== 'done') return [];
    const id = odpowiedzZeZgody(zgodaZamkniecia(karta, zgody))?.id;
    const odpowiedz = (['mamRachunek', 'inne'] as const).find((o) => ID_ODPOWIEDZI[o] === id);
    if (!odpowiedz) return [];
    const tresc = trescPytania(karta, null);
    const kwota = tresc && tresc.kwotaGr !== null && tresc.waluta !== null ? { kwotaGr: tresc.kwotaGr, waluta: tresc.waluta } : null;
    const data = tresc?.data && addDaysToIsoDate(tresc.data, 0) !== null ? tresc.data : null;
    return [{ kartaId: karta.id, odpowiedz, kwota, odbiorca: tresc?.kontrahent ?? null, data, okres: kwota?.waluta === 'PLN' && data !== null ? okresKosztow(data) : null }];
  });
}

type Kandydat = { id: string; kwotaGr: number; okres: { od: string; do: string } };
const kandydaci = ({ wMiesiacu, zInnych }: PrzelewyMiesiaca): Kandydat[] =>
  [...wMiesiacu, ...zInnych].flatMap((p) => (p.okres && p.kwota ? [{ id: p.kartaId, kwotaGr: p.kwota.kwotaGr, okres: p.okres }] : []));
const zakres = (lista: readonly Kandydat[]) => ({ od: lista.map((p) => p.okres.od).sort()[0]!, do: lista.map((p) => p.okres.do).sort().at(-1)! });

/**
 * Przelewy bez kosztu, osobno dla każdego podanego miesiąca. Koszty czytamy osobno, bo dokument bywa z pierwszej połowy następnego
 * miesiąca, a tych strona nie czyta. Odczyt jest jeden dla wszystkich miesięcy, a każdy liczy się tylko ze swoich kwot i dni, więc
 * starszy miesiąc daje na „Dziś” to samo co na swojej stronie.
 */
async function czytajBezKosztu(client: SupabaseClient, tenantId: string, miesiace: readonly PrzelewyMiesiaca[], kopie: Kopie): Promise<PrzelewZMiesiaca[][]> {
  const wszyscy = miesiace.flatMap(kandydaci);
  if (wszyscy.length === 0) return miesiace.map((m) => m.wMiesiacu);
  const dni = zakres(wszyscy);
  const wiersze = await readAllById<WierszKwoty>('koszty do przelewów', (afterId, limit) => {
    let q = client
      .from('expenses')
      .select(`id, ${KOLUMNY_KWOTY}`)
      .eq('tenant_id', tenantId)
      .in('gross_amount', [...new Set(wszyscy.map((p) => p.kwotaGr / 100))])
      .gte('issue_date', dni.od)
      .lte('issue_date', dni.do);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit).returns<WierszKwoty[]>();
  });
  const faktury = await czytajFakturyDoParagonow(client, tenantId, wiersze.map((w) => w.id));
  return miesiace.map((m) => bezKosztuMiesiaca(m, wiersze, kopie, faktury));
}

function bezKosztuMiesiaca(miesiac: PrzelewyMiesiaca, wiersze: readonly WierszKwoty[], kopie: Kopie, faktury: ReadonlyMap<string, string>): PrzelewZMiesiaca[] {
  const przelewy = kandydaci(miesiac);
  if (przelewy.length === 0) return miesiac.wMiesiacu;
  const dni = zakres(przelewy);
  const kwoty = new Set<number | null>(przelewy.map((p) => p.kwotaGr));
  const swoje = wiersze.filter((w) => kwoty.has(groszeZBazy(w.gross_amount)) && w.issue_date >= dni.od && w.issue_date <= dni.do);
  // Kopia i faktura z KSeF, tak jak paragon i faktura do niego (00175), to jeden zakup. Drugi dokument odpada tylko obok pierwszego:
  // faktura wystawiona później bywa poza okresem.
  const odczytane = new Set(swoje.map((w) => w.id));
  const drugiDokument = (id: string) => [kopie.get(id), faktury.get(id)].some((pierwszy) => pierwszy !== undefined && odczytane.has(pierwszy));
  const koszty = swoje.filter((w) => !drugiDokument(w.id) && walutaKwoty(w) === 'PLN').map((w) => ({ wystawiony: w.issue_date, bruttoGr: groszeZBazy(w.gross_amount) }));
  const bez = new Set(przelewyBezKosztu(przelewy, koszty).map((p) => p.id));
  return miesiac.wMiesiacu.filter((p) => p.okres === null || bez.has(p.kartaId));
}

/** Id kosztu z paragonu → id kosztu z połączonej z nim faktury. */
async function czytajFakturyDoParagonow(client: SupabaseClient, tenantId: string, paragony: string[]): Promise<ReadonlyMap<string, string>> {
  const pary = await readAllByIdInList<{ id: string; invoice_expense_id: string; receipt_expense_id: string }>('faktury do paragonów', paragony, (ids, afterId, limit) => {
    let q = client.from('expense_receipt_matches').select('id, invoice_expense_id, receipt_expense_id').eq('tenant_id', tenantId).eq('status', 'linked').in('receipt_expense_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return new Map(pary.map((p) => [p.receipt_expense_id, p.invoice_expense_id]));
}

/** `payment_imports` jest zamknięta dla sesji (00074), więc czyta funkcja ekranu „Bank” (00180) dla firmy z nagłówka;
 * bez aktywnego membership w niej odmawia (test na bazie: „wpływy: tylko firma z nagłówka”). */
async function czytajWplaty(client: SupabaseClient, miesiac: string): Promise<WplatyMiesiaca> {
  const { data, error } = await client.rpc('bank_operations');
  if (error) throw new Error(error.message);
  const bank = parseBankOperationsRpc(data);
  if (!bank) throw new Error('odpowiedź poza kształtem z 00180');
  const wMiesiacu = (o: { bookingDate: string }) => o.bookingDate.slice(0, 7) === miesiac;
  return {
    czekaja: bank.pending.filter(wMiesiacu).length,
    rozliczone: bank.decided.filter(wMiesiacu).length,
    czekajaKomplet: bank.pending.length >= bank.pendingTotal,
    // Parser pomija wypływy, a baza liczy je w pominiętych: wtedy lista wygląda na niepełną, nigdy odwrotnie.
    rozliczoneKomplet: bank.decided.length >= bank.confirmedTotal + bank.skippedTotal,
  };
}

/** `zapisany`: wiersz miesiąca ze sprawdzonymi wyjątkami, ten sam odczyt co `zapis`. */
async function czytajWyliczenie(
  { client, userId, biuroId, rodzaj }: Klient,
  tenantId: string,
  miesiac: string,
  teraz: Date,
  zapisany: () => Promise<BiuroMiesiacRow | null>,
): Promise<DaneKlienta['wyliczenie']> {
  if (rodzaj === 'spolka') return { ok: true, dane: null };
  const odczyt = await czesc('wyliczenie', 'Nie udało się odczytać wyliczenia składek.', async () => {
    const { wlaczony } = await czyKsiegowoscWlaczona(client, tenantId, 'ten_miesiac');
    return wlaczony ? czytajTenMiesiac(client, tenantId, miesiac, { odbiorca: { biuro: userId } }) : null;
  });
  // Tu trafia też błąd odczytu wyłącznika: `czyKsiegowoscWlaczona` rzuca, gdy nie odczyta flagi firmy albo globalnego stopu (RP-WYL-01).
  if (!odczyt.ok) return odczyt;
  const { dane } = odczyt;
  // Wyłączony moduł (także globalnym stopem) to stan, a nie błąd (Z-133): „brak” przy obu składkach, a kwoty wpisuje biuro.
  // Terminu to nie zmienia: `zKwotamiBiura` bierze go z kalendarza (`terminDla`) samego miesiąca, nigdy z profilu ani z modułu. Firma jest tu
  // osobą fizyczną, więc ma 20. dzień także przy zgłoszonych pracownikach (art. 47 ust. 1 pkt 4 ustawy o systemie ubezpieczeń społecznych,
  // t.j. Dz.U. 2026 poz. 1474); 15. dzień (pkt 3) mają płatnicy z osobowością prawną, a spółka wyszła wyżej.
  if (dane === null) return { ok: true, dane: { ok: false, braki: [BEZ_WYLICZENIA], rozliczenia: [], zaplatyReczne: [], forma: null } };
  // Awarię, którą moduł zgłasza sam (`bladOdczytu`), oddajemy bez zmian: to „brak” z jego powodem. Kwoty biura od niej nie zależą (Z-117, `awariaOdczytu`).
  if (!dane.ok) {
    // Moduł nie podaje tu formy, a od niej zależy, czy sprzedaż jest do obejrzenia (Z-136). Nieudany odczyt zostawia ją nieznaną.
    const forma = await czesc('forma przy braku wyliczenia', 'Nie udało się odczytać formy opodatkowania.', () => formaMiesiaca(client, tenantId, miesiac));
    return { ok: true, dane: forma.ok ? { ...dane, forma: forma.dane } : dane };
  }
  // Skala i podatek liniowy mają „brak” składki zdrowotnej zawsze (Z-102), więc od przychodu nic tam nie zależy.
  if (dane.wynik.profil.forma !== 'ryczalt') return { ok: true, dane: { ...dane, przychodOdStycznia: { stan: 'znany' }, zaliczkiBezDnia: { stan: 'odczytane', niesprawdzone: [] } } };
  const [przychodOdStycznia, zaliczkiBezDnia] = await Promise.all([
    czytajPrzychodOdStycznia(client, tenantId, miesiac, biuroId),
    czytajNiesprawdzoneZaliczki(client, tenantId, miesiac, biuroId, teraz, zapisany),
  ]);
  return { ok: true, dane: { ...dane, przychodOdStycznia, zaliczkiBezDnia } };
}

/**
 * Zaliczki bez dnia wykonania zamówienia, których biuro nie sprawdziło w tym miesiącu (Z-125). „Sprawdzone” znaczy „do końca tego
 * miesiąca nie wykonano”, więc liczy się tylko wiersz tego miesiąca. W kluczu jest biuro, bo wiersz przechodzi na następne
 * razem ze sprawdzonymi wyjątkami (00244), i to, że miesiąc jeszcze trwał: zamówienie można było wykonać po kliknięciu.
 */
async function czytajNiesprawdzoneZaliczki(client: SupabaseClient, tenantId: string, miesiac: string, biuroId: string, teraz: Date, zapisany: () => Promise<BiuroMiesiacRow | null>): Promise<ZaliczkiBezDnia> {
  const odczyt = await czesc('zaliczki bez dnia wykonania', '', async () => {
    const zaliczki = await czytajZaliczkiBezDnia(client, tenantId, requireConfiguredKsefEnvironment(), monthRange(miesiac).to);
    if (zaliczki.length === 0) return { niesprawdzone: [] };
    const sprawdzone = (await zapisany())?.sprawdzone_wyjatki ?? [];
    const trwa = !miesiacZakonczony(miesiac, todayInWarsaw(teraz));
    const zKluczem = zaliczki.map((z) => ({ ...z, trwa, klucz: `zaliczka:${z.id}:${z.przychodDoGr ?? 'brak'}:${biuroId}${trwa ? ':w-trakcie' : ''}` }));
    return { niesprawdzone: zKluczem.filter((z) => !sprawdzone.includes(z.klucz)), sprawdzone: zKluczem.filter((z) => sprawdzone.includes(z.klucz)) };
  });
  return odczyt.ok ? { stan: 'odczytane', ...odczyt.dane } : { stan: 'nieodczytane' };
}

/** Potwierdzenie z dowolnego miesiąca działa w całym roku, więc szukamy klucza w każdym jego wierszu. */
async function czytajPrzychodOdStycznia(client: SupabaseClient, tenantId: string, miesiac: string, biuroId: string): Promise<PrzychodOdStycznia> {
  const odczyt = await czesc('przychód od stycznia', '', async () => {
    const [powiazanie, startDzialalnosci] = await Promise.all([
      client.from('biuro_klienci').select('created_at').eq('tenant_id', tenantId).eq('biuro_id', biuroId).maybeSingle(),
      readTenantBusinessStart(client, tenantId),
    ]);
    if (powiazanie.error) throw new Error(powiazanie.error.message);
    const powiazanoO = (powiazanie.data as Pick<BiuroKlientRow, 'created_at'> | null)?.created_at;
    if (!powiazanoO) throw new Error('brak dnia powiązania firmy z biurem');
    const stan = poczatekPrzychodu({ miesiac, biuroId, powiazanoO, startDzialalnosci });
    if (stan.stan === 'znany') return stan;
    // Bez filtra po biurze: jego identyfikator jest w kluczu, a `biuro_id` wiersza zmienia się przy przejęciu firmy.
    const { data, error } = await client
      .from('biuro_miesiace')
      .select('sprawdzone_wyjatki, zatwierdzono_o')
      .eq('tenant_id', tenantId)
      .gte('miesiac', `${stan.rok}-01-01`)
      .lte('miesiac', `${stan.rok}-12-01`);
    if (error) throw new Error(error.message);
    const wiersze = data as Pick<BiuroMiesiacRow, 'sprawdzone_wyjatki' | 'zatwierdzono_o'>[];
    const potwierdzony = wiersze.some((w) => w.sprawdzone_wyjatki.includes(stan.klucz));
    return potwierdzony ? ({ stan: 'znany', potwierdzony: stan, rokZatwierdzony: wiersze.some((w) => w.zatwierdzono_o !== null) } as const) : stan;
  });
  return odczyt.ok ? odczyt.dane : { stan: 'nieodczytany' };
}
