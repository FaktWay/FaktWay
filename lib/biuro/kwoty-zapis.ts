/**
 * Kwoty zatwierdzone przez biuro (Z-025, migracja 00245): zatwierdzenie,
 * wysłanie, „zapłacone” i odczyt.
 *
 * Wszystko klientem z sesji użytkownika: o tym, kto może, decyduje baza
 * z `auth.uid()`. Odmowa i błąd to `{ ok: false }` z powodem, nigdy pusta lista.
 *
 * Typy ręcznie, bo `types/database.ts` powstaje z produkcji dopiero po wgraniu
 * migracji (docs/runbooks/wgrywanie-migracji.md); wzór: `lib/flo/db-types.ts`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/** Rodzaje z CHECK w 00245. Podatek dochodowy i VAT liczy biuro w swoim programie. */
export const RODZAJE_KWOT = ['zus_spoleczne', 'zdrowotna'] as const;
export type RodzajKwoty = (typeof RODZAJE_KWOT)[number];

/** Wiersz tabeli `biuro_kwoty`. */
export interface BiuroKwotaRow {
  id: string;
  /** Biuro, które zatwierdziło; null, gdy je usunięto. */
  biuro_id: string | null;
  tenant_id: string;
  /** `RRRR-MM-01`. */
  miesiac: string;
  wersja: number;
  rodzaj: RodzajKwoty;
  kwota_gr: number;
  /** `RRRR-MM-DD`. */
  termin: string;
  zatwierdzil: string | null;
  zatwierdzono_o: string;
  wyslano_o: string | null;
  zaplacono_o: string | null;
  zaplacil: string | null;
}

/** Jedna kwota do zatwierdzenia; te same nazwy pól czyta `biuro_zatwierdz_miesiac`. */
export type KwotaDoZatwierdzenia = Pick<BiuroKwotaRow, 'rodzaj' | 'kwota_gr' | 'termin'>;

export type WynikWysylki = 'wyslano' | 'niezatwierdzony' | 'brak_dostepu';
const WYNIKI_WYSYLKI: ReadonlySet<unknown> = new Set<WynikWysylki>(['wyslano', 'niezatwierdzony', 'brak_dostepu']);

/** Tyle firm przyjmuje jedno wywołanie `biuro_wyslij_kwoty`; PostgREST więcej wierszy by uciął. */
const LIMIT_FIRM = 1000;

/**
 * `nowsza_wersja`: biuro wysłało już poprawione kwoty, ekran trzeba odświeżyć.
 * `odrzucone`: baza nie przyjęła wartości. `blad`: nie wiadomo, co się stało.
 */
export type PowodOdmowy = 'brak_dostepu' | 'odrzucone' | 'nowsza_wersja' | 'blad';
export type Odmowa = { ok: false; powod: PowodOdmowy };

/** 22P02 to zły identyfikator, 22023 i 22008 z funkcji i rzutowania daty, 23502, 23505 i 23514 z więzów tabeli. */
const KODY_ODRZUCENIA: ReadonlySet<string> = new Set(['22P02', '22023', '22007', '22008', '23502', '23505', '23514']);

function odmowa(gdzie: string, error: { code?: string; message: string }): Odmowa {
  if (error.code === '42501') return { ok: false, powod: 'brak_dostepu' };
  if (error.message === 'newer_version_sent') return { ok: false, powod: 'nowsza_wersja' };
  console.error(`[biuro] ${gdzie}:`, error.code, error.message);
  return { ok: false, powod: KODY_ODRZUCENIA.has(error.code ?? '') ? 'odrzucone' : 'blad' };
}

function wyjatek(gdzie: string, e: unknown): Odmowa {
  console.error(`[biuro] ${gdzie}:`, e instanceof Error ? e.message : e);
  return { ok: false, powod: 'blad' };
}

// ─── Zapis ──────────────────────────────────────────────────────

/**
 * Zapisuje nową wersję wszystkich kwot miesiąca `RRRR-MM` i zatwierdza go.
 * Zmienione kwoty to kolejna wersja, która czeka na wysłanie. Te same kwoty
 * (drugie kliknięcie, ponowienie) oddają numer dotychczasowej i nie cofają wysłania.
 */
export async function zatwierdzMiesiacKlienta(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string,
  kwoty: readonly KwotaDoZatwierdzenia[],
): Promise<{ ok: true; wersja: number } | Odmowa> {
  try {
    const { data, error } = await client.rpc('biuro_zatwierdz_miesiac', {
      p_tenant: tenantId,
      p_miesiac: `${miesiac}-01`,
      p_kwoty: kwoty.map(({ rodzaj, kwota_gr, termin }) => ({ rodzaj, kwota_gr, termin })),
    });
    if (error) return odmowa('zatwierdzenie miesiąca', error);
    if (!Number.isSafeInteger(data) || data < 1) throw new Error('odpowiedź funkcji nie jest numerem wersji');
    return { ok: true, wersja: data as number };
  } catch (e) {
    return wyjatek('zatwierdzenie miesiąca', e);
  }
}

/**
 * Wysyła klientom ostatnią zatwierdzoną wersję. Wynik ma każda firma z listy;
 * `wyslano` także wtedy, gdy ta wersja poszła już wcześniej (data zostaje).
 */
