/**
 * Kwoty od biura na stronie „Ten miesiąc” (Z-166): te same odczyty i te same słowa co w aplikacji
 * (`lib/api/mobile/kwoty-biura.ts`, `mobile/src/lib/kwoty-biura.ts`). Tylko do odczytu, niczego nie liczy.
 *
 * Czyta wyłącznie wysłane kwoty (`czytajWyslaneKwoty`), także dla pracownika biura, który w bazie widzi wszystkie wersje.
 * Nieudany odczyt to `blad`, nigdy „biuro nie wysłało” ani „firma bez biura”.
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { KwotaOdBiura } from '@/lib/api/mobile/kontrakt-kwoty-biura';
import { biuroLabel } from '@/lib/app-notifications/texts';
import { czytajBiuroKlienta, czytajRodzajKlienta } from '@/lib/biuro/biuro-klienta';
import { czytajPoprzednioZaplacone, czytajWczesniejWyslane, czytajWyslaneKwoty, type BiuroKwotaRow, type Odmowa } from '@/lib/biuro/kwoty-zapis';
import { brakDlaKlienta, miesiacProwadziBiuro, PODATEK_POLICZY_BIURO } from '@/lib/biuro/widok-kwot';
import { monthLabel, shiftMonth } from '@/lib/expenses/month';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { formatPlMoney } from '@/lib/format/pl';
import { brakujace, type NazwaSekcji } from '@/lib/ksiegowosc/parametry';
import { czytajWersjeProfilu } from '@/lib/ksiegowosc/profil';
import { daneDoPrzelewu } from '@/lib/ksiegowosc/przelew';
import { NAZWY_ROZLICZEN } from '@/lib/ksiegowosc/ten-miesiac';
import type { DaneMiesiaca, PozycjaZeSkrotem } from '@/lib/ksiegowosc/ten-miesiac-dane';

/** Wysłana składka w kształcie odpowiedzi aplikacji, bez zdania o przelewie. */
export type SkladkaOdBiura = Omit<KwotaOdBiura, 'stan' | 'przelew'>;

/**
 * Składki jednej wysłanej wersji z poprzednią zapłaconą kwotą. `zWczesniejsza`: także z ostatnią wcześniej wysłaną;
 * po odejściu biura nie ma kogo o nią zapytać. Wspólne dla strony i aplikacji.
 */
export async function skladkiZeZmianami(
  client: SupabaseClient,
  kwoty: readonly BiuroKwotaRow[],
  zWczesniejsza: boolean,
): Promise<{ ok: true; skladki: SkladkaOdBiura[] } | Odmowa> {
  const { wersja } = kwoty[0];
  const miesiac = kwoty[0].miesiac.slice(0, 7);
  const [poprzednie, wczesniejsze] = await Promise.all([
    czytajPoprzednioZaplacone(client, miesiac, wersja),
    zWczesniejsza ? czytajWczesniejWyslane(client, miesiac, wersja) : { ok: true as const, kwoty: [] },
  ]);
  if (!poprzednie.ok) return poprzednie;
  if (!wczesniejsze.ok) return wczesniejsze;
  const skladki = kwoty.map((k): SkladkaOdBiura => {
    const poprzednia = poprzednie.zaplaty.find((z) => z.rodzaj === k.rodzaj);
    const wczesniejsza = wczesniejsze.kwoty.find((w) => w.rodzaj === k.rodzaj);
    return {
      id: k.id,
      rodzaj: k.rodzaj,
      nazwa: NAZWY_ROZLICZEN[k.rodzaj],
      kwotaGr: k.kwota_gr,
      termin: k.termin,
      zaplaconoO: k.zaplacono_o,
      poprzednia: poprzednia ? { kwotaGr: poprzednia.kwota_gr, zaplaconoO: poprzednia.zaplacono_o } : null,
      ...(wczesniejsza && { wczesniejsza: { kwotaGr: wczesniejsza.kwota_gr, wyslanoO: wczesniejsza.wyslano_o, zaplaconoO: wczesniejsza.zaplacono_o } }),
    };
  });
  return { ok: true, skladki };
}

