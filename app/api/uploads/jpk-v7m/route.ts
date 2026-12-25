import { createHash } from 'node:crypto';

import * as Sentry from '@sentry/nextjs';
import { z } from 'zod';

import { authorizeBiuroUpload, odczytajPlikJpk, porownajPlikFirmy } from '@/lib/biuro/kontrola-jpk-plik';
import type { DopasowanieJpk } from '@/lib/biuro/kontrola-jpk';
import { zapiszKontroleJpk } from '@/lib/biuro/kontrola-jpk-zapis';
import { ocenJpk } from '@/lib/biuro/ocena-jpk';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import {
  checkUploadHeaders,
  checkUploadRate,
  isServerSideRefusal,
  logUploadRefusal,
  readUploadForm,
  refusalJson,
  reserveUploadBytes,
  uploadCaller,
  uploadJson,
  type UploadRefusal,
} from '@/lib/uploads/server';

export const dynamic = 'force-dynamic';

const ROUTE = '/api/uploads/jpk-v7m';
const ZAPIS = 'zapis wyniku';

/** Pole `zapisz`: odpowiedzi biura. Liczb tu nie ma, a dopisane w żądaniu odpadają. */
const potwierdzeniaSchema = z.object({
  spolka: z.boolean(),
  sprzedaz: z.boolean(),
  zakupy: z.boolean(),
  korekty: z.boolean(),
  wyjatki: z.array(z.string().max(64)).max(20_000),
  /** Odcisk dopasowania, które biuro widziało, gdy potwierdzało. */
  odcisk: z.string().regex(/^[0-9a-f]{64}$/),
});

const odciskDopasowania = (d: DopasowanieJpk) => createHash('sha256').update(JSON.stringify(d)).digest('hex');

function odczytajPotwierdzenia(pole: string) {
  try {
    return potwierdzeniaSchema.safeParse(JSON.parse(pole));
  } catch {
    return { success: false as const };
  }
}

/**
 * POST /api/uploads/jpk-v7m?tenantId=…&miesiac=RRRR-MM: plik JPK_V7M z programu
 * biura w polu `plik` (Z-032). Odpowiedź `{ success: true, dopasowanie, odcisk }`, z której
 * ekran sam liczy ocenę, albo `{ success: false, error }`.
 *
 * Firma i miesiąc są w adresie, więc każda odmowa dostępu zapada przed odczytem
 * ciała. Trasa jest poza proxy i sama pilnuje sesji, 2FA i rozmiaru.
 *
 * Z polem `zapisz` (potwierdzenia i wyjątki biura, Z-037) trasa porównuje plik od nowa,
 * sama liczy ocenę i zapisuje jej liczby ze skrótem pliku. Potwierdzenia dotyczą całego
 * pliku, więc gdy faktury zmieniły się od porównania (inny `odcisk`), niczego nie zapisuje:
 * oddaje `zapisano: false` z nowym dopasowaniem, a biuro potwierdza od nowa.
 *
 * Plik nie wychodzi z pamięci: bez zapisu, bez logu. Komunikat błędu bazy potrafi
 * zacytować numery KSeF z zapytania, a te są z pliku, więc Sentry dostaje tylko
 * nazwę błędu i etap. Ciało żądania i parametry adresu usuwa ze zdarzeń
 * `lib/observability/scrub.ts`.
 */
export async function POST(req: Request): Promise<Response> {
  let refund: (() => Promise<void>) | null = null;
  const refused = async (refusal: UploadRefusal) => {
    if (refund && isServerSideRefusal(refusal)) await refund();
    logUploadRefusal(ROUTE, refusal);
    return refusalJson(refusal);
  };

  const headers = checkUploadHeaders(req, { checkOrigin: true });
  if (!headers.ok) return refused(headers);

  let etap = 'dostęp';
  try {
    const adres = new URL(req.url).searchParams;
    const auth = await authorizeBiuroUpload(adres.get('tenantId') ?? '');
    if (!auth.ok) return refused(auth);
    const miesiac = adres.get('miesiac') ?? '';
    // Przyszły albo zły miesiąc to odmowa, nie miesiąc domyślny.
    if (miesiacBiura(miesiac) !== miesiac) return uploadJson({ success: false, error: 'Nieprawidłowy miesiąc. Odśwież stronę.' }, 400);

    const rate = await checkUploadRate('jpk_v7m', auth.ctx);
    if (!rate.ok) return refused(rate);
    refund = rate.refund;

    const slot = reserveUploadBytes(headers.contentLength, uploadCaller(auth.ctx));
    if (!slot.ok) return refused(slot);
    try {
      etap = 'odczyt pliku';
      const body = await readUploadForm(req, headers.contentLength);
      if (!body.ok) return refused(body);
      const file = body.form.get('plik');
      if (!(file instanceof File)) return uploadJson({ success: false, error: 'Brak pliku' }, 400);
      const pole = body.form.get('zapisz');
      const potwierdzenia = typeof pole === 'string' ? odczytajPotwierdzenia(pole) : null;
      if (pole !== null && !potwierdzenia?.success) return uploadJson({ success: false, error: 'Nieprawidłowe dane. Odśwież stronę.' }, 400);
      const odczyt = await odczytajPlikJpk(file);
      if (!odczyt.ok) return uploadJson({ success: false, error: odczyt.komunikat }, odczyt.status);

      etap = 'porównanie z KSeF';
      const wynik = await porownajPlikFirmy(auth.ctx, miesiac, odczyt.plik);
      if (!wynik.ok) return uploadJson({ success: false, error: wynik.komunikat }, wynik.status);
      const odcisk = odciskDopasowania(wynik.dopasowanie);
      const zapisano = potwierdzenia?.success === true && potwierdzenia.data.odcisk === odcisk;
      if (zapisano) {
        etap = ZAPIS;
        const zapis = await zapiszKontroleJpk(auth.ctx.client, auth.ctx.tenantId, miesiac, {
          ocena: ocenJpk(wynik.dopasowanie, potwierdzenia.data), fakturMiesiaca: wynik.fakturMiesiaca, plikSha256: odczyt.sha256,
        });
        if (zapis === 'brak_dostepu') return uploadJson({ success: false, error: 'Nie masz już dostępu do tej firmy. Odśwież stronę.' }, 403);
      }
      return uploadJson({ success: true, dopasowanie: wynik.dopasowanie, odcisk, zapisano }, 200);
    } finally {
      slot.release();
    }
  } catch (error) {
    await refund?.();
    Sentry.captureException(new Error(`Kontrola JPK, ${etap}: ${error instanceof Error ? error.name : 'nieznany błąd'}`), { tags: { route: ROUTE } });
    const error500 = etap === ZAPIS ? 'Nie udało się zapisać wyniku. Spróbuj ponownie za chwilę.' : 'Nie udało się porównać pliku z fakturami z KSeF. Spróbuj ponownie za chwilę.';
    return uploadJson({ success: false, error: error500 }, 500);
  }
}
