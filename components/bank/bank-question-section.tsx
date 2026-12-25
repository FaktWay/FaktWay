'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { RiLoader4Line } from '@remixicon/react';

import { passBankTransfersToOfficeAction } from '@/app/actions/bank-statement';
import { useFirmaKarty } from '@/components/dashboard/firma-karty';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import {
  CO_ZOBACZY_BIURO,
  PASS_FAILED,
  PASS_MUTED,
  czescTeraz,
  limitZajety,
  zdaniePominietych,
  type CzescPrzelewow,
  type PassBankTransfersResult,
  type PrzelewBezDokumentu,
  type ProposeBankQuestionsResult,
} from '@/lib/import/bank/bez-dokumentu';
import { formatPaymentMoney } from '@/lib/invoices/invoice-payments';
import { cn } from '@/lib/utils';

/**
 * „Przelewy bez dokumentu” na ekranie „Bank” (Z-135). Lista z ostatnio wczytanego
 * pliku jest tylko w przeglądarce. „Przekaż biuru” wysyła ten sam plik i klucze
 * wierszy zostawionych do przekazania, a serwer liczy listę od nowa. Pola dotyku
 * 44 px poniżej `lg`.
 */

const TOUCH = 'max-lg:min-h-[44px] max-lg:min-w-[44px]';

/** Wynik po wczytaniu pliku razem z tym plikiem: potrzebny przy przekazaniu. */
export interface PytaniaZPliku {
  wynik: ProposeBankQuestionsResult;
  plik: File;
}

export function BankQuestionSection({ wynik, plik }: PytaniaZPliku) {
  const [przekazano, setPrzekazano] = useState<string | null>(null);
  if (wynik.success && wynik.czesc === null) return null;

  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle>Przelewy bez dokumentu</CardTitle>
        <CardDescription>
          Przelewy z wczytanego pliku, do których w FaktWay nie ma faktury ani rachunku. Biuro może zapytać, co to było. Dopóki ich nie przekażesz, nie
          zapisujemy o nich nic.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {!wynik.success ? (
          <Alert variant="destructive">
            <AlertDescription>{wynik.error}</AlertDescription>
          </Alert>
        ) : przekazano !== null ? (
          <Alert role="status">
            <AlertDescription>{przekazano}</AlertDescription>
          </Alert>
        ) : (
          <Lista czesc={wynik.czesc!} plik={plik} onPrzekazane={setPrzekazano} />
        )}
      </CardContent>
    </Card>
  );
}

function Lista({ czesc, plik, onPrzekazane }: { czesc: CzescPrzelewow; plik: File; onPrzekazane: (message: string) => void }) {
  const { przelewy, wolne, limit, wyciszone } = czesc;
  const firma = useFirmaKarty();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [odznaczone, setOdznaczone] = useState<ReadonlySet<string>>(new Set());
  const [blad, setBlad] = useState<string | null>(null);

  const wybrane = przelewy.filter((p) => !odznaczone.has(p.key));
  const teraz = Math.min(wybrane.length, wolne);
  const zamkniete = wyciszone ? PASS_MUTED : wolne === 0 ? limitZajety(limit) : null;
  const pominiete = zdaniePominietych(czesc.pominiete);

  const przelacz = (key: string) =>
    setOdznaczone((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const przekaz = () => {
    const form = new FormData();
    form.set('file', plik);
    form.set('tenantId', firma);
    form.set('klucze', JSON.stringify(wybrane.map((p) => p.key)));
    startTransition(async () => {
      const result: PassBankTransfersResult = await passBankTransfersToOfficeAction(form).catch(() => ({ success: false as const, error: PASS_FAILED }));
      if (!result.success) {
        setBlad(result.error);
        return;
      }
      onPrzekazane(result.message);
      router.refresh();
    });
  };

  return (
    <>
      {przelewy.length === 0 ? (
        <p className="text-muted-foreground text-sm">W tym pliku nie ma przelewów do przekazania biuru.</p>
      ) : (
        <ul className="flex flex-col gap-3" aria-label="Przelewy bez dokumentu">
          {przelewy.map((p) => (
            <Wiersz key={p.key} przelew={p} odznaczony={odznaczone.has(p.key)} zmiana={zamkniete === null && !pending} onZmien={() => przelacz(p.key)} />
          ))}
        </ul>
      )}
      {pominiete ? <p className="text-muted-foreground text-sm">{pominiete}</p> : null}
      {blad ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{blad}</AlertDescription>
        </Alert>
      ) : null}
      {przelewy.length === 0 ? null : zamkniete !== null ? (
        <Alert>
          <AlertDescription>{zamkniete}</AlertDescription>
        </Alert>
      ) : (
        <div className="flex flex-col gap-3">
          {wybrane.length > wolne ? <p className="text-sm">{czescTeraz(teraz, wybrane.length, limit)}</p> : null}
          <p className="text-muted-foreground text-sm">{CO_ZOBACZY_BIURO}</p>
          <Button type="button" className={cn(TOUCH, 'sm:self-start')} disabled={pending || teraz === 0} onClick={przekaz}>
            {pending ? <RiLoader4Line className="animate-spin" aria-hidden /> : null}
            Przekaż biuru ({teraz})
          </Button>
        </div>
      )}
    </>
  );
}

function Wiersz({ przelew, odznaczony, zmiana, onZmien }: { przelew: PrzelewBezDokumentu; odznaczony: boolean; zmiana: boolean; onZmien: () => void }) {
  return (
    <li className="flex items-center justify-between gap-3 border-b pb-3 last:border-b-0 last:pb-0">
      <div className={cn('min-w-0 text-sm', odznaczony && 'text-muted-foreground')}>
        <p className="flex flex-wrap items-baseline gap-x-3">
          <span className={cn('text-base font-semibold tabular-nums', odznaczony && 'line-through')}>{formatPaymentMoney(przelew.kwotaGr / 100)}</span>
          <span className="text-muted-foreground">{formatIsoDatePl(przelew.data)}</span>
        </p>
        <p className="break-words">{przelew.odbiorca ?? 'Odbiorca bez nazwy'}</p>
      </div>
      <Button type="button" size="sm" variant="ghost" className={cn(TOUCH, 'shrink-0')} disabled={!zmiana} onClick={onZmien}>
        {odznaczony ? 'Przywróć' : 'Nie przekazuj'}
      </Button>
    </li>
  );
}