/** Zdanie o rachunku składkowym, wspólne dla obu składek: najnowszy zapisany numer, bo płatnik ma jeden. Błąd odczytu rzuca. */
export async function rachunekSkladek(client: SupabaseClient, tenantId: string, miesiac: string): Promise<string> {
  const nrs = (await czytajWersjeProfilu(client, tenantId)).findLast((w) => w.nrsZus)?.nrsZus ?? null;
  // NIP, mikrorachunek i forma (tu dowolna) dotyczą tylko podatków.
  return daneDoPrzelewu('zus_spoleczne', miesiac, null, null, nrs, 'ryczalt');
}

export interface WyslaneKwoty {
  stan: 'wyslane';
  /** Biura, które je wysłało, firma już nie ma. */
  dawne: boolean;
  /** Wysłało je obecne biuro firmy; `false` także, gdy firma ma już inne. */
  odObecnego: boolean;
  /** Czy ten miesiąc prowadzi obecne biuro; przy kwotach poprzedniego biura nie wynika to z samej wysyłki. */
  prowadzi: boolean;
  /** Kto wysłał, do zdania „Kwotę wysłało …”. */
  kto: string;
  /** Znacznik czasu wysłania. */
  wyslanoO: string;
  przelew: string;
  skladki: SkladkaOdBiura[];
}

/** `czeka`: miesiąc prowadzi biuro, a kwot jeszcze nie wysłało. */
export type KwotyOdBiura = { stan: 'blad' } | { stan: 'czeka' } | WyslaneKwoty;

function udane<T extends { ok: true }>(wynik: T | Odmowa): T {
  if (!wynik.ok) throw new Error(`Nie udało się odczytać kwot od biura: ${wynik.powod}`);
  return wynik;
}

/**
 * Co o składkach miesiąca mówi biuro; `null`: strona jak bez biura (wyłączony panel biura, spółka, firma bez biura
 * i bez wysłanych kwot, miesiąc sprzed biura). Wysłane kwoty widać także po odejściu biura (Z-119).
 */
export async function kwotyOdBiura(client: SupabaseClient, tenantId: string, miesiac: string): Promise<KwotyOdBiura | null> {
  try {
    const biuro = await czytajBiuroKlienta(client, tenantId);
    if (biuro === null && !(await getGlobalFlagForExecution('biuroEnabled'))) return null;
    if (biuro !== null && (await czytajRodzajKlienta(client, tenantId)) === 'spolka') return null;

    const { kwoty } = udane(await czytajWyslaneKwoty(client, tenantId, miesiac));
    const pierwsza = kwoty[0];
    if (!pierwsza) return biuro !== null && (await miesiacProwadziBiuro(tenantId, miesiac)) === 'biuro' ? { stan: 'czeka' } : null;
    // Odczyt filtruje po `wyslano_o`, więc pusty dzień znaczy błąd, a nie kwotę do pokazania.
    if (pierwsza.wyslano_o === null) throw new Error('Kwota bez dnia wysłania w odczycie wysłanych');

    const [{ skladki }, przelew] = await Promise.all([
      skladkiZeZmianami(client, kwoty, biuro !== null).then(udane),
      rachunekSkladek(client, tenantId, miesiac),
    ]);
    const odObecnego = biuro !== null && pierwsza.biuro_id === biuro.biuroId;
    const prowadzi = odObecnego || (biuro !== null && (await miesiacProwadziBiuro(tenantId, miesiac)) === 'biuro');
    const kto = biuro === null ? 'biuro, które wcześniej prowadziło firmę,' : odObecnego ? biuroLabel(biuro.nazwa) : 'poprzednie biuro firmy';
    return { stan: 'wyslane', dawne: biuro === null, odObecnego, prowadzi, kto, wyslanoO: pierwsza.wyslano_o, przelew, skladki };
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'biuro.kwoty-klienta' }, extra: { tenantId, miesiac } });
    return { stan: 'blad' };
  }
}

