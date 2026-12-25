/**
 * Samochód kupiony od sprzedawcy z innego kraju UE (Z-093, reguła R-0095-v7).
 *
 * Program takiego zakupu nie księguje: ani ceny w KPiR, ani VAT do odliczenia.
 * Sprawa (`pojazdy_z_ue`, 00258) trzyma koszt poza księgami, a dopóki czeka,
 * miesiąc ma „brak” z powodem. Zamyka ją biuro, a w firmie bez biura właściciel;
 * cena zostaje wtedy poza kosztami, bo amortyzację wpisuje się wpisem ręcznym.
 * VAT i JPK_V7M tego miesiąca nie mają kwot także po załatwieniu: program nie wykazuje
 * nabycia z innego kraju UE, więc podatek do zapłaty wyszedłby za niski.
 *
 * Poza `lib/ksiegowosc`, bo wstrzymanie działa też bez modułu księgowości (raport
 * KPiR, eksporty, karty), jak `jeden-koszt-dokumentu.ts`. Bez zależności
 * serwerowych: stałą odmowy czyta też ekran eksportu.
 */

import { shiftMonth } from '@/lib/expenses/month';
import { formatIsoDatePl } from '@/lib/format/iso-date';

export type StanPojazdu = 'czeka' | 'zalatwione' | 'zwykly';

/** Znak w `expenses.ocr_extracted_data`, po którym baza zakłada sprawę w tej samej transakcji co koszt (00258). */
export const ZNAK_POJAZDU = 'pojazd_z_ue';

/** Kraje UE bez Polski; zgodność z listą VIES pilnuje test. */
export const KRAJE_UE_BEZ_PL: ReadonlySet<string> = new Set([
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
  'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PT', 'RO', 'SE', 'SI', 'SK',
]);

/**
 * Odczyt dokumentu mówi, że to zakup samochodu od sprzedawcy z innego kraju UE.
 * Polska, kraj spoza UE i brak któregoś pola (stary odczyt) to zwykły koszt:
 * poprawia go przełącznik przy koszcie.
 */
export function czyPojazdZUe(odczyt: { seller_country?: string | null; vehicle_purchase?: boolean | null }): boolean {
  return odczyt.vehicle_purchase === true && KRAJE_UE_BEZ_PL.has(odczyt.seller_country ?? '');
}

export interface PojazdZUe {
  expenseId: string;
  stan: Exclude<StanPojazdu, 'zwykly'>;
  /** Data wystawienia dokumentu, RRRR-MM-DD. */
  data: string;
  dokument: string;
}

type Wynik = { data: unknown; error: { code?: string; message: string } | null };
interface Zapytanie extends PromiseLike<Wynik> {
  eq(kolumna: string, wartosc: string): Zapytanie;
  in(kolumna: string, wartosci: readonly string[]): Zapytanie;
}
/** Klient z sesji (RLS firmy) albo administracyjny; kształt ręczny, bo typy bazy przychodzą z produkcji po wgraniu 00258. */
interface KlientBazy {
  from(tabela: string): { select(kolumny: string): Zapytanie };
  rpc(nazwa: string, argumenty: Record<string, unknown>): PromiseLike<Wynik>;
}

/** Tyle wierszy PostgREST oddaje najwyżej, a resztę ucina bez błędu. */
const LIMIT_WIERSZY = 1000;
/** Tyle identyfikatorów mieści się w adresie jednego zapytania. */
const PORCJA = 100;

/** Komplet wierszy albo wyjątek: z uciętej listy cena samochodu weszłaby w koszty. */
function wiersze<T>({ data, error }: Wynik): T[] {
  if (error || !Array.isArray(data)) throw new Error(`Nie można odczytać samochodów z UE: ${error?.message ?? 'zła odpowiedź'}`);
  if (data.length >= LIMIT_WIERSZY) throw new Error('Nie można odczytać samochodów z UE: za dużo wierszy');
  return data as T[];
}

/** Stan każdego kosztu firmy, który jest samochodem z UE (czeka albo załatwiony), po identyfikatorze kosztu. */
export async function stanyPojazdow(client: unknown, tenantId: string): Promise<ReadonlyMap<string, PojazdZUe['stan']>> {
  const sprawy = await (client as KlientBazy)
    .from('pojazdy_z_ue').select('expense_id, stan').eq('tenant_id', tenantId).in('stan', ['czeka', 'zalatwione']);
  return new Map(wiersze<{ expense_id: string; stan: PojazdZUe['stan'] }>(sprawy).map((w) => [w.expense_id, w.stan]));
}

