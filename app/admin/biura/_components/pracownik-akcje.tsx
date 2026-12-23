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
    if (!window.confirm(`Usunąć ${kto} z biura? Straci dostęp do panelu biura. Konto zostaje.`)) return;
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
