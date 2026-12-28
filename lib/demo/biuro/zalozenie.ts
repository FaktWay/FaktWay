/**
 * Zakładanie biura demo (Z-005, Z-038) i przywracanie jego firm (Z-041). Wołają to
 * skrypt `scripts/demo/biuro-demo.ts` i reset w tle (`lib/jobs/runners/biuro-demo-reset.ts`).
 * Reset niczego tu nie zakłada od nowa: konta, nazwa i logo biura zostają.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { BiuroRow } from '@/lib/biuro/db-types';
import { NIE_O_TYTULACH_W_BAZIE } from '@/lib/ksiegowosc/skladki-pytania';

import { BIURO_ID, BIURO_NAZWA, FIRMY_DEMO, KLIENT_EMAIL, KLIENT_ID, KONTO_EMAIL, KONTO_ID, NR_KLIENTA, osobaFirmy, POWIAZANIE_O, PRACOWNICY_DEMO, PROFIL_OD } from './dane';
import { sprawdz } from './dokumenty';

export function wymagana(nazwa: string): string {
  const wartosc = process.env[nazwa]?.trim();
  if (!wartosc) throw new Error(`Brakuje zmiennej ${nazwa} (docs/runbooks/biuro-demo.md).`);
  return wartosc;
}

export async function wierszBiura(admin: SupabaseClient): Promise<BiuroRow | null> {
  const { data, error } = await admin.from('biura').select('*').eq('id', BIURO_ID).maybeSingle();
  sprawdz('Odczyt biura', error);
  return data as BiuroRow | null;
}

export const KONTA = [
  { id: KONTO_ID, email: KONTO_EMAIL, nazwa: 'Konto Demo', haslo: 'BIURO_DEMO_HASLO' },
  { id: KLIENT_ID, email: KLIENT_EMAIL, nazwa: 'Klient Demo', haslo: 'BIURO_DEMO_HASLO_KLIENTA' },
  ...PRACOWNICY_DEMO.map((o) => ({ ...o, haslo: 'BIURO_DEMO_HASLO' as const })),
] as const;

type Konto = Omit<(typeof KONTA)[number], 'haslo'> & { password: string };

/** Hasła wszystkich kont, zanim cokolwiek powstanie: bez drugiego zostałoby biuro bez konta klienta. */
export const kontaZHaslami = (): Konto[] => KONTA.map(({ haslo, ...konto }) => ({ ...konto, password: wymagana(haslo) }));

export async function jestKonto(admin: SupabaseClient, { id, email }: Pick<Konto, 'id' | 'email'>): Promise<boolean> {
  const { data, error } = await admin.auth.admin.getUserById(id);
  if (data.user) return true;
  if (error && error.status !== 404) throw new Error(`Odczyt konta ${email}: ${error.message}`);
  return false;
}

async function zalozKonto(admin: SupabaseClient, { id, email, nazwa, password }: Konto): Promise<void> {
  if (await jestKonto(admin, { id, email })) return;
  const wynik = await admin.auth.admin.createUser({ id, email, password, email_confirm: true, user_metadata: { full_name: nazwa } });
  sprawdz(`Założenie konta ${email}`, wynik.error);
}

/** Dokłada brakujące wiersze; istniejących nie rusza. */
async function uzupelnij(admin: SupabaseClient, tabela: string, wiersze: Record<string, unknown>[], klucz: string): Promise<void> {
  const { error } = await admin.from(tabela).upsert(wiersze, { onConflict: klucz, ignoreDuplicates: true });
  sprawdz(`Zapis do ${tabela}`, error);
}

/** Te same granice co `biura_nazwa_check` (00243), ale przed pierwszym zapisem i po polsku. */
function poprawnaNazwa(tekst: string): string {
  const nazwa = tekst.trim();
  if (nazwa.length < 2 || nazwa.length > 120 || /\p{Cc}/u.test(nazwa) || !/[\p{L}\p{N}]/u.test(nazwa)) {
    throw new Error('Nazwa biura musi mieć od 2 do 120 znaków i co najmniej jedną literę albo cyfrę.');
  }
  return nazwa;
}

