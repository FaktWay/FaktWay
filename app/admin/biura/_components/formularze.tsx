'use client';

import { useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

import { dodajPracownikaAction, zalozBiuroAction, type WynikAkcji } from '../actions';

/** Wspólne dla formularzy i przycisków: jedna akcja naraz, wynik w powiadomieniu, świeże dane po każdej próbie. */
export function useAkcja() {
  const router = useRouter();
  const [trwa, start] = useTransition();
  const uruchom = (akcja: () => Promise<WynikAkcji>, poSukcesie?: () => void) =>
    start(async () => {
      try {
        const wynik = await akcja();
        if (wynik.success) {
          toast.success(wynik.message);
          poSukcesie?.();
        } else {
          toast.error(wynik.error);
        }
      } catch {
        toast.error('Brak odpowiedzi serwera. Sprawdź na liście, czy zmiana się zapisała.');
      }
      router.refresh();
    });
  return { trwa, uruchom };
}

export const RAMKA = 'flex flex-wrap items-end gap-3 rounded-2xl border border-glass-border bg-foreground/3 p-4 backdrop-blur-glass';

export function ZalozBiuro() {
  const { trwa, uruchom } = useAkcja();
  const [nazwa, setNazwa] = useState('');
  const [email, setEmail] = useState('');

  const wyslij = (e: FormEvent) => {
    e.preventDefault();
    uruchom(
      () => zalozBiuroAction(nazwa, email),
      () => {
        setNazwa('');
        setEmail('');
      },
    );
  };

  return (
    <form onSubmit={wyslij} className={RAMKA}>
      <div className="min-w-56 flex-1 space-y-1.5">
        <Label htmlFor="biuro-nazwa">Nazwa biura</Label>
        <Input id="biuro-nazwa" value={nazwa} onChange={(e) => setNazwa(e.target.value)} required />
      </div>
      <div className="min-w-56 flex-1 space-y-1.5">
        <Label htmlFor="biuro-wlasciciel">E-mail właściciela (musi mieć konto)</Label>
        <Input id="biuro-wlasciciel" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </div>
      <Button type="submit" disabled={trwa}>
        Załóż biuro
      </Button>
    </form>
  );
}

export function DodajPracownika({ biuroId }: { biuroId: string }) {
  const { trwa, uruchom } = useAkcja();
  const [email, setEmail] = useState('');
  const [rola, setRola] = useState('pracownik');

  const wyslij = (e: FormEvent) => {
    e.preventDefault();
    uruchom(() => dodajPracownikaAction(biuroId, email, rola), () => setEmail(''));
  };

  return (
    <form onSubmit={wyslij} className={RAMKA}>
      <div className="min-w-56 flex-1 space-y-1.5">
        <Label htmlFor="osoba-email">E-mail osoby (musi mieć konto)</Label>
        <Input id="osoba-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="osoba-rola">Rola</Label>
        <select
          id="osoba-rola"
          value={rola}
          onChange={(e) => setRola(e.target.value)}
          className="block rounded-lg border border-glass-border bg-background px-2 py-1.5 text-sm"
        >
          <option value="pracownik">Pracownik</option>
          <option value="wlasciciel">Właściciel</option>
        </select>
      </div>
      <Button type="submit" disabled={trwa}>
        Dodaj osobę
      </Button>
    </form>
  );
}
