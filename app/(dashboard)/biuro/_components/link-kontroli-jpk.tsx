import Link from 'next/link';

import { adresKontroliJpk } from '@/lib/biuro/adresy';

/** Przy powodzie z kontroli JPK (Z-167). Stoi nad linkiem całego wiersza, który prowadzi do klienta. */
export function LinkKontroliJpk({ tenantId, nazwa, miesiac, filtry }: { tenantId: string; nazwa: string; miesiac: string; filtry?: string }) {
  return (
    <Link
      href={adresKontroliJpk(tenantId, miesiac, filtry)}
      prefetch={false}
      aria-label={`Otwórz kontrolę JPK: ${nazwa}`}
      className="relative z-10 block w-fit py-1 underline underline-offset-4"
    >
      Otwórz kontrolę JPK
    </Link>
  );
}
