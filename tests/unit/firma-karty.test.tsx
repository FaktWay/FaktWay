// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { FirmaKarty, useFirmaKarty } from '@/components/dashboard/firma-karty';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Jak formularze Ustawień: dane serwera są tylko wartością początkową stanu. */
function Formularz({ nazwa }: { nazwa: string }) {
  const [pole] = useState(nazwa);
  return <output data-firma={useFirmaKarty()}>{pole}</output>;
}

it('ramka A, strona B, powrót na A: formularz pokazuje dane A, a nie trzyma wartości B', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const pokaz = async (firma: string) => {
    await act(async () => root.render(<FirmaKarty id="A"><FirmaKarty id={firma}><Formularz nazwa={`Firma ${firma}`} /></FirmaKarty></FirmaKarty>));
    const pole = host.querySelector('output')!;
    return [pole.dataset.firma, pole.textContent];
  };
  expect(await pokaz('B')).toEqual(['', 'Firma B']); // pusta firma: serwer odmówi
  expect(await pokaz('A')).toEqual(['A', 'Firma A']);
  await act(async () => root.unmount());
});