export async function wyslijKwotyKlientom(
  client: SupabaseClient,
  tenantIds: readonly string[],
  miesiac: string,
): Promise<{ ok: true; wyniki: Map<string, WynikWysylki> } | Odmowa> {
  const firmy = [...new Set(tenantIds.map((id) => id.toLowerCase()))];
  const wyniki = new Map<string, WynikWysylki>();
  if (firmy.length === 0) return { ok: true, wyniki };
  if (firmy.length > LIMIT_FIRM) return { ok: false, powod: 'odrzucone' };
  try {
    const { data, error } = await client.rpc('biuro_wyslij_kwoty', { p_tenants: firmy, p_miesiac: `${miesiac}-01` });
    if (error) return odmowa('wysłanie kwot', error);
    if (!Array.isArray(data)) throw new Error('odpowiedź funkcji nie jest listą');
    for (const w of data as { tenant_id: string; wynik: WynikWysylki }[]) {
      if (!WYNIKI_WYSYLKI.has(w.wynik)) throw new Error('nieznany wynik wysłania');
      wyniki.set(w.tenant_id, w.wynik);
    }
    if (wyniki.size !== firmy.length || !firmy.every((id) => wyniki.has(id))) throw new Error('brak wyniku dla części firm');
    return { ok: true, wyniki };
  } catch (e) {
    return wyjatek('wysłanie kwot', e);
  }
}

/** Klient (owner albo admin firmy) oznacza widoczną kwotę jako zapłaconą albo to cofa. */
export async function oznaczKwoteZaplacona(
  client: SupabaseClient,
  kwotaId: string,
  zaplacone: boolean,
): Promise<{ ok: true } | Odmowa> {
  try {
    const { error } = await client.rpc('klient_oznacz_zaplacone', { p_id: kwotaId, p_zaplacone: zaplacone });
    return error ? odmowa('oznaczenie zapłaty', error) : { ok: true };
  } catch (e) {
    return wyjatek('oznaczenie zapłaty', e);
  }
}

// ─── Odczyt ─────────────────────────────────────────────────────

const TEKSTY = ['id', 'tenant_id', 'miesiac', 'termin', 'zatwierdzono_o'] as const;
const TEKSTY_LUB_NULL = ['biuro_id', 'zatwierdzil', 'wyslano_o', 'zaplacono_o', 'zaplacil'] as const;

function poprawnaKwota(w: unknown): w is BiuroKwotaRow {
  if (typeof w !== 'object' || w === null) return false;
  const r = w as Record<string, unknown>;
  return (
    TEKSTY.every((k) => typeof r[k] === 'string') &&
    TEKSTY_LUB_NULL.every((k) => r[k] === null || typeof r[k] === 'string') &&
    Number.isSafeInteger(r.wersja) &&
    Number.isSafeInteger(r.kwota_gr) && (r.kwota_gr as number) >= 0 &&
    (RODZAJE_KWOT as readonly unknown[]).includes(r.rodzaj)
  );
}

export type WynikKwot = { ok: true; kwoty: BiuroKwotaRow[] } | Odmowa;

/** Jedna wersja jednego miesiąca, najnowsza pasująca; składki społeczne przed zdrowotną. */
async function najnowszaWersja(
  client: SupabaseClient,
  tenantId: string,
  miesiac: string | undefined,
  tylkoWyslane: boolean,
): Promise<WynikKwot> {
  try {
    let zapytanie = client.from('biuro_kwoty').select('*').eq('tenant_id', tenantId);
    if (miesiac !== undefined) zapytanie = zapytanie.eq('miesiac', `${miesiac}-01`);
    if (tylkoWyslane) zapytanie = zapytanie.not('wyslano_o', 'is', null);
    // Wersja ma najwyżej jeden wiersz na rodzaj, więc pierwsze wiersze to cała najnowsza.
    const { data, error } = await zapytanie
      .order('miesiac', { ascending: false })
      .order('wersja', { ascending: false })
      .order('rodzaj', { ascending: false })
      .limit(RODZAJE_KWOT.length);
    if (error) return odmowa('odczyt kwot', error);
    if (!Array.isArray(data) || !data.every(poprawnaKwota)) throw new Error('wiersz poza kształtem z 00245');
    return { ok: true, kwoty: data.filter((k) => k.miesiac === data[0].miesiac && k.wersja === data[0].wersja) };
  } catch (e) {
    return wyjatek('odczyt kwot', e);
  }
}

/**
 * Co widzi klient: ostatnia wysłana wersja miesiąca `RRRR-MM`, a bez miesiąca
 * ostatniego miesiąca z wysłanymi kwotami. Pusta lista: biuro nic nie wysłało.
 * Klient bazy musi mieć nagłówek aktywnej firmy.
 */
export function czytajWyslaneKwoty(client: SupabaseClient, tenantId: string, miesiac?: string): Promise<WynikKwot> {
  return najnowszaWersja(client, tenantId, miesiac, true);
}

/** Dla panelu biura: ostatnia zatwierdzona wersja, także niewysłana (`wyslano_o` puste). */
export function czytajZatwierdzoneKwoty(client: SupabaseClient, tenantId: string, miesiac: string): Promise<WynikKwot> {
  return najnowszaWersja(client, tenantId, miesiac, false);
}
