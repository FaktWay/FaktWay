'use client';

import Link, { useLinkStatus } from 'next/link';

/** Szukanie trwa do kilku sekund, więc link od razu mówi, że działa. */
function Tekst() {
  return useLinkStatus().pending ? 'Szukam następnego…' : 'Następny gotowy klient';
}

/** Przejście do następnej gotowej działalności (Z-173). Bez pobierania z góry: strona pod adresem liczy stany firm. */
export function LinkNastepnego({ href }: { href: string }) {
  return (
    <Link href={href} prefetch={false} className="w-fit text-sm underline underline-offset-4">
      <Tekst />
    </Link>
  );
}
