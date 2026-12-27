/**
 * Zdanie pod stanem połączenia z KSeF w aplikacji (Z-176). Połączenie bez daty to firma
 * pokazowa (certyfikatu nie ma) albo firma, której daty certyfikatu nie znamy, więc
 * ekran nie może wtedy pisać o certyfikacie. Ekran jest w osobnym workspace i test go
 * nie narysuje: sprawdza funkcję i to, że ekran bierze zdanie tylko z niej.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { opisPolaczeniaKsef } from '../../mobile/src/lib/ksef-opis';

const EKRAN = readFileSync(join(__dirname, '../../mobile/src/app/(zakladki)/wiecej/ustawienia/ksef.tsx'), 'utf8');

it('połączenie bez daty: sam stan, bez zdania o certyfikacie', () => {
  expect(opisPolaczeniaKsef({ stan: 'polaczono', certyfikatDo: null })).toBeUndefined();
});

it('połączenie z datą i pozostałe stany mają zdania jak dotąd', () => {
  expect(opisPolaczeniaKsef({ stan: 'polaczono', certyfikatDo: '2028-11-09' })).toBe('Certyfikat ważny do 9 listopada 2028');
  expect(opisPolaczeniaKsef({ stan: 'do_potwierdzenia', certyfikatDo: null })).toBe('Certyfikat wgrany, ale trzeba go potwierdzić ponownie');
  expect(opisPolaczeniaKsef({ stan: 'brak', certyfikatDo: null })).toBe('Podłącz KSeF, aby móc wysyłać faktury');
});

it('ekran bierze zdanie z tej funkcji i nie ma własnego', () => {
  expect(EKRAN).toContain('status={opisPolaczeniaKsef(ksef)}');
  expect(EKRAN).not.toContain('Certyfikat wgrany');
});
