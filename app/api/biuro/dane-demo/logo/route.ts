import { EKRAN_NIEDOSTEPNY } from '@/lib/biuro/dane-demo';
import { biuroDemo } from '@/lib/biuro/dostep';
import type { KlientRpc } from '@/lib/dashboard/moi-klienci';
import { prepareLogoUpload } from '@/lib/pdf/logo-obraz';
import { zapiszLogoBiura } from '@/lib/storage/logo-biura';
import { getR2Config } from '@/lib/storage/r2-client';
import { ActionAuthError, requireVerifiedUser } from '@/lib/supabase/auth-context';
import { formatUploadSize, LOGO_BODY_LIMIT_BYTES, LOGO_FILE_LIMIT_BYTES, LOGO_FILE_LIMIT_LABEL, UPLOAD_FAILED_MESSAGE } from '@/lib/upload-limit';
import {
  checkUploadHeaders,
  checkUploadRate,
  isServerSideRefusal,
  readUploadForm,
  refusalJson,
  reserveUploadBytes,
  uploadCaller,
  uploadJson,
} from '@/lib/uploads/server';

export const dynamic = 'force-dynamic';

const odmowa = (status: number, error: string) => uploadJson({ success: false, error }, status);
const zaDuzy = (bajty: number) =>
  odmowa(413, `Plik ma ${formatUploadSize(bajty)}, a logo może mieć najwyżej ${LOGO_FILE_LIMIT_LABEL}.`);

function magazynSkonfigurowany(): boolean {
  try {
    getR2Config();
    return true;
  } catch {
    return false;
  }
}

/**
 * POST /api/biuro/dane-demo/logo (Z-040): logo biura demo, pole `logo`.
 * Kontrole pliku jak przy logo firmy (`/api/uploads/logo`): Origin, rozmiar
 * przed odczytem ciała, limit wgrań, typ z bajtów. Trasa jest za proxy (sesja
 * i przerwa techniczna), bo 2 MB mieści się w jego buforze.
 *
 * Najpierw plik pod nowym kluczem, potem wskaźnik w bazie. Każde ponowienie ma
 * swój plik, a odmowa z winy serwera oddaje próbę z limitu wgrań. Poprzednich
 * plików nie usuwa: to tylko dane demo poza produkcją, a zapis nazwy w drugiej
 * karcie mógłby jeszcze wskazać poprzedni klucz.
 */
export async function POST(req: Request): Promise<Response> {
  const naglowki = checkUploadHeaders(req, { checkOrigin: true });
  if (!naglowki.ok) return refusalJson(naglowki);
  if (naglowki.contentLength !== null && naglowki.contentLength > LOGO_BODY_LIMIT_BYTES) return zaDuzy(naglowki.contentLength);

  let oddajProbe = async () => {};
  try {
    const { supabase, user } = await requireVerifiedUser();
    const biuro = await biuroDemo();
    if (!biuro) return odmowa(403, EKRAN_NIEDOSTEPNY);

    // Bramka wgrań liczy na osobę w firmie; tu miejsce firmy zajmuje biuro.
    const kto = { tenantId: biuro.id, user };
    const limit = await checkUploadRate('logo', kto);
    if (!limit.ok) return refusalJson(limit);
    oddajProbe = limit.refund;
    const miejsce = reserveUploadBytes(naglowki.contentLength, uploadCaller(kto));
    if (!miejsce.ok) {
      await oddajProbe();
      return refusalJson(miejsce);
    }
    try {
      const cialo = await readUploadForm(req, naglowki.contentLength);
      if (!cialo.ok) {
        if (isServerSideRefusal(cialo)) await oddajProbe();
        return refusalJson(cialo);
      }
      const plik = cialo.form.get('logo');
      if (!(plik instanceof File)) return odmowa(400, 'Brak pliku logo. Wybierz plik PNG albo JPEG.');
      if (plik.size > LOGO_FILE_LIMIT_BYTES) return zaDuzy(plik.size);

      const sprawdzone = prepareLogoUpload(new Uint8Array(await plik.arrayBuffer()));
      if (!sprawdzone.ok) return odmowa(sprawdzone.reason === 'too_large' ? 413 : 422, sprawdzone.error);
      if (!magazynSkonfigurowany()) {
        await oddajProbe();
        return odmowa(503, 'Logo nie zostało zapisane, bo to środowisko nie ma magazynu plików.');
      }

      const klucz = await zapiszLogoBiura(biuro.id, sprawdzone.logo);
      // Drugi odczyt po wysłaniu pliku: nazwa mogła się w tym czasie zmienić w innej karcie.
      const teraz = await biuroDemo();
      if (teraz?.id !== biuro.id) return odmowa(403, EKRAN_NIEDOSTEPNY);
      const { error } = await (supabase as unknown as KlientRpc).rpc('biuro_zmien_dane', {
        p_biuro: biuro.id,
        p_nazwa: teraz.nazwa,
        p_logo_storage_key: klucz,
      });
      if (error) throw new Error(error.message);
      return uploadJson({ success: true }, 200);
    } finally {
      miejsce.release();
    }
  } catch (e) {
    await oddajProbe();
    if (e instanceof ActionAuthError) return odmowa(403, e.message);
    console.error('[biuro] logo demo:', e instanceof Error ? e.message : 'nieznany błąd');
    return odmowa(500, UPLOAD_FAILED_MESSAGE);
  }
}
