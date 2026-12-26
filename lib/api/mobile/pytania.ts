import 'server-only';

import type { NextResponse } from 'next/server';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type { PytaniaOdpowiedz, PytanieOdBiura } from '@/lib/api/mobile/kontrakt-pytania';
import { MobileUpstreamError, mobileJson } from '@/lib/api/mobile/responses';
import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import { czytajPolaczoneKopie, zKosztami, type KosztKarty } from '@/lib/biuro/miesiac-klienta-dane';
import { trescPytania } from '@/lib/biuro/tresc-pytania';
import { czyOdpowiadaNaPytania } from '@/lib/biuro/widok-kwot';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { proposalApprovalVersion } from '@/lib/flo/approval-version';
import type { FloProposalRow } from '@/lib/flo/db-types';
import {
  czyPytanieDoKlienta, czytajZgodyPrzerwanych, domykaZgode, RODZAJE_PYTAN_DO_KLIENTA, STANY_CZEKAJACE, type ZgodaKarty,
} from '@/lib/flo/functions/pytanie-klienta';
import { readAllById } from '@/lib/pagination/keyset';

/**
 * Pytania od biura w aplikacji klienta (Z-007): karty, które czekają na klienta według
 * `czyPytanieDoKlienta`. Tylko odczyt; odpowiedź to Z-052.
 *
 * Zgoda, której wykonanie się nie udało (`approved`), wraca na listę z odpowiedzią, którą telefon może
 * domknąć (`domykaZgode`). Tak samo liczy ją powiadomienie i ekrany biura.
 *
 * Zdania i napisy odpowiedzi układa `lib/biuro/tresc-pytania.ts`, ten sam, z którego czyta je biuro (Z-136).
 *
 * Klient bazy z tokenem telefonu (RLS). Awaria odczytu to 503, nigdy krótsza lista:
 * brak pytania wyglądałby jak „biuro niczego nie potrzebuje”.
 */

type Karta = FloProposalRow;

/**
 * Pytanie dla aplikacji albo `null`, gdy ładunku karty nie da się pokazać. Takiej
 * karty żaden budowniczy nie tworzy, a klient nie miałby na nią jak odpowiedzieć.
 */
function doPytania(karta: Karta, koszt: KosztKarty | null): PytanieOdBiura | null {
  const tresc = trescPytania(karta, koszt);
  if (!tresc?.odpowiedzi) {
    console.error('[api.mobile.pytania] karta bez czytelnego ładunku pominięta:', { id: karta.id, kind: karta.kind });
    return null;
  }
  return { ...tresc, odpowiedzi: tresc.odpowiedzi, id: karta.id, wersja: proposalApprovalVersion(karta), rodzaj: karta.kind as PytanieOdBiura['rodzaj'] };
}

/** Pytanie z przerwaną zgodą i tylko tymi odpowiedziami, które ją domkną; `null`, gdy żadna. Koszt bez kwoty w złotych klient uzupełnia w szczegółach, a zapis opisu gasi kartę (`closeReviewCard`). */
function zPrzerwanaZgoda(pytanie: PytanieOdBiura, karta: Karta, zgody: readonly ZgodaKarty[]): PytanieOdBiura | null {
  if (pytanie.odpowiedzi.length === 0) return pytanie;
  const odpowiedzi = pytanie.odpowiedzi.filter((o) => domykaZgode(karta, zgody, o.id));
  return odpowiedzi.length > 0 ? { ...pytanie, odpowiedzi } : null;
}

