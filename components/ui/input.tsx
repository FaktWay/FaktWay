'use client'

import * as React from 'react'

import { Input as InputPrimitive } from '@base-ui/react/input'

import { useZaznaczPrzyWejsciu } from '@/components/ui/zaznacz-przy-wejsciu'
import { cn } from '@/lib/utils'

/**
 * Pole z liczbą (`type="number"` albo `inputMode="decimal"`) samo zaznacza całą wartość przy
 * pierwszym wejściu (Z-179). `zaznaczaj` włącza to w polu, w którym liczba jest zwykłym tekstem.
 * Numery do odczytania (NIP, kod, rachunek) zostają bez zaznaczania.
 */
function Input({
  className,
  type,
  zaznaczaj,
  onFocus,
  onBlur,
  onMouseDown,
  onClick,
  ...props
}: React.ComponentProps<'input'> & { zaznaczaj?: true }) {
  const zdarzenia = useZaznaczPrzyWejsciu(
    zaznaczaj === true || type === 'number' || props.inputMode === 'decimal',
    { onFocus, onBlur, onMouseDown, onClick }
  )

  return (
    <InputPrimitive
      type={type}
      data-slot='input'
      className={cn(
        'border-input file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 disabled:bg-input/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 h-8 w-full min-w-0 rounded-none border bg-transparent px-2.5 py-1 text-xs transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-xs file:font-medium focus-visible:ring-1 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:ring-1 [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:text-[16px]', // E1: iOS powiększa pola <16px; wysokość dotykowa
        className
      )}
      {...props}
      {...zdarzenia}
    />
  )
}

export { Input }
