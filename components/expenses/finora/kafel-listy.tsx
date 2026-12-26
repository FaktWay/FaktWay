'use client'

import type { ReactNode } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'

import { miesiacKafli } from '@/lib/expenses/month'

/**
 * Kafel sekcji Kosztów (Z-166): na liście Wydatków otwartej za wybrany miesiąc `zaMiesiac` (slot trasy), a poza nią
 * kafel bieżącego miesiąca z layoutu. Slot po przejściu do Skrzynki KSeF pamięta poprzedni miesiąc, dlatego decyduje
 * adres, tą samą regułą co strona slotu.
 */
export function KafelListy({ zaMiesiac, children }: { zaMiesiac: ReactNode; children: ReactNode }) {
  const pathname = usePathname()
  const params = useSearchParams()
  // Parametr podany dwa razy serwer dostaje jako listę, więc i tu nie jest jedną wartością.
  const jeden = (nazwa: string) => {
    const wartosci = params.getAll(nazwa)
    return wartosci.length === 1 ? wartosci[0] : undefined
  }
  const wybrany = pathname === '/expenses' && miesiacKafli({ miesiac: jeden('miesiac'), filter: jeden('filter') }) !== null

  return wybrany ? zaMiesiac : children
}
