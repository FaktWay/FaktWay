import Link from 'next/link';

import { PARAMETR_MIESIACA } from '@/lib/biuro/stan-miesiaca';

/** Przy powodzie z kontroli JPK (Z-167). Stoi nad linkiem całego wiersza, który prowadzi do klienta. */
export function LinkKontroliJpk({ tenantId, nazwa, miesiac }: { tenantId: string; nazwa: string; miesiac: string }) {
  return (
    <Link
      href={`/biuro/klient/${tenantId}/kontrola-jpk?${PARAMETR_MIESIACA}=${miesiac}`}
      prefetch={false}
      aria-label={`Otwórz kontrolę JPK: ${nazwa}`}
      className="relative z-10 block w-fit py-1 underline underline-offset-4"
    >
      Otwórz kontrolę JPK
    </Link>
  );
}
