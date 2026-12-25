import 'server-only';

/**
 * Kontrola pliku JPK_V7M wgranego przez pracownika biura (Z-032): dostęp do
 * firmy z adresu, odczyt pliku i porównanie z fakturami z KSeF.
 *
 * Plik żyje tylko w pamięci tego żądania: nic tu nie zapisuje ani nie loguje.
 * Na prośbę biura trasa zapisuje sam wynik (`kontrola-jpk-zapis.ts`).
 */

import { createHash } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';
import iconv from 'iconv-lite';

import { maDostepDoBiura } from '@/lib/biuro/dostep';
import { porownajZJpk, type DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import { czytajFakturyFirmy } from '@/lib/biuro/kontrola-jpk-dane';
import { liczbaFakturMiesiaca } from '@/lib/biuro/ocena-jpk';
import { otworzKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { parseJpkV7mXml, type PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { AcceptedInvoiceEnvironmentIncompleteError } from '@/lib/ksef/accounting-provenance';
import { MEMBERSHIP_RETRY_MESSAGE, requireVerifiedUser } from '@/lib/supabase/auth-context';
import { authorizeUpload, type UploadRefusal } from '@/lib/uploads/server';

export interface KlientKontroli {
  /** Klient sesji z firmą z adresu w nagłówku, więc RLS pokazuje tylko ją. */
  client: SupabaseClient;
  tenantId: string;
  user: { id: string };
}

const odmowa = (status: number, reason: UploadRefusal['reason'], error: string): UploadRefusal => ({ ok: false, status, reason, error });

/**
 * Dostęp do firmy z adresu, a nie z ciasteczka. `requireVerifiedUser` odmawia bez
 * sesji i bez drugiego składnika (AAL1), potem przerwa techniczna, flaga i praca
 * w biurze, a na końcu `moi_klienci_biura()` w `otworzKlienta`: firma prowadzona
 * przez to biuro, w której ta osoba ma aktywne membership.
 * Firma po końcu abonamentu też przechodzi: kontrola niczego nie zmienia w jej danych,
 * a wynik to notatka biura, jak „Sprawdzone” (`app/actions/biuro-miesiac.ts`). O prawie do
 * zapisu decyduje jeszcze raz baza (00274).
 */
export async function authorizeBiuroUpload(tenantId: string): Promise<UploadRefusal | { ok: true; ctx: KlientKontroli }> {
  const sesja = await authorizeUpload({ maintenanceGate: true, granica: requireVerifiedUser });
  if (!sesja.ok) return sesja;
  let wBiurze: boolean;
  try {
    wBiurze = await maDostepDoBiura();
  } catch {
    return odmowa(503, 'auth_unavailable', MEMBERSHIP_RETRY_MESSAGE);
  }
  if (!wBiurze) return odmowa(403, 'forbidden', 'Panel biura jest niedostępny. Odśwież stronę.');
  const klient = await otworzKlienta(tenantId);
  if (klient.ok) return { ok: true, ctx: { client: klient.client, tenantId, user: { id: klient.userId } } };
  return klient.powod === 'odczyt'
    ? odmowa(503, 'auth_unavailable', MEMBERSHIP_RETRY_MESSAGE)
    : odmowa(403, 'forbidden', 'Nie masz dostępu do tej firmy. Odśwież listę klientów.');
}

type Odmowa = { ok: false; status: number; komunikat: string };

/** Kodowanie z deklaracji XML, a bez niej UTF-8. Zgadywane litery dałyby zły numer dokumentu, więc inny plik to `null`. */
function tekstXml(bajty: Buffer): string | null {
  const kodowanie = /^\s*<\?xml[^>]*encoding=["']([A-Za-z0-9_.:-]+)["']/.exec(bajty.subarray(0, 200).toString('latin1'))?.[1] ?? 'utf-8';
  if (!/^utf-?8$/i.test(kodowanie)) return iconv.encodingExists(kodowanie) ? iconv.decode(bajty, kodowanie) : null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bajty);
  } catch {
    return null;
  }
}

export async function odczytajPlikJpk(plik: File): Promise<Odmowa | { ok: true; plik: PlikJpkV7m; sha256: string }> {
  const bajty = Buffer.from(await plik.arrayBuffer());
  const xml = tekstXml(bajty);
  if (xml === null) {
    return { ok: false, status: 422, komunikat: 'Nie da się odczytać znaków w tym pliku. Wgraj plik XML w kodowaniu UTF-8, tak jak zapisuje go program do JPK.' };
  }
  const wynik = parseJpkV7mXml(xml);
  return wynik.ok
    ? { ...wynik, sha256: createHash('sha256').update(bajty).digest('hex') }
    : { ok: false, status: wynik.kod === 'za_duzy' ? 413 : 422, komunikat: wynik.komunikat };
}

/** Błąd bazy rzuca. Zły NIP i zły miesiąc odmawiają przed odczytem faktur. */
export async function porownajPlikFirmy(
  { client, tenantId }: Pick<KlientKontroli, 'client' | 'tenantId'>,
  miesiac: string,
  plik: PlikJpkV7m,
): Promise<Odmowa | { ok: true; dopasowanie: DopasowanieJpk; fakturMiesiaca: number }> {
  const firma = await client.from('tenants').select('nip').eq('id', tenantId).maybeSingle();
  if (firma.error || !firma.data) throw new Error('Nie można odczytać NIP firmy do kontroli JPK');
  // Bez faktur porównanie sprawdza sam nagłówek pliku.
  const zlyPlik = porownajZJpk({ nip: (firma.data as { nip: string | null }).nip, miesiac, faktury: [] }, plik);
  if (!zlyPlik.ok) return { ok: false, status: 422, komunikat: zlyPlik.komunikat };
  try {
    const faktury = await czytajFakturyFirmy(client, tenantId, miesiac, plik);
    const wynik = porownajZJpk(faktury, plik);
    return wynik.ok ? { ok: true, dopasowanie: wynik.dopasowanie, fakturMiesiaca: liczbaFakturMiesiaca(faktury) } : { ok: false, status: 422, komunikat: wynik.komunikat };
  } catch (error) {
    if (!(error instanceof AcceptedInvoiceEnvironmentIncompleteError)) throw error;
    return {
      ok: false, status: 409,
      komunikat: 'Część przyjętych faktur tej firmy nie ma zapisanego środowiska KSeF, więc nie porównujemy pliku: któraś faktura mogłaby wypaść z listy. Napisz do nas przez Pomoc.',
    };
  }
}
