'use client';

import { Button } from '@/components/ui/button';
import type { PracownikBiura } from '@/lib/admin/biura';

import { usunPracownikaAction, zmienRoleAction } from '../actions';
import { useAkcja } from './formularze';

export function PracownikAkcje({ biuroId, pracownik }: { biuroId: string; pracownik: PracownikBiura }) {
  const { trwa, uruchom } = useAkcja();
  const kto = pracownik.email ?? 'tę osobę';
  const nowaRola = pracownik.rola === 'wlasciciel' ? 'pracownik' : 'wlasciciel';

  const usun = () => {
    // Członkostwo w firmie klienta odbiera RPC `revoke_membership` (00103: właściciel
    // albo administrator tej firmy) z ekranu Ustawienia, zakładka „Zespół”.
    const pytanie =
      `Usunąć ${kto} z biura? Straci dostęp do panelu biura. Konto zostaje.\n\n` +
      'Dostęp do firm klientów zostaje. Trzeba go odebrać osobno w każdej firmie, w ustawieniach zespołu. ' +
      'Robi to właściciel albo administrator tej firmy.';
    if (!window.confirm(pytanie)) return;
    uruchom(() => usunPracownikaAction(biuroId, pracownik.id));
  };

  return (
    <div className="flex flex-wrap justify-end gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={trwa}
        onClick={() => uruchom(() => zmienRoleAction(biuroId, pracownik.id, nowaRola))}
      >
        {nowaRola === 'wlasciciel' ? 'Zmień na właściciela' : 'Zmień na pracownika'}
      </Button>
      <Button variant="outline" size="sm" disabled={trwa} onClick={usun}>
        Usuń z biura
      </Button>
    </div>
  );
}
