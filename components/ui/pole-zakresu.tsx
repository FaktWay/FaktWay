'use client'

import * as React from 'react'

import { Input } from '@/components/ui/input'

/**
 * Liczba całkowita z zakresu (dzień, godzina, limit). W trakcie pisania pole pokazuje to, co
 * wpisano, a poza nim dostaje liczbę przyciętą do zakresu. Bez tego „12” przy zakresie od 6
 * zmieniało się po pierwszej cyfrze w 6, a po drugiej w 62 i 18 (Z-179).
 * Puste pole zostawia ostatnią liczbę i pokazuje ją po wyjściu.
 */
function PoleZakresu({
  min,
  max,
  value,
  onValue,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'type' | 'min' | 'max' | 'value' | 'onChange' | 'onBlur'> & {
  min: number
  max: number
  value: number
  onValue: (liczba: number) => void
}) {
  const [tekst, setTekst] = React.useState<string | null>(null)

  return (
    <Input
      {...props}
      type='number'
      inputMode='numeric'
      min={min}
      max={max}
      value={tekst ?? value}
      onChange={e => {
        setTekst(e.target.value)
        const liczba = Number.parseInt(e.target.value, 10)
        if (Number.isFinite(liczba)) onValue(Math.min(max, Math.max(min, liczba)))
      }}
      onBlur={e => {
        // Zajrzenie do innego okna to nie wyjście z pola: „1” z „12” ma czekać na drugą cyfrę.
        if (document.activeElement !== e.currentTarget) setTekst(null)
      }}
    />
  )
}

export { PoleZakresu }