/**
 * Samochody z UE z datą wystawienia w [od, do], czekające i załatwione, także
 * z wyłączonym „Uwzględnij w KPiR”. Błąd odczytu rzuca: bez tej listy cena
 * samochodu weszłaby w koszty. Wołaj po odczycie kosztów: koszt zapisany między
 * odczytami ma już wtedy swoją sprawę.
 */
export async function czytajPojazdyZUe(client: unknown, tenantId: string, od: string, doDnia: string): Promise<PojazdZUe[]> {
  const baza = client as KlientBazy;
  const stany = await stanyPojazdow(client, tenantId);
  if (stany.size === 0) return [];
  const ids = [...stany.keys()];
  const koszty: { id: string; issue_date: string; document_number: string | null }[] = [];
  for (let i = 0; i < ids.length; i += PORCJA) {
    koszty.push(...wiersze<(typeof koszty)[number]>(
      await baza.from('expenses').select('id, issue_date, document_number').eq('tenant_id', tenantId).in('id', ids.slice(i, i + PORCJA)),
    ));
  }
  return koszty
    .filter((k) => k.issue_date >= od && k.issue_date <= doDnia)
    .map((k) => ({ expenseId: k.id, stan: stany.get(k.id)!, data: k.issue_date, dokument: k.document_number?.trim() || 'bez numeru' }))
    .sort((a, b) => a.data.localeCompare(b.data) || a.dokument.localeCompare(b.dokument, 'pl'));
}

/** Czy sprawę zamyka biuro (00258); biuro bez dostępu do firmy się nie liczy. */
export async function zamykaBiuro(client: unknown, tenantId: string): Promise<boolean> {
  const { data, error } = await (client as KlientBazy).rpc('pojazd_z_ue_zamyka_biuro', { p_tenant: tenantId });
  if (error || typeof data !== 'boolean') throw new Error(`Nie można odczytać biura firmy: ${error?.message ?? 'zła odpowiedź'}`);
  return data;
}

/** Początek obu powodów: rozpoznają go zadanie eksportu, historia eksportu i raport KPiR. */
export const ODMOWA_POJAZDU_Z_UE = 'Samochód z innego kraju UE: ';

/**
 * Powód braku: który dokument, co z kwotami i co dalej (bez trybu rozkazującego, NZ-TRESC-04).
 * 14 dni to VAT-10, VAT-23 i zapłata VAT u klienta zwolnionego z VAT przy nowym samochodzie (reguła R-0095-v7).
 * U rozliczającego VAT co miesiąc VAT-23 dotyczy też używanego, ale do 25. dnia następnego miesiąca. Które
 * terminy dotyczą tego zakupu, mówi biuru lib/ksiegowosc/pojazd-z-ue-terminy.ts (Z-095).
 */
export function powodPojazduZUe(p: Pick<PojazdZUe, 'data' | 'dokument'>, zBiurem: boolean): string {
  const dalej = zBiurem
    ? 'Zakup rozlicza biuro rachunkowe i ono oznacza sprawę jako załatwioną.'
    : 'Księgowej potrzebne są: faktura, umowa, dzień odbioru, przebieg w dniu odbioru i dzień pierwszej rejestracji. Po rozliczeniu z księgową sprawę oznacza się jako załatwioną przy tym koszcie na stronie faktway.pl.';
  return (
    `${ODMOWA_POJAZDU_Z_UE}koszt ${p.dokument} z ${formatIsoDatePl(p.data)} czeka na rozliczenie. ` +
    'Ceny samochodu nie ma w kosztach ani w VAT do odliczenia, więc kwot za ten okres teraz nie liczymy. ' +
    `Część terminów przy takim zakupie to tylko 14 dni. ${dalej}`
  );
}

/**
 * Powód braku VAT, w miesiącu faktury także po załatwieniu. `wczesniejszy`: miesiąc przed
 * fakturą, do którego VAT należy, gdy samochód odebrano przed jej wystawieniem.
 */
export function powodVatPojazduZUe(p: Pick<PojazdZUe, 'data' | 'dokument'>, wczesniejszy = false): string {
  if (wczesniejszy) {
    return (
      `${ODMOWA_POJAZDU_Z_UE}zakup ${p.dokument} z ${formatIsoDatePl(p.data)} należy do VAT wcześniejszego miesiąca, jeżeli odbiór był przed fakturą, ` +
      'a FaktWay nie wykazuje go w JPK_V7M, więc kwot VAT za ten miesiąc nie liczymy i rozlicza się je poza FaktWay, np. u księgowej.'
    );
  }
  return (
    `${ODMOWA_POJAZDU_Z_UE}zakupu ${p.dokument} z ${formatIsoDatePl(p.data)} FaktWay nie wykazuje w JPK_V7M, ` +
    'więc kwot VAT za ten miesiąc nie liczymy i rozlicza się je poza FaktWay, np. u księgowej.'
  );
}

