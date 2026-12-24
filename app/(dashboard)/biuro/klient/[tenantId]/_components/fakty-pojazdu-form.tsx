'use client';

import { useRouter } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { toast } from 'sonner';

import { zapiszFaktyPojazduAction } from '@/app/actions/biuro-miesiac';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  czyWybor, faktySchema, GRUPY_PYTAN, KLUCZE_FAKTOW, POLA, WYBORY, type FaktyPojazdu, type KluczPola, type KluczWyboru,
} from '@/lib/ksiegowosc/pojazd-z-ue-fakty';

type Klucz = keyof FaktyPojazdu;
/** Wartości pól tak, jak stoją na ekranie; pusta to „nie wiem”. */
type Wpisane = Record<Klucz, string>;

const POLE =
  'border-input bg-background h-9 w-full rounded-md border px-3 text-sm shadow-xs focus-visible:ring-ring/50 focus-visible:ring-[3px] focus-visible:outline-none';

const naEkran = (fakty: FaktyPojazdu): Wpisane =>
  Object.fromEntries(KLUCZE_FAKTOW.map((k) => [k, typeof fakty[k] === 'number' ? String(fakty[k]).replace('.', ',') : (fakty[k] ?? '')])) as Wpisane;

/** Odwrotność `naEkran`; złą liczbę odrzuca schemat, bo zostaje tekstem. */
function zEkranu(w: Wpisane): Record<string, unknown> {
  return Object.fromEntries(
    KLUCZE_FAKTOW.map((k) => {
      const tekst = w[k].trim();
      if (tekst === '') return [k, null];
      const pole = czyWybor(k) ? null : POLA[k];
      if (pole?.typ !== 'liczba') return [k, tekst];
      // „120.000” z niemieckiej umowy to nie 120: ułamek ma tylko moc, najwyżej dwie cyfry.
      const liczba = tekst.replace(/\s/g, '');
      return [k, (pole.krok === 1 ? /^\d+$/ : /^\d+([.,]\d{1,2})?$/).test(liczba) ? Number(liczba.replace(',', '.')) : tekst];
    }),
  );
}

/**
 * Fakty o samochodzie (Z-095). Odmowa zostawia wpisane dane. Gdy ktoś zapisał fakty w międzyczasie,
 * odświeżona strona wpisuje jego odpowiedzi tylko w pola, których tu nikt nie zmienił. Po innej odmowie
 * strona się nie odświeża: przy braku sieci przeładowałaby się i zabrała wpisane dane.
 */
export function FaktyPojazduForm({ tenantId, expenseId, fakty, zmienionoO }: {
  tenantId: string;
  expenseId: string;
  fakty: FaktyPojazdu;
  zmienionoO: string | null;
}) {
  const router = useRouter();
  const id = useId();
  const [trwa, startZapisu] = useTransition();
  const [wpisane, setWpisane] = useState(() => naEkran(fakty));
  const [zapisane, setZapisane] = useState(wpisane);
  const [znane, setZnane] = useState(zmienionoO);
  const [zeStrony, setZeStrony] = useState(zmienionoO);
  const [zle, setZle] = useState<ReadonlySet<string>>(new Set());
  if (zeStrony !== zmienionoO) {
    setZeStrony(zmienionoO);
    if (zmienionoO !== znane) {
      const nowe = naEkran(fakty);
      setWpisane((w) => Object.fromEntries(KLUCZE_FAKTOW.map((k) => [k, w[k] === zapisane[k] ? nowe[k] : w[k]])) as Wpisane);
      setZapisane(nowe);
      setZnane(zmienionoO);
    }
  }
  const zmienione = KLUCZE_FAKTOW.some((k) => wpisane[k] !== zapisane[k]);
  const ustaw = (k: Klucz, wartosc: string) => {
    setWpisane((w) => ({ ...w, [k]: wartosc }));
    setZle((z) => new Set([...z].filter((x) => x !== k)));
  };

  const zapisz = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const wyslane = wpisane;
    const dane = faktySchema.safeParse(zEkranu(wyslane));
    // Data wpisana do połowy ma pustą wartość, a to nie „nie wiem”.
    const polowiczne = [...e.currentTarget.querySelectorAll<HTMLInputElement>('input[type="date"]')].filter((i) => i.validity.badInput).map((i) => i.name);
    setZle(new Set([...polowiczne, ...(dane.success ? [] : dane.error.issues.map((i) => String(i.path[0])))]));
    if (!dane.success || polowiczne.length > 0) return;
    startZapisu(async () => {
      try {
        const wynik = await zapiszFaktyPojazduAction({ tenantId, expenseId, fakty: dane.data, zmienionoO: znane });
        if (wynik.success) {
          setZapisane(wyslane);
          setZnane(wynik.zmienionoO);
          toast.success('Fakty zapisane');
        } else toast.error(wynik.error);
        if (wynik.success || wynik.zmienione) router.refresh();
      } catch {
        toast.error('Nie udało się zapisać. Sprawdź połączenie i spróbuj ponownie.');
      }
    });
  };

  const pole = (k: KluczWyboru | KluczPola) => {
    const wspolne = { id: `${id}-${k}`, name: k, value: wpisane[k], 'aria-invalid': zle.has(k) || undefined };
    return (
      <Field key={k} data-invalid={zle.has(k) || undefined}>
        <FieldLabel htmlFor={wspolne.id}>{(czyWybor(k) ? WYBORY[k] : POLA[k]).pytanie}</FieldLabel>
        {czyWybor(k) ? (
          <select {...wspolne} className={POLE} onChange={(e) => ustaw(k, e.target.value)}>
            <option value="">Nie wiem</option>
            {Object.entries(WYBORY[k].odpowiedzi).map(([wartosc, nazwa]) => <option key={wartosc} value={wartosc}>{nazwa}</option>)}
          </select>
        ) : (
          <Input
            {...wspolne}
            type={POLA[k].typ === 'dzien' ? 'date' : 'text'}
            inputMode={POLA[k].typ === 'liczba' ? 'decimal' : undefined}
            placeholder="Nie wiem"
            autoComplete="off"
            onChange={(e) => ustaw(k, e.target.value)}
          />
        )}
        {zle.has(k) ? <FieldError>{czyWybor(k) || POLA[k].typ !== 'liczba' ? 'Zła wartość albo za długi tekst.' : 'Potrzebna jest sama liczba, np. 120000.'}</FieldError> : null}
      </Field>
    );
  };

  return (
    <form aria-label="Fakty o samochodzie" onSubmit={zapisz} className="flex flex-col gap-5">
      <div>
        <h4 className="font-medium">Fakty</h4>
        <p className="text-muted-foreground">Puste pole znaczy „nie wiem”. Cenę i walutę do VAT-23 bierze się z faktury, program ich tu nie zbiera.</p>
      </div>
      {GRUPY_PYTAN.map(({ tytul, klucze }) => (
        <FieldSet key={tytul}>
          <FieldLegend variant="label">{tytul}</FieldLegend>
          <div className="grid items-end gap-4 md:grid-cols-2 xl:grid-cols-3">{klucze.map(pole)}</div>
        </FieldSet>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={trwa || !zmienione}>{trwa ? 'Zapisuję…' : 'Zapisz fakty'}</Button>
        <p role="status" className="text-muted-foreground">
          {zle.size > 0 ? 'Nic nie zapisaliśmy: zła wartość w zaznaczonych polach.' : zmienione ? 'Zmiany nie są zapisane, a terminy wyżej są z ostatniego zapisu.' : null}
        </p>
      </div>
    </form>
  );
}
