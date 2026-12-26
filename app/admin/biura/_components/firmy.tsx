'use client';

import { useState, type FormEvent } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { FirmaBiura, FirmaDoWyboru } from '@/lib/admin/biuro-firmy';
import { countLabel, plural } from '@/lib/i18n/plural';

import { odepnijFirmeAction, podepnijFirmeAction, przelaczModulAction, przelaczPytaniaAction, szukajFirmyAction } from '../actions';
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
            Kwoty składek działalności klient dostaje od biura. Za miesiące, które prowadzi biuro, nie widzi kwoty VAT na „Ten miesiąc”
            i „Odłóż na podatek”, a przy włączonym module składek dalej widzi ją na stronie VAT. Działa to przy włączonym panelu biura.
          </li>
          <li>Biuro prowadzi firmę od miesiąca: {odMiesiaca}. Decyduje dzień podpięcia, także ponownego.</li>
          <li>Podpięcie nie włącza ani nie wyłącza modułu składek. Gdy działalność ma go wyłączony, biuro wpisuje kwoty samo.</li>
        </ul>
      </div>
    </div>
  );
}

/** Co stanie się z pytaniami, które już czekają (Z-152): to samo zdanie przy wyłączeniu pytań i przy odpięciu firmy. */
function zdanieOPytaniach(ile: number | null): string {
  if (ile === null) return 'Nie udało się odczytać, ile pytań czeka na klienta. Zamkną się wszystkie.';
  if (ile === 0) return 'Żadne pytanie nie czeka teraz na klienta.';
  return `${plural(ile, ['Zamknie', 'Zamkną', 'Zamknie'])} się ${countLabel(ile, ['pytanie, które czeka', 'pytania, które czekają', 'pytań, które czekają'])} na klienta.`;
}

export function FirmaAkcje({ biuroId, firma }: { biuroId: string; firma: FirmaBiura }) {
  const { trwa, uruchom } = useAkcja();

  const odepnij = () => {
    const wylacza = firma.pytania === 'wlaczone' || firma.pytania === 'niepelne';
    const pytanie =
      `Odpiąć firmę ${firma.nazwa} od biura? Kwoty, które biuro już wysłało, klient dalej zobaczy w aplikacji, ale tylko do odczytu.\n\n` +
      `${wylacza ? 'Odpięcie wyłącza pytania do klienta. ' : ''}${zdanieOPytaniach(firma.pytaniaPrzyOdpieciu)}\n\n` +
      'Zapisane miesiące i kwoty zostają w bazie. Moduł składek zostaje tak, jak jest. Osoby z biura dalej mają dostęp ' +
      'do firmy, jeśli go dostały: odbiera go właściciel albo administrator tej firmy, w ustawieniach zespołu.';
    if (!window.confirm(pytanie)) return;
    uruchom(() => odepnijFirmeAction(biuroId, firma.tenantId));
  };

  return (
    <div className="flex justify-end">
      <Button variant="outline" size="sm" disabled={trwa} onClick={odepnij}>
        Odepnij
      </Button>
    </div>
  );
}