/** Czekające samochody z powodem; o biuro pyta tylko wtedy, gdy jest o czym mówić. */
export async function brakiPojazdow(
  client: unknown,
  tenantId: string,
  pojazdy: readonly PojazdZUe[],
): Promise<{ dzien: string; dokument: string; komunikat: string }[]> {
  const czekaja = pojazdy.filter((p) => p.stan === 'czeka');
  if (czekaja.length === 0) return [];
  const zBiurem = await zamykaBiuro(client, tenantId);
  return czekaja.map((p) => ({ dzien: p.data, dokument: p.dokument, komunikat: powodPojazduZUe(p, zBiurem) }));
}

const DZIEN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Pierwszy miesiąc (RRRR-MM), którego VAT może dotyczyć zakup: zwykle miesiąc przed fakturą. Fakty od biura
 * (Z-095) mogą go tylko cofnąć: nowy samochód odebrany 10.01 z fakturą z 20.03 należy do stycznia (art. 20 ust. 9
 * ustawy o VAT). Bez faktów i przy złej wartości zostaje miesiąc przed fakturą.
 */
async function pierwszeMiesiaceVat(client: unknown, tenantId: string, pojazdy: readonly PojazdZUe[]): Promise<ReadonlyMap<string, string>> {
  const zFaktami = wiersze<{ expense_id: string; fakty?: { odbior?: unknown; faktura?: unknown } | null }>(
    await (client as KlientBazy).from('pojazdy_z_ue').select('expense_id, fakty').eq('tenant_id', tenantId).in('stan', ['czeka', 'zalatwione']),
  );
  const fakty = new Map(zFaktami.map((w) => [w.expense_id, w.fakty]));
  return new Map(pojazdy.map((p) => {
    const f = fakty.get(p.expenseId);
    const zFaktow = [f?.odbior, f?.faktura].filter((d): d is string => typeof d === 'string' && DZIEN.test(d)).map((d) => d.slice(0, 7));
    return [p.expenseId, [shiftMonth(p.data.slice(0, 7), -1), ...zFaktow].sort()[0]!];
  }));
}

export interface PojazdBezVat {
  pojazd: PojazdZUe;
  /** Miesiąc sprzed faktury: VAT należy do niego, jeżeli odbiór był wcześniej (`powodVatPojazduZUe`). */
  wczesniejszy: boolean;
}

/**
 * Miesiące z `miesiace` (RRRR-MM), za które nie ma kwot VAT, i samochody, przez które ich nie ma: najpierw z fakturą
 * w tym miesiącu, potem z późniejszą. Jedna lista dla odmowy strony VAT i JPK_V7M (`bezPojazdowZUe`) i dla Pulpitu (Z-122).
 */
export async function miesiaceBezVatPojazdow(
  client: unknown,
  tenantId: string,
  miesiace: readonly string[],
  odczytane?: readonly PojazdZUe[],
): Promise<ReadonlyMap<string, readonly PojazdBezVat[]>> {
  const pojazdy = odczytane ?? (await czytajPojazdyZUe(client, tenantId, '0001-01-01', '9999-12-31'));
  const zFakturaPo = (p: PojazdZUe, miesiac: string) => p.data.slice(0, 7) > miesiac;
  const pozniejsze = pojazdy.filter((p) => miesiace.some((m) => zFakturaPo(p, m)));
  const odMiesiaca = pozniejsze.length > 0 ? await pierwszeMiesiaceVat(client, tenantId, pozniejsze) : new Map<string, string>();
  const wynik = new Map<string, readonly PojazdBezVat[]>();
  for (const m of miesiace) {
    const zTego = pojazdy.filter((p) => p.data.slice(0, 7) === m).map((pojazd) => ({ pojazd, wczesniejszy: false }));
    const zPozniejszych = pozniejsze
      .filter((p) => zFakturaPo(p, m) && odMiesiaca.get(p.expenseId)! <= m)
      .map((pojazd) => ({ pojazd, wczesniejszy: true }));
    if (zTego.length + zPozniejszych.length > 0) wynik.set(m, [...zTego, ...zPozniejszych]);
  }
  return wynik;
}

