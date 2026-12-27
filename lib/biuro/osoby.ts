/**
 * Kto w biurze prowadzi którego klienta (Z-180, migracja 00300): typy, odczyt i zdania. To porządek pracy: o dostępie
 * do firmy dalej decyduje baza i członkostwo od klienta. Importują to też komponenty przeglądarki.
 */

import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { countLabel, plural } from '@/lib/i18n/plural';

export interface OsobaBiura {
  id: string;
  nazwa: string;
  /** Zalogowany. */
  ja: boolean;
  /** Właściciel biura przypisuje każdego, pracownik tylko siebie. */
  wlasciciel: boolean;
  /** Klienci, których prowadzi; tylko ci, których widzi zalogowany. */
  firmy: readonly string[];
}

/** Od dwóch osób. Pusta lista to biuro jednoosobowe, które nie ma się kim dzielić; `null`: nie udało się odczytać. */
export type OsobyBiura = readonly OsobaBiura[] | null;

interface WierszOsoby {
  user_id: string;
  nazwa: string | null;
  rola: 'wlasciciel' | 'pracownik';
  ja: boolean;
  firmy: string[];
}

function poprawnyWiersz(w: unknown): w is WierszOsoby {
  if (typeof w !== 'object' || w === null) return false;
  const r = w as Record<string, unknown>;
  return (
    typeof r.user_id === 'string' &&
    (r.nazwa === null || typeof r.nazwa === 'string') &&
    (r.rola === 'wlasciciel' || r.rola === 'pracownik') &&
    typeof r.ja === 'boolean' &&
    Array.isArray(r.firmy) && r.firmy.every((f) => typeof f === 'string')
  );
}

/** Jeden odczyt na stronę, bez względu na liczbę firm (`biuro_osoby`, 00300). Osoby według nazwiska, zalogowany pierwszy. */
export async function czytajOsobyBiura(client: KlientRpc): Promise<OsobyBiura> {
  try {
    const { data, error } = await client.rpc('biuro_osoby', {});
    if (error) throw new Error(error.message);
    if (!Array.isArray(data) || !data.every(poprawnyWiersz)) throw new Error('wiersz poza kształtem z 00300');
    const osoby = new Map<string, OsobaBiura>();
    // Kto pracuje w dwóch biurach zalogowanego, ma w wyniku dwa wiersze, a na ekranie jest jedną osobą.
    for (const w of data) {
      const juz = osoby.get(w.user_id);
      osoby.set(w.user_id, {
        id: w.user_id,
        nazwa: w.nazwa?.trim() || 'Osoba bez nazwy',
        ja: w.ja,
        wlasciciel: w.rola === 'wlasciciel' || (juz?.wlasciciel ?? false),
        firmy: [...(juz?.firmy ?? []), ...w.firmy],
      });
    }
    if (osoby.size < 2) return [];
    return [...osoby.values()].sort((a, b) => Number(b.ja) - Number(a.ja) || a.nazwa.localeCompare(b.nazwa, 'pl'));
  } catch (e) {
    console.error('[biuro] osoby prowadzące:', e instanceof Error ? e.message : e);
    return null;
  }
}

/** Firma → osoba, która ją prowadzi. Firmy bez osoby tu nie ma. */
export const prowadzacy = (osoby: OsobyBiura): ReadonlyMap<string, OsobaBiura> =>
  new Map((osoby ?? []).flatMap((o) => o.firmy.map((f): [string, OsobaBiura] => [f, o])));

export const NIEZNANE_OSOBY = 'Nie udało się sprawdzić, kto prowadzi klientów. Odśwież stronę za chwilę.';

/** Zdanie przy kliencie. */
export const ktoProwadzi = (osoba: OsobaBiura | undefined): string => (osoba === undefined ? 'Bez osoby prowadzącej' : `Prowadzi: ${osoba.ja ? 'Ty' : osoba.nazwa}`);

// ─── Wynik zapisu ───────────────────────────────────────────────

/** Wiersz `biuro_przypisz_osobe` (00300). `osoba`: kto prowadzi firmę po wywołaniu. */
export interface WynikFirmy {
  tenantId: string;
  wynik: 'zapisano' | 'bez_zmian' | 'zajete' | 'bez_dostepu';
  osoba: string | null;
}

const KLIENTOW = ['klienta', 'klientów', 'klientów'] as const;

/** Co się stało, zdanie po zdaniu. Firmy, których zapis nie objął, są wymienione z nazwy. `jeden`: na stronie klienta zapis widać obok. */
export function zdaniaPoZapisie(wyniki: readonly WynikFirmy[], osoba: string | null, osoby: readonly OsobaBiura[], nazwaFirmy: (tenantId: string) => string, jeden: boolean): string[] {
  const kto = (id: string | null) => osoby.find((o) => o.id === id)?.nazwa ?? 'inna osoba';
  const ja = osoby.some((o) => o.ja && o.id === osoba);
  const te = (wynik: WynikFirmy['wynik']) => wyniki.filter((w) => w.wynik === wynik);
  const zapisane = te('zapisano').length;
  const bezZmian = te('bez_zmian').length;
  const zajete = te('zajete');
  const bezDostepu = te('bez_dostepu').map((w) => nazwaFirmy(w.tenantId));
  const zdania: string[] = [];
  if (zapisane > 0 && !jeden) {
    zdania.push(
      osoba === null
        ? `${countLabel(zapisane, ['klient został', 'klienci zostali', 'klientów zostało'])} bez osoby prowadzącej.`
        : `Przypisano ${countLabel(zapisane, KLIENTOW)}. Prowadzi: ${ja ? 'Ty' : kto(osoba)}.`,
    );
  }
  if (bezZmian > 0 && !jeden) zdania.push(`Bez zmian, bo tak już było: ${countLabel(bezZmian, ['klient', 'klienci', 'klientów'])}.`);
  if (zajete.length > 0) {
    zdania.push(`Bez zmian, bo prowadzi już ktoś inny: ${zajete.map((w) => `${nazwaFirmy(w.tenantId)} (${kto(w.osoba)})`).join(', ')}.`);
  }
  if (bezDostepu.length > 0) {
    zdania.push(
      `Nie przypisano, bo ${kto(osoba)} nie ma dostępu do ${plural(bezDostepu.length, ['tej firmy', 'tych firm', 'tych firm'])}: ${bezDostepu.join(', ')}. Dostęp daje właściciel firmy zaproszeniem.`,
    );
  }
  return zdania;
}