/** Tylko działalność. Włączenie wymaga zaznaczenia bramy; sprawdza to też akcja. */
export function PrzelacznikModulu({ biuroId, firma }: { biuroId: string; firma: FirmaBiura }) {
  const { trwa, uruchom } = useAkcja();
  const [pyta, setPyta] = useState(false);
  const [brama, setBrama] = useState(false);

  const zamknij = () => {
    setPyta(false);
    setBrama(false);
  };
  const przelacz = (wlacz: boolean) => {
    if (wlacz) return setPyta(true);
    if (!window.confirm(`Wyłączyć liczenie składek firmie ${firma.nazwa}? Klient straci ekrany „Ten miesiąc”, „Ewidencja”, „VAT” i „Ustawienia podatkowe”, a biuro będzie wpisywać kwoty samo.`)) return;
    uruchom(() => przelaczModulAction(biuroId, firma.tenantId, false, false));
  };

  return (
    <div className="mt-2 space-y-2">
      <label className="flex items-center gap-2">
        <Switch checked={firma.modul} disabled={trwa || pyta} onCheckedChange={przelacz} />
        Licz składki w FaktWay
      </label>
      {!pyta ? null : (
        <div className="max-w-sm space-y-2">
          <p>Klient zobaczy też ekrany księgowości, w tym stronę VAT z kwotą z faktur i plikiem JPK_V7M.</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={brama} onChange={(e) => setBrama(e.target.checked)} />
            Brama z sekcji 11 planu księgowości (docs/koordynacja/PLAN-KSIEGOWOSC-JDG.md) jest spełniona dla tej firmy.
          </label>
          <div className="flex gap-2">
            <Button size="sm" disabled={trwa || !brama} onClick={() => uruchom(() => przelaczModulAction(biuroId, firma.tenantId, true, brama), zamknij)}>
              Włącz
            </Button>
            <Button variant="outline" size="sm" disabled={trwa} onClick={zamknij}>
              Anuluj
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Pięć rodzajów pytań razem. „Wyłącz” jest osobno, gdy stan jest niepełny albo nieustawiony:
 * przełącznik pokazuje wtedy „wyłączone”, więc sam umiałby tylko włączyć. Tak samo, gdy pytania są
 * wyłączone, a zadane wcześniej dalej czekają (przerwana zmiana): wtedy zostaje je zamknąć.
 */
export function PrzelacznikPytan({ biuroId, firma }: { biuroId: string; firma: FirmaBiura }) {
  const { trwa, uruchom } = useAkcja();
  const [cel, setCel] = useState<boolean | null>(null);
  const [powod, setPowod] = useState('');
  const pole = `powod-pytan-${firma.tenantId}`;
  const doZamkniecia = firma.pytania === 'wylaczone' && firma.czekajacePytania !== 0;

  const zamknij = () => {
    setCel(null);
    setPowod('');
  };
  const zapisz = (e: FormEvent) => {
    e.preventDefault();
    if (cel === null) return;
    // Po błędzie formularz zostaje, więc drugie kliknięcie ponawia tę samą zmianę.
    uruchom(() => przelaczPytaniaAction(biuroId, firma.tenantId, cel, powod), zamknij);
  };

  return (
    <div className="mt-2 max-w-sm space-y-2">
      <label className="flex items-center gap-2">
        <Switch checked={firma.pytania === 'wlaczone'} disabled={trwa || cel !== null} onCheckedChange={setCel} />
        Zadawaj pytania klientowi
      </label>
      <p className="text-muted-foreground">Klient odpowiada w aplikacji na telefonie. Włącz pytania dopiero, gdy ma w niej ekran pytań.</p>
      {cel !== null || firma.pytania === 'wlaczone' || (firma.pytania === 'wylaczone' && !doZamkniecia) ? null : (
        <Button variant="outline" size="sm" disabled={trwa} onClick={() => setCel(false)}>
          {doZamkniecia ? 'Zamknij pytania' : 'Wyłącz wszystkie'}
        </Button>
      )}
      {cel === null ? null : (
        <form onSubmit={zapisz} className="space-y-2">
          {cel ? null : (
            <p>
              Nowych pytań nie będzie. {zdanieOPytaniach(firma.czekajacePytania)}
              {firma.czekajacePytania === 0 ? null : ' Klient już na nie nie odpowie, a ponowne włączenie ich nie otworzy.'}
            </p>
          )}
          <Label htmlFor={pole}>Powód (klient ma prawo go odczytać, nie wpisuj danych osobowych)</Label>
          <Input id={pole} value={powod} onChange={(e) => setPowod(e.target.value)} minLength={5} maxLength={300} disabled={trwa} required />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={trwa || powod.trim().length < 5}>
              {cel ? 'Włącz pytania' : doZamkniecia ? 'Zamknij pytania' : 'Wyłącz pytania'}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={trwa} onClick={zamknij}>
              Anuluj
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
