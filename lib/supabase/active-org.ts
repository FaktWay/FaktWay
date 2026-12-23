/**
 * Centralna nazwa cookie i nagłówka dla aktywnej organizacji multi-org.
 *
 * Cookie ustawia `setActiveOrganizationAction` po zalogowaniu / wyborze
 * w org switcherze. Każdy server-side klient Supabase (server.ts, `proxy.ts` /
 * `lib/supabase/middleware.ts`).
 * dokleja wartość jako nagłówek `x-active-org`, który PostgREST udostępnia
 * funkcji `public.get_current_tenant_id()` przez `request.headers`.
 *
 * Funkcja w bazie (00037) waliduje, że zalogowany user jest aktywnym
 * członkiem przekazanej org — przekazanie obcego id przez klienta nic nie
 * daje, bo helper zwróci NULL i wszystkie polityki RLS odmówią dostępu.
 */
import { cookies } from 'next/headers';

export const ACTIVE_ORG_COOKIE = 'ksef.active_org';
export const ACTIVE_ORG_HEADER = 'x-active-org';

/**
 * Tu panel odsyła, gdy firma z ciasteczka jest nieaktualna. Strony pod tym
 * adresem nie ma: proxy wybiera firmę tak jak przy braku ciasteczka i wraca pod
 * `dalej`, a osobę bez firm odsyła do panelu biura albo na `/onboarding`.
 * Komponent serwerowy sam nie zapisze ciasteczka, a proxy nie sprawdza go przy
 * każdym żądaniu.
 *
 * Zawsze kończy się pełnym wczytaniem strony. Next przy przejściu w przeglądarce
 * nie pobiera ponownie ramki, którą już ma, więc powrót z panelu do panelu
 * zostawiał pustą stronę albo menu poprzedniej firmy.
 */
export const WYBOR_FIRMY = '/wybor-firmy';

export function adresWyboruFirmy(sciezka: string): string {
  return `${WYBOR_FIRMY}?${new URLSearchParams({ dalej: sciezka })}`;
}

/**
 * Odczyt aktywnej organizacji z cookies, z walidacją UUID.
 * Używaj w Server Components, w których nie chcesz pełnego
 * `requireUserAndActiveOrg()` (np. layout, który nie modyfikuje danych).
 */
export async function getActiveOrgIdFromCookies(): Promise<string | null> {
  const store = await cookies();
  const v = store.get(ACTIVE_ORG_COOKIE)?.value;
  return isUuid(v) ? v : null;
}

/**
 * Walidacja UUID v4-ish — 36 znaków + prawidłowe pozycje myślników.
 * Nie chcemy doklejać śmieci jako nagłówka HTTP.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