/** Pytania firmy, które czekają na odpowiedź. `id` zawęża do jednego, jeszcze otwartego (odpowiedź, Z-052). */
export async function czytajPytania({ db }: MobileCaller, tenantId: string, teraz: Date, id?: string): Promise<PytanieOdBiura[]> {
  const karty = await readAllById<Karta>('pytania od biura', (afterId, limit) => {
    // Cały wiersz: z niego liczy się wersja, którą odpowiedź porówna z kartą.
    let q = db.from('flo_proposals').select('*').eq('tenant_id', tenantId).in('status', id ? ['open'] : [...STANY_CZEKAJACE]).in('kind', [...RODZAJE_PYTAN_DO_KLIENTA]);
    if (id) q = q.eq('id', id);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const zKosztem = await zKosztami(db, tenantId, karty);
  // Połączona kopia rozstrzyga tylko przy `expense.review`.
  const kopie = karty.some((k) => k.kind === 'expense.review') ? await czytajPolaczoneKopie(db, tenantId) : new Map<string, string>();

  const zgody = await czytajZgodyPrzerwanych(db, tenantId, karty);

  return zKosztem
    .filter(({ karta, koszt }) => czyPytanieDoKlienta(karta, koszt && { ...koszt, polaczonaKopia: kopie.has(koszt.id) }, teraz, zgody.get(karta.id)))
    .sort((a, b) => Date.parse(a.karta.created_at) - Date.parse(b.karta.created_at))
    .flatMap(({ karta, koszt }) => {
      const pytanie = doPytania(karta, koszt);
      if (!pytanie || karta.status === 'open') return pytanie ?? [];
      return zPrzerwanaZgoda(pytanie, karta, zgody.get(karta.id) ?? []) ?? [];
    });
}

/**
 * Czy firma dostaje w aplikacji pytania od biura (Z-134). Karty o kosztach powstają w każdej firmie,
 * a „pytaniem od biura” są tylko u tej, którą biuro prowadzi.
 *
 * Flaga pytań bez wiersza, z `false` i z błędem odczytu wyłącza funkcję. Nieudany odczyt biura
 * to 503: „nie wiadomo” nie może wyglądać jak „biuro o nic nie pyta”.
 */
export async function czyPytaniaWlaczone({ db }: MobileCaller, tenantId: string): Promise<boolean> {
  try {
    if (!(await getGlobalFlagForExecution('pytaniaKlientaEnabled'))) return false;
  } catch (error) {
    console.error('[api.mobile.pytania] flaga:', error instanceof Error ? error.message : 'nieznany błąd');
    return false;
  }
  try {
    // `null` także przy wyłączonej fladze `biuroEnabled`.
    return (await czytajBiuroKlienta(db, tenantId)) !== null;
  } catch (error) {
    console.error('[api.mobile.pytania] biuro:', error instanceof Error ? error.message : 'nieznany błąd');
    throw new MobileUpstreamError('biuro.pytania.biuro');
  }
}

/** Czy ta osoba odpowiada na pytania w wybranej firmie, a nie tylko je widzi (Z-161). Nieudany odczyt to 503, nigdy zgoda. */
export async function mozeOdpowiadac({ org, user }: MobileCaller): Promise<boolean> {
  if (!org) throw new Error('Prawo do odpowiedzi bez firmy (org: required)');
  try {
    return await czyOdpowiadaNaPytania(org.tenantId, user.id, org.role);
  } catch (error) {
    console.error('[api.mobile.pytania] kto odpowiada:', error instanceof Error ? error.message : 'nieznany błąd');
    throw new MobileUpstreamError('biuro.pytania.osoby');
  }
}

/** `GET /api/mobile/v1/biuro/pytania`. */
export async function officeQuestionsForMobile(caller: MobileCaller): Promise<NextResponse> {
  if (!caller.org) throw new Error('Trasa pytań od biura bez firmy (org: required)');
  const { tenantId } = caller.org;
  const odpowiedz = (body: PytaniaOdpowiedz) => mobileJson(body, 200, caller.headers);
  if (!(await czyPytaniaWlaczone(caller, tenantId))) return odpowiedz({ wlaczone: false, mozeOdpowiadac: false, pytania: [] });

  let pytania: PytanieOdBiura[];
  try {
    pytania = await czytajPytania(caller, tenantId, new Date());
  } catch (error) {
    console.error('[api.mobile.pytania] odczyt:', error instanceof Error ? error.message : 'nieznany błąd');
    throw new MobileUpstreamError('biuro.pytania');
  }
  return odpowiedz({ wlaczone: true, mozeOdpowiadac: await mozeOdpowiadac(caller), pytania });
}