/** Odmowa odczytu okresu (JPK_V7M, eksport KPiR) z powodu samochodu z UE; powód jest w treści. */
export class PojazdZUeError extends Error {
  constructor(powod: string) {
    super(powod);
    this.name = 'PojazdZUeError';
  }
}

/**
 * Koszty odczytu bez samochodów z UE. Wyklucza po identyfikatorach odczytanych
 * kosztów, nie po oknie dat, więc cena nie wejdzie do sum, nawet gdyby odczyt dobrał
 * koszt spoza [od, do]. Rzuca `PojazdZUeError`, gdy czeka samochód z odczytu
 * albo z datą w okresie (także z wyłączonym „Uwzględnij w KPiR”, więc spoza odczytu).
 *
 * Przy `vat` (JPK_V7M i kwoty VAT) zatrzymuje też załatwiony oraz miesiąc przed fakturą.
 * Obowiązek podatkowy nie jest późniejszy niż faktura, a bywa wcześniejszy: przy nowym samochodzie
 * w dniu odbioru, przy innym 15. dnia miesiąca po dostawie (odbiór 10.01, faktura 20.03: 15.02).
 * Bez faktów wystarcza jeden miesiąc wstecz, bo sprzedawca z UE wystawia fakturę najpóźniej 15. dnia miesiąca
 * po dostawie (art. 222 dyrektywy 2006/112/WE). Fakturę spóźnioną ponad ten termin pokazuje dzień odbioru
 * z faktów (`pierwszeMiesiaceVat`).
 *
 * Fakty od biura (Z-095) braku nigdy nie zdejmują, także marża i zakup od osoby prywatnej: żadna
 * zatwierdzona reguła nie mówi, kiedy takiego zakupu nie trzeba wykazać w VAT.
 */
export async function bezPojazdowZUe<T extends { id?: unknown }>(
  client: unknown,
  tenantId: string,
  { od, doDnia, koszty, vat }: { od: string; doDnia: string; koszty: readonly T[]; vat: boolean },
): Promise<T[]> {
  const pojazdy = await czytajPojazdyZUe(client, tenantId, '0001-01-01', '9999-12-31');
  if (pojazdy.length === 0) return [...koszty];
  const odczytane = new Set(koszty.map((k) => String(k.id)));
  const okresu = pojazdy.filter((p) => odczytane.has(p.expenseId) || (p.data >= od && p.data <= doDnia));
  const [brak] = await brakiPojazdow(client, tenantId, okresu);
  if (brak) throw new PojazdZUeError(brak.komunikat);
  if (vat && okresu[0]) throw new PojazdZUeError(powodVatPojazduZUe(okresu[0]));
  if (vat) {
    // Okres VAT to jeden miesiąc (`monthRange`), a samochód z fakturą w nim zatrzymał go już wyżej.
    const miesiac = doDnia.slice(0, 7);
    const [bezVat] = (await miesiaceBezVatPojazdow(client, tenantId, [miesiac], pojazdy)).get(miesiac) ?? [];
    if (bezVat) throw new PojazdZUeError(powodVatPojazduZUe(bezVat.pojazd, bezVat.wczesniejszy));
  }
  const zUe = new Set(okresu.map((p) => p.expenseId));
  return koszty.filter((k) => !zUe.has(String(k.id)));
}

/** Stan sprawy przy jednym koszcie dla osoby, która go otworzyła. */
export interface StanPrzyKoszcie {
  stan: StanPojazdu;
  maBiuro: boolean;
  mozeZmienic: boolean;
  mozeZamknac: boolean;
}

/** `null`: koszt z KSeF albo z innej firmy, przełącznika nie ma. `blad`: nie wiadomo, więc ekran to mówi. */
export async function czytajStanPojazdu(client: unknown, expenseId: string): Promise<StanPrzyKoszcie | 'blad' | null> {
  const { data, error } = await (client as KlientBazy).rpc('pojazd_z_ue_stan', { p_expense_id: expenseId });
  if (error || !Array.isArray(data)) {
    console.error('[koszty] stan samochodu z UE:', error?.message ?? 'zła odpowiedź');
    return 'blad';
  }
  const w = data[0] as { stan: StanPojazdu; ma_biuro: boolean; moze_zmienic: boolean; moze_zamknac: boolean } | undefined;
  return w ? { stan: w.stan, maBiuro: w.ma_biuro, mozeZmienic: w.moze_zmienic, mozeZamknac: w.moze_zamknac } : null;
}
