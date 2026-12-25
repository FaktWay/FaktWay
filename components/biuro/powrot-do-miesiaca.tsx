import { RiArrowLeftLine } from '@remixicon/react';
import Link from 'next/link';

/** Powrót z dokumentu do „Miesiąca klienta” (Z-116); adres układa serwer (`lib/biuro/powrot.ts`). */
export function PowrotDoMiesiaca({ href }: { href: string }) {
  return (
    <Link
      href={href}
      prefetch={false}
      className="text-muted-foreground hover:text-foreground inline-flex w-fit items-center gap-1.5 text-sm transition-colors print:hidden"
    >
      <RiArrowLeftLine className="size-3.5" aria-hidden />
      Miesiąc klienta
    </Link>
  );
}
