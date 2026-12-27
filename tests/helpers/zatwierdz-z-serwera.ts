import type { SupabaseClient } from '@supabase/supabase-js';

import { potwierdzKwotyProgramu, zatwierdzMiesiacKlienta } from '@/lib/biuro/kwoty-zapis';

type Reszta = Parameters<typeof zatwierdzMiesiacKlienta> extends [unknown, ...infer R] ? R : never;

/**
 * Zatwierdzenie tak jak w `zatwierdzMiesiacAction`: klucz serwera zapisuje kwoty programu, potem zatwierdza sesja.
 * Bez pierwszego kroku baza odrzuca kwotę programu (Z-178). Oddaje to samo co `zatwierdzMiesiacKlienta`.
 */
export async function zatwierdzZSerwera(admin: SupabaseClient, sesja: SupabaseClient, ...[tenantId, miesiac, kwoty, ...reszta]: Reszta) {
  const { data, error } = await sesja.auth.getUser();
  if (error) throw error;
  const policzone = await potwierdzKwotyProgramu(admin, { userId: data.user.id, tenantId, miesiac }, kwoty);
  if (!policzone.ok) throw new Error(`zapis policzonych kwot: ${policzone.powod}`);
  return zatwierdzMiesiacKlienta(sesja, tenantId, miesiac, policzone.kwoty, ...reszta);
}
