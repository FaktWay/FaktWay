'use client'

import { useRef, type ComponentProps, type FocusEvent, type MouseEvent } from 'react'

type ZdarzeniaPola = Pick<ComponentProps<'input'>, 'onFocus' | 'onBlur' | 'onMouseDown' | 'onClick'>

/**
 * Pierwsze wejście w pole liczby zaznacza całą liczbę, więc wpisana kwota zastępuje
 * wstawione przez program zero zamiast się do niego dopisać (Z-179: 150 dawało 1500).
 * Kolejne kliknięcie w to samo pole stawia kursor, jak w zwykłym polu.
 *
 * - Zaznacza `focus`, więc działa też kliknięcie w etykietę i przejście do pola z błędem.
 * - Mysz stawia kursor dopiero po `focus`, dlatego `click` zaznacza jeszcze raz.
 * - Powrót do okna przeglądarki też daje `focus`, ale to nie jest wejście w pole: ktoś, kto
 *   w połowie kwoty zajrzał do innego okna, dopisuje dalej w tym samym miejscu.
 */
export function useZaznaczPrzyWejsciu(wlaczone: boolean, zdarzenia: ZdarzeniaPola): ZdarzeniaPola {
  const pierwszeKlikniecie = useRef(false)
  const straciloOkno = useRef(false)

  if (!wlaczone) return zdarzenia

  return {
    onMouseDown: (e: MouseEvent<HTMLInputElement>) => {
      pierwszeKlikniecie.current = e.button === 0 && document.activeElement !== e.currentTarget
      zdarzenia.onMouseDown?.(e)
    },
    onFocus: (e: FocusEvent<HTMLInputElement>) => {
      // Przejście z innego pola strony (`relatedTarget`) to zawsze wejście, także po powrocie do okna.
      if (!straciloOkno.current || e.relatedTarget) e.currentTarget.select()
      straciloOkno.current = false
      zdarzenia.onFocus?.(e)
    },
    onClick: (e: MouseEvent<HTMLInputElement>) => {
      if (pierwszeKlikniecie.current) e.currentTarget.select()
      pierwszeKlikniecie.current = false
      zdarzenia.onClick?.(e)
    },
    onBlur: (e: FocusEvent<HTMLInputElement>) => {
      // Gdy focus traci całe okno, pole dalej jest aktywnym elementem strony.
      straciloOkno.current = document.activeElement === e.currentTarget
      zdarzenia.onBlur?.(e)
    }
  }
}
