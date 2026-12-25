import 'server-only';

import { createHash } from 'node:crypto';

import * as Sentry from '@sentry/nextjs';
import { NextResponse } from 'next/server';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import { LOGO_CIEMNE_TLO_HEADER, type BiuroOdpowiedz } from '@/lib/api/mobile/kontrakt-biuro';
import { MobileUpstreamError, mobileError, mobileJson } from '@/lib/api/mobile/responses';
import { czytajBiuroKlienta, type BiuroKlienta } from '@/lib/biuro/biuro-klienta';
import { detectLogoFormat, logoGinieNaBialym } from '@/lib/pdf/logo-obraz';
import { LOGO_CONTENT_TYPE } from '@/lib/storage/logo';
import { czytajLogoBiura } from '@/lib/storage/logo-biura';

/**
 * Nazwa i logo biura w aplikacji (Z-053): `GET /api/mobile/v1/biuro` i `/biuro/logo`.
 * Klient bazy z tokenem telefonu; funkcja `biuro_klienta` (00246) oddaje biuro
 * tylko aktywnemu członkowi tej firmy. Klucz pliku ani identyfikator biura nie
 * wychodzą na zewnątrz: telefon zna tylko skrót.
 */

const BRAK_LOGO = 'Biuro nie ma logo.';

/** Klucz jest nowy przy każdym wgraniu, a plik pod nim się nie zmienia, więc skrót klucza zmienia się razem z logo. */
function skrotLogo(klucz: string): string {
  return createHash('sha256').update(klucz).digest('hex').slice(0, 32);
}

async function biuroFirmy(caller: MobileCaller): Promise<BiuroKlienta | null> {
  if (!caller.org) throw new Error('biuro: brak firmy');
  try {
    return await czytajBiuroKlienta(caller.db, caller.org.tenantId);
  } catch (error) {
    // Awaria flagi albo bazy to 503 (ponów), a nie „firma bez biura”. Treść rozróżnia, która z nich.
    console.error('[api.mobile.biuro] biuro:', error instanceof Error ? error.message : 'nieznany błąd');
    throw new MobileUpstreamError('biuro_klienta');
  }
}

export async function officeForMobile(caller: MobileCaller): Promise<NextResponse> {
  const biuro = await biuroFirmy(caller);
  const body: BiuroOdpowiedz = {
    biuro: biuro && { nazwa: biuro.nazwa, logo: biuro.logoKlucz === null ? null : skrotLogo(biuro.logoKlucz) },
  };
  return mobileJson(body, 200, caller.headers);
}

/** `If-None-Match`: lista znaczników, też słabych (`W/`), które dopisuje serwer pośredniczący przy kompresji. */
function maTenObrazek(naglowek: string | null, etag: string): boolean {
  return (naglowek ?? '').split(',').some((znacznik) => znacznik.trim().replace(/^W\//, '') === etag);
}

export async function officeLogoForMobile(caller: MobileCaller, request: Request): Promise<NextResponse> {
  const biuro = await biuroFirmy(caller);
  if (!biuro || biuro.logoKlucz === null) return mobileError(404, 'not_found', BRAK_LOGO, caller.headers);

  const etag = `"${skrotLogo(biuro.logoKlucz)}"`;
  // Adres jest ten sam dla każdej firmy i każdego logo, stąd pytanie serwera przed użyciem i `Vary`.
  const headers = {
    ...caller.headers,
    'Cache-Control': 'private, no-cache',
    Vary: 'Authorization, X-Active-Org',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (maTenObrazek(request.headers.get('if-none-match'), etag)) return new NextResponse(null, { status: 304, headers });

  let bajty: Buffer | null;
  try {
    bajty = await czytajLogoBiura(biuro.logoKlucz, biuro.biuroId);
  } catch (error) {
    // Sama nazwa błędu: treść błędu magazynu może zawierać klucz pliku.
    console.error('[api.mobile.biuro] logo:', error instanceof Error ? error.name : 'nieznany błąd');
    throw new MobileUpstreamError('biuro_logo');
  }
  if (bajty === null) {
    Sentry.captureMessage('api_mobile: logo biura jest w bazie, a pliku nie ma', {
      level: 'warning',
      tags: { area: 'api.mobile.biuro' },
      extra: { requestId: caller.requestId, biuroId: biuro.biuroId },
    });
    return mobileError(404, 'not_found', BRAK_LOGO, caller.headers);
  }
  // Typ z bajtów, nie z nazwy pliku: nic innego niż PNG i JPG nie wychodzi jako obrazek.
  const format = detectLogoFormat(bajty);
  if (!format) throw new Error('biuro_logo: plik nie jest obrazkiem PNG ani JPG');
  // Liczone tylko przy pełnej odpowiedzi: telefon pobiera obrazek raz na sesję, a znane logo kończy się wyżej na 304.
  return new NextResponse(new Uint8Array(bajty), {
    status: 200,
    headers: {
      ...headers,
      'Content-Type': LOGO_CONTENT_TYPE[format],
      'Content-Length': String(bajty.length),
      ...(logoGinieNaBialym(bajty) ? { [LOGO_CIEMNE_TLO_HEADER]: '1' } : {}),
    },
  });
}