export async function zalozBiuroDemo(admin: SupabaseClient, opcje: { nazwa?: string } = {}): Promise<BiuroRow> {
  const nazwa = opcje.nazwa === undefined ? undefined : poprawnaNazwa(opcje.nazwa);
  const konta = kontaZHaslami();
  const zastane = await wierszBiura(admin);
  if (zastane && !zastane.demo) throw new Error('Biuro o identyfikatorze biura demo nie ma znacznika demo. Niczego nie zmieniam.');

  for (const konto of konta) await zalozKonto(admin, konto);
  if (zastane && nazwa) {
    const { error } = await admin.from('biura').update({ nazwa }).eq('id', BIURO_ID).eq('demo', true);
    sprawdz('Zmiana nazwy biura', error);
  }
  await uzupelnij(admin, 'biura', [{ id: BIURO_ID, nazwa: nazwa ?? BIURO_NAZWA, demo: true }], 'id');
  await przywrocFirmy(admin);

  const biuro = await wierszBiura(admin);
  if (!biuro) throw new Error('Biuro demo zniknęło w trakcie pracy skryptu.');
  return biuro;
}

/** Firmy, profile, dostęp kont i to, kto prowadzi którą firmę. Biuro i konta muszą już być; ich nazwy, logo i haseł nie rusza. */
export async function przywrocFirmy(admin: SupabaseClient): Promise<void> {
  await uzupelnij(admin, 'biuro_pracownicy', [
    { biuro_id: BIURO_ID, user_id: KONTO_ID, rola: 'wlasciciel' },
    ...PRACOWNICY_DEMO.map((o) => ({ biuro_id: BIURO_ID, user_id: o.id, rola: 'pracownik' })),
  ], 'user_id,biuro_id');
  await uzupelnij(admin, 'tenants', FIRMY_DEMO.map((f) => ({ id: f.id, nip: f.nip, name: f.nazwa })), 'id');
  await uzupelnij(
    admin,
    'tax_profiles',
    // Bez odpowiedzi o wieku: zaraz potem `dokumenty.ts` daje każdej firmie składki preferencyjne, a one tego pytania nie mają.
    FIRMY_DEMO.filter((f) => f.forma).map((f) => ({
      tenant_id: f.id, valid_from: PROFIL_OD, forma: f.forma, stawka_domyslna: f.stawka, zus_etap: 'pelny', zus_inne_osoby: 'nie', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: NIE_O_TYTULACH_W_BAZIE,
    })),
    'tenant_id,valid_from',
  );
  // Odebrany na pokazie dostęp zostawia wiersz ze statusem `revoked` (00103), więc role i statusy wracają, a nie tylko brakujące wiersze.
  const dostep = await admin.from('memberships').upsert(
    [
      ...[KONTO_ID, ...PRACOWNICY_DEMO.map((o) => o.id)].flatMap((user_id) => FIRMY_DEMO.map((f) => ({ organization_id: f.id, user_id, role: 'accountant', status: 'active' }))),
      { organization_id: FIRMY_DEMO[NR_KLIENTA]!.id, user_id: KLIENT_ID, role: 'owner', status: 'active' },
    ],
    { onConflict: 'organization_id,user_id' },
  );
  sprawdz('Zapis do memberships', dostep.error);
  await uzupelnij(admin, 'biuro_klienci', FIRMY_DEMO.map((f) => ({ biuro_id: BIURO_ID, tenant_id: f.id, rodzaj: f.rodzaj })), 'tenant_id');
  // Osobno, bo firmy z biura założonego przed Z-121 mają dzień pierwszego uruchomienia.
  const powiazanie = await admin.from('biuro_klienci').update({ created_at: POWIAZANIE_O }).eq('biuro_id', BIURO_ID).in('tenant_id', FIRMY_DEMO.map((f) => f.id));
  sprawdz('Zapis dnia powiązania firm', powiazanie.error);
  // Dopiero po dostępie i składzie biura: osoby bez nich baza nie przyjmie (00300). Zmiany z pokazu znikają.
  for (const osoba of [KONTO_ID, ...PRACOWNICY_DEMO.map((o) => o.id), null]) {
    const firmy = FIRMY_DEMO.filter((_, nr) => osobaFirmy(nr) === osoba).map((f) => f.id);
    const podzial = await admin.from('biuro_klienci').update({ osoba }).eq('biuro_id', BIURO_ID).in('tenant_id', firmy);
    sprawdz('Zapis osób prowadzących', podzial.error);
  }
  // Pokaz zaczyna się od „Wszyscy”, więc liczby z runbooka się zgadzają.
  const widok = await admin.from('users').update({ biuro_widok: null }).in('id', KONTA.map((k) => k.id));
  sprawdz('Zapis widoku', widok.error);
}