// ─── Pozycje strony ─────────────────────────────────────────────

/** Bez słowa o biurze: przy nieudanym odczycie nie wiadomo, czy firma je ma (Z-131). */
export const KWOT_NIE_ODCZYTANO = 'Nie udało się odczytać kwoty tej składki, więc jej tutaj nie pokazujemy. Odśwież stronę, a jeśli to nie pomoże, napisz do pomocy FaktWay.';
/** Jak w aplikacji: przy miesiącu starszym niż poprzedni niczego nie obiecujemy. */
export const nieWyslano = (miesiac: string, dzis: string) =>
  miesiac < shiftMonth(dzis.slice(0, 7), -1)
    ? `Biuro nie wysłało kwot za ${monthLabel(miesiac)}.`
    : `Biuro jeszcze nie wysłało kwot za ${monthLabel(miesiac)}. Kwoty i terminy pojawią się tutaj, gdy biuro je wyśle.`;

/** Pozycja „Do zapłaty”: jak z modułu albo składka z kwotą od biura. `nazwa`: gdy forma podatku nie jest znana. `czekaNaBiuro`: kwotę ma podać biuro, moduł jej nie liczy. */
export type PozycjaStrony = (PozycjaZeSkrotem & { odBiura?: undefined; nazwa?: string; czekaNaBiuro?: true }) | { rodzaj: SkladkaOdBiura['rodzaj']; odBiura: SkladkaOdBiura };

const SKLADKI = ['zus_spoleczne', 'zdrowotna'] as const;

/** Czy miesiąc prowadzi obecne biuro firmy: wtedy to ono liczy też podatek dochodowy i zatwierdza miesiąc. */
export const prowadziBiuro = (kwoty: KwotyOdBiura | null): boolean => kwoty?.stan === 'czeka' || (kwoty?.stan === 'wyslane' && kwoty.prowadzi);

/**
 * Pozycje i braki strony, gdy o składkach mówi biuro: w miejsce wyliczenia modułu wchodzi kwota od biura, zdanie, że jeszcze
 * jej nie wysłało, albo błąd odczytu. Podatek dochodowy ma zdanie, że policzy go biuro. VAT i braki, które nie dotyczą
 * tych pozycji, zostają bez zmian. Bez biura (`null`) wszystko jest jak z modułu.
 */
export function pozycjeZBiurem(miesiac: string, dzis: string, dane: DaneMiesiaca, kwoty: KwotyOdBiura | null): { pozycje: PozycjaStrony[]; braki: string[] } {
  const zModulu = dane.ok ? { pozycje: dane.pozycje, braki: [] } : { pozycje: [], braki: dane.braki };
  if (kwoty === null) return zModulu;
  const podatek = prowadziBiuro(kwoty);
  const skladka = (rodzaj: (typeof SKLADKI)[number], termin: PozycjaZeSkrotem['termin']): PozycjaStrony => {
    const odBiura = kwoty.stan === 'wyslane' ? kwoty.skladki.find((s) => s.rodzaj === rodzaj) : undefined;
    // Biuro zatwierdza i wysyła obie składki razem (00245), więc brak jednej z nich to błąd odczytu.
    return odBiura ? { rodzaj, odBiura } : { ok: false, rodzaj, termin, czekaNaBiuro: true, brak: kwoty.stan === 'czeka' ? nieWyslano(miesiac, dzis) : KWOT_NIE_ODCZYTANO };
  };
  if (dane.ok) {
    return {
      braki: [],
      pozycje: dane.pozycje.map((p): PozycjaStrony => {
        if (p.rodzaj === 'zus_spoleczne' || p.rodzaj === 'zdrowotna') return skladka(p.rodzaj, p.termin);
        return podatek && p.rodzaj !== 'vat' ? { ok: false, rodzaj: p.rodzaj, termin: p.termin, brak: PODATEK_POLICZY_BIURO } : p;
      }),
    };
  }
  // Miesiąc bez pozycji z modułu: kwoty od biura od niego nie zależą, a zdań o stawkach tych pozycji już nie ma.
  const sekcje: NazwaSekcji[] = ['zus', 'zdrowotna', ...(podatek ? (['ryczalt', 'skala', 'liniowy'] as const) : [])];
  const rok = Number(miesiac.slice(0, 4));
  // Styczeń: składka zdrowotna przy skali i liniowym bierze stawki poprzedniego roku (`rokZdrowotnej`).
  const zastapione = new Set([
    ...[rok, rok - 1].flatMap((r) => brakujace(r, sekcje).map((b) => b.komunikat)),
    ...sekcje.flatMap((s) => [brakDlaKlienta(s), brakDlaKlienta(s, true)]),
  ]);
  return {
    pozycje: [
      ...(podatek ? [{ ok: false as const, rodzaj: 'pit' as const, nazwa: 'Podatek dochodowy', termin: null, brak: PODATEK_POLICZY_BIURO }] : []),
      ...SKLADKI.map((rodzaj) => skladka(rodzaj, null)),
    ],
    braki: dane.braki.filter((b) => !zastapione.has(b)),
  };
}

