/**
 * Powiadomienia od biura dla firmy klienta (Z-033): o pytaniach i o wysłanych
 * kwotach. Sam zapis w `app_notifications`, bez push (Z-049). Pracownicy biura, które
 * prowadzi firmę, ich nie dostają (warunek w `app_notification_publish`, 00273).
 *
 * Są dodatkiem do pracy, która już się udała (karty pytań, wysłane kwoty), więc
 * zapis nie rzuca: błąd idzie do logu i Sentry i wraca jako `blad`.
 */

import * as Sentry from '@sentry/nextjs';

import { publishAppNotification } from '@/lib/app-notifications/publish';
import { biuroKwotyNotification, biuroPytaniaNotification, kluczKwotBiura } from '@/lib/app-notifications/texts';
import type { AppNotificationInput } from '@/lib/app-notifications/types';
import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { createAdminClient } from '@/lib/supabase/admin';

export type WynikPowiadomienia =
  /** `nowe`: ile osób dostało wpis teraz; 0, gdy ten sam wpis już był albo w firmie są tylko pracownicy biura. */
  | { status: 'zapisane'; nowe: number }
  /** Firma nie ma biura albo biura są wyłączone. */
  | { status: 'bez_biura' }
  | { status: 'brak_pytan' }
  | { status: 'blad' };

/**
 * Najwyżej jedno na firmę dziennie (dzień w Europe/Warsaw). `policz` oddaje
 * liczbę otwartych pytań do klienta; nie jest wołane dla firmy bez biura.
 */
export function powiadomOPytaniach(tenantId: string, policz: () => Promise<number>): Promise<WynikPowiadomienia> {
  return powiadom(tenantId, async (nazwaBiura) => {
    const liczba = await policz();
    return liczba > 0 ? biuroPytaniaNotification({ tenantId, nazwaBiura, liczba, dzien: todayInWarsaw() }) : null;
  });
}

/** Jedno na wersję kwot wysłaną klientowi. `miesiac`: RRRR-MM, `poprawka`: wynik `czyPoprawka` dla tej wersji. */
export function powiadomOKwotach(tenantId: string, miesiac: string, { wersja, poprawka }: { wersja: number; poprawka: boolean }): Promise<WynikPowiadomienia> {
  return powiadom(tenantId, async (nazwaBiura) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(miesiac) || !Number.isSafeInteger(wersja) || wersja < 1) {
      throw new Error('Powiadomienie o kwotach wymaga miesiąca RRRR-MM i numeru wersji');
    }
    return biuroKwotyNotification({ tenantId, nazwaBiura, miesiac, wersja, poprawka });
  });
}

/**
 * Firmy z `wersje` (firma → wysłana wersja kwot) bez żadnego wpisu o tej wersji: zapis padł albo praca
 * urwała się po wysłaniu. Zapis to jeden INSERT dla wszystkich odbiorców w firmie, więc jeden wpis znaczy komplet. Firmy, w której
 * są tylko pracownicy biura, tu nie ma: nikt nie dostanie wpisu, więc zaległość nigdy by nie zniknęła. Klucz serwisowy, bo RLS oddaje
 * każdemu tylko jego wpisy; firmy podaje wołający, już po sprawdzeniu dostępu. Błąd odczytu rzuca.
 */
export async function firmyBezPowiadomieniaOKwotach(miesiac: string, wersje: ReadonlyMap<string, number>): Promise<Set<string>> {
  const klucze = [...new Set([...wersje.values()].map((w) => kluczKwotBiura(miesiac, w)))];
  const db = createAdminClient();
  const wpisy = await readAllByIdInList<{ id: string; tenant_id: string; object_key: string }>('powiadomienia o kwotach', [...wersje.keys()], (firmy, afterId, limit) => {
    let q = db.from('app_notifications').select('id, tenant_id, object_key').eq('kind', 'biuro_kwoty').in('object_key', klucze).in('tenant_id', firmy);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const sa = new Set(wpisy.map((w) => `${w.tenant_id} ${w.object_key}`));
  const bez = [...wersje].filter(([firma, wersja]) => !sa.has(`${firma} ${kluczKwotBiura(miesiac, wersja)}`)).map(([firma]) => firma);
  return firmyZKontemKlienta(bez);
}

/** Tyle firm naraz: PostgREST oddaje najwyżej 1000 wierszy, a ucięta firma wyglądałaby na taką bez konta. */
const FIRM_NARAZ = 500;

/**
 * Firmy z listy, w których ktoś spoza prowadzącego je biura ma konto z dostępem, czyli zobaczy kwoty i powiadomienie
 * (`biuro_firmy_z_odbiorca`, 00273). Klucz serwisowy, bo funkcja jest tylko dla niego; firmy podaje wołający,
 * już po sprawdzeniu dostępu. Błąd odczytu rzuca: „nie wiadomo” to nie to samo co „nikt nie ma konta”.
 */
export async function firmyZKontemKlienta(firmy: readonly string[]): Promise<Set<string>> {
  const zKontem = new Set<unknown>();
  for (let od = 0; od < firmy.length; od += FIRM_NARAZ) {
    const { data, error } = await (createAdminClient() as unknown as KlientRpc).rpc('biuro_firmy_z_odbiorca', { p_tenants: firmy.slice(od, od + FIRM_NARAZ) });
    if (error || !Array.isArray(data)) throw new Error(`konta po stronie klienta: ${error?.message ?? 'odpowiedź poza kształtem z 00273'}`);
    for (const firma of data) zKontem.add(firma);
  }
  return new Set(firmy.filter((firma) => zKontem.has(firma)));
}

async function powiadom(
  tenantId: string,
  zbuduj: (nazwaBiura: string) => Promise<AppNotificationInput | null>,
): Promise<WynikPowiadomienia> {
  let wpis: AppNotificationInput | null;
  try {
    const biuro = await czytajBiuroKlienta(createAdminClient(), tenantId);
    if (!biuro) return { status: 'bez_biura' };
    wpis = await zbuduj(biuro.nazwa);
  } catch (error) {
    console.error('[biuro] powiadomienie klienta:', error instanceof Error ? error.message : String(error));
    Sentry.captureException(error, { tags: { area: 'biuro-powiadomienia' }, extra: { tenantId } });
    return { status: 'blad' };
  }
  if (!wpis) return { status: 'brak_pytan' };
  // Swój błąd zapisu zgłasza sama.
  const wynik = await publishAppNotification(wpis);
  return wynik.ok ? { status: 'zapisane', nowe: wynik.created } : { status: 'blad' };
}
