'use client';

import { useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { FirmaBiura, FirmaDoWyboru } from '@/lib/admin/biuro-firmy';

import { odepnijFirmeAction, podepnijFirmeAction, szukajFirmyAction, wlaczModulAction } from '../actions';
import { RAMKA, useAkcja } from './formularze';

const BIURO_FIRMY = { brak: 'bez biura', to: 'już w tym biurze', inne: 'ma inne biuro' } as const;

/** `odMiesiaca`: pierwszy miesiąc, który biuro poprowadzi przy podpięciu dzisiaj (Z-065). */
export function PodepnijFirme({ biuroId, odMiesiaca }: { biuroId: string; odMiesiaca: string }) {
  const { trwa, uruchom } = useAkcja();
  const [nip, setNip] = useState('');
  const [firmy, setFirmy] = useState<FirmaDoWyboru[]>([]);
  const [wybrana, setWybrana] = useState('');
  const [rodzaj, setRodzaj] = useState('');

  const pokaz = (znalezione: FirmaDoWyboru[]) => {
    setFirmy(znalezione);
    setWybrana('');
    setRodzaj('');
  };
  const szukaj = (e: FormEvent) => {
    e.preventDefault();
    uruchom(async () => {
      const wynik = await szukajFirmyAction(biuroId, nip);
      pokaz(wynik.success ? wynik.firmy : []);
      return wynik.success ? { success: true, message: 'Wybierz firmę z listy' } : wynik;
    });
  };
  const podepnij = (e: FormEvent) => {
    e.preventDefault();
    uruchom(
      () => podepnijFirmeAction(biuroId, wybrana, rodzaj),
      () => {
        pokaz([]);
        setNip('');
      },
    );
  };

  return (
    <div className="space-y-3">
      <form onSubmit={szukaj} className={RAMKA}>
        <div className="min-w-56 flex-1 space-y-1.5">
          <Label htmlFor="firma-nip">NIP firmy klienta (musi mieć konto)</Label>
          <Input
            id="firma-nip"
            value={nip}
            onChange={(e) => {
              setNip(e.target.value);
              pokaz([]);
            }}
            // Zmiana w trakcie szukania pokazałaby firmy starego NIP pod nowym numerem.
            disabled={trwa}
            required
          />
        </div>
        <Button type="submit" variant="outline" disabled={trwa}>
          Szukaj firmy
        </Button>
      </form>

      {firmy.length === 0 ? null : (
        <form onSubmit={podepnij} className={RAMKA}>
          <fieldset className="w-full space-y-2 text-sm">
            <legend className="mb-2 font-medium">Którą firmę podpiąć?</legend>
            {firmy.map((f) => (
              <label key={f.tenantId} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="firma"
                  value={f.tenantId}
                  checked={wybrana === f.tenantId}
                  disabled={f.biuro === 'inne'}
                  onChange={() => setWybrana(f.tenantId)}
                  required
                />
                <span>
                  {f.nazwa}, NIP {f.nip}, założona {f.zalozona}, {f.ksef ? 'NIP potwierdzony w KSeF' : 'NIP bez potwierdzenia w KSeF'},{' '}
                  {BIURO_FIRMY[f.biuro]}
                </span>
              </label>
            ))}
          </fieldset>
          <div className="space-y-1.5">
            <Label htmlFor="firma-rodzaj">Rodzaj</Label>
            <select
              id="firma-rodzaj"
              value={rodzaj}
              onChange={(e) => setRodzaj(e.target.value)}
              required
              className="block rounded-lg border border-glass-border bg-background px-2 py-1.5 text-sm"
            >
              <option value="">Wybierz</option>
              <option value="dzialalnosc">Działalność</option>
              <option value="spolka">Spółka</option>
            </select>
          </div>
          <Button type="submit" disabled={trwa || !wybrana || !rodzaj}>
            Podepnij
          </Button>
        </form>
      )}

      <div className="space-y-1 text-sm text-muted-foreground">
        <p>Co zmieni podpięcie:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>
            Na „Ten miesiąc” i „Odłóż na podatek” klient przestaje widzieć kwotę VAT. Składki działalności zobaczy takie, jakie wyśle mu biuro.
            Działa to przy włączonym panelu biura.
          </li>
          <li>Biuro prowadzi firmę od miesiąca: {odMiesiaca}. Decyduje dzień podpięcia, także ponownego.</li>
          <li>Działalności włącza się moduł składek, więc klient zobaczy też jego ekrany, w tym rozliczenie VAT z kwotą i plikiem JPK_V7M. Spółce się go nie włącza, bo jej składek nie liczymy.</li>
        </ul>
      </div>
    </div>
  );
}

export function FirmaAkcje({ biuroId, firma }: { biuroId: string; firma: FirmaBiura }) {
  const { trwa, uruchom } = useAkcja();

  const odepnij = () => {
    const pytanie =
      `Odpiąć firmę ${firma.nazwa} od biura? Klient przestanie widzieć w aplikacji biuro i jego kwoty.\n\n` +
      'Zapisane miesiące i kwoty zostają w bazie. Moduł składek zostaje tak, jak jest. Osoby z biura dalej mają dostęp ' +
      'do firmy, jeśli go dostały: odbiera go właściciel albo administrator tej firmy, w ustawieniach zespołu.';
    if (!window.confirm(pytanie)) return;
    uruchom(() => odepnijFirmeAction(biuroId, firma.tenantId));
  };

  return (
    <div className="flex flex-wrap justify-end gap-2">
      {firma.rodzaj === 'spolka' || firma.modul || firma.usunieta ? null : (
        <Button variant="outline" size="sm" disabled={trwa} onClick={() => uruchom(() => wlaczModulAction(biuroId, firma.tenantId))}>
          Włącz moduł
        </Button>
      )}
      <Button variant="outline" size="sm" disabled={trwa} onClick={odepnij}>
        Odepnij
      </Button>
    </div>
  );
}