// ─── Słowa jak w aplikacji ──────────────────────────────────────

const DZIEN = new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', day: 'numeric', month: 'long', year: 'numeric' });
const kwota = (gr: number) => `${formatPlMoney(gr / 100)} zł`;
const zapytaj = 'O dopłatę albo zwrot zapytaj biuro.';

/** `poZaplacie`: klient oznaczył poprzednią kwotę jako zapłaconą, więc o resztę pyta biuro, a termin go nie straszy. */
export interface ZmianaKwoty {
  poprzednia: string;
  zdanie: string;
  poZaplacie: boolean;
}

/** Te same słowa co `zmianaKwoty` w `mobile/src/lib/kwoty-biura.ts`; zgodność sprawdza `ksiegowosc-ten-miesiac-biuro.test.tsx`. */
export function zmianaKwoty(k: SkladkaOdBiura, dawne: boolean): ZmianaKwoty | null {
  const zaplacona = k.zaplaconoO !== null;
  const zKwoty = k.wczesniejsza ? `Biuro zmieniło tę kwotę z ${kwota(k.wczesniejsza.kwotaGr)} na ${kwota(k.kwotaGr)}` : null;
  // `poprzednia` jest tylko, gdy obecną kwotę wysłano raz; po ponownym wysłaniu dzień zapłaty zna już tylko `wczesniejsza`.
  const oznaczona = k.poprzednia ?? (k.wczesniejsza?.zaplaconoO ? { kwotaGr: k.wczesniejsza.kwotaGr, zaplaconoO: k.wczesniejsza.zaplaconoO } : null);
  if (oznaczona) {
    const poprzednia = `Poprzednia: ${kwota(oznaczona.kwotaGr)}, zapłacona ${DZIEN.format(new Date(oznaczona.zaplaconoO))}`;
    if (dawne) return { poprzednia, zdanie: 'Biuro zmieniło tę kwotę po zapłacie.', poZaplacie: true };
    // Po zapłaconej biuro wysłało jeszcze jedną, inną: ją też klient mógł zapłacić w banku.
    const inna = zKwoty !== null && k.wczesniejsza?.zaplaconoO === null;
    return { poprzednia, zdanie: `${inna ? zKwoty : 'Biuro zmieniło tę kwotę'}. ${zapytaj}`, poZaplacie: true };
  }
  // Zapłacona, a wcześniej było 0 zł: tamtego nie dało się zapłacić, więc nie ma o co pytać.
  if (zKwoty === null || (zaplacona && k.wczesniejsza?.kwotaGr === 0)) return null;
  const zdanie = zaplacona
    ? 'Jeśli z banku wyszły dwa pełne przelewy, o zwrot zapytaj biuro.'
    : `Jeśli z banku wyszedł już przelew za tę składkę, ${k.kwotaGr > 0 ? 'o dopłatę albo zwrot' : 'o zwrot'} zapytaj biuro.`;
  return { poprzednia: zKwoty, zdanie, poZaplacie: false };
}
