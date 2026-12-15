'use client';

import { useId, useTransition } from 'react';
import { unstable_isUnrecognizedActionError } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';
import { Search, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { NipValidatedInput } from '@/components/validation/nip-validated-input';
import { Button } from '@/components/ui/button';

import type { CachedValidationResult } from '@/lib/validation/cache';

import { lookupBuyerAction } from './actions';
import { ERROR_TOAST_MS } from './invoice-form-parts/form-error-summary';

/**
 * GUS-01: wyjątek akcji w przeglądarce (brak połączenia, awaria serwera, nowa wersja
 * aplikacji po wdrożeniu). Bez `catch` React 19 oddaje go granicy błędu strony i cały
 * formularz faktury znika z wpisanymi danymi; teraz komunikat z wyjściem (dane ręcznie).
 */
function lookupThrowMessage(error: unknown): string {
  // Po wdrożeniu stara karta nie zna żadnej akcji (identyfikatory zmieniają się z każdym
  // obrazem), więc faktury z niej też się nie zapisze: jedyne wyjście to odświeżenie.
  if (unstable_isUnrecognizedActionError(error)) {
    return 'FaktWay ma nową wersję, a ta karta jest starsza, więc danych nabywcy nie pobraliśmy, a faktury z tej karty nie zapiszesz. Odśwież stronę.';
  }
  return 'Nie udało się pobrać danych nabywcy, bo FaktWay nie odpowiedział. Wpisz je ręcznie albo kliknij lupę jeszcze raz.';
}

interface Props {
  nip: string;
  onNipChange: (digits: string) => void;
  onSelected: (data: {
    nip: string;
    name: string;
    addressLine1: string;
    addressLine2: string;
  }) => void;
  nipError?: string;
  onValidationComplete?: (result: CachedValidationResult | null) => void;
  /** `id` pola NIP — dla `<Label htmlFor>` (WCAG 1.3.1). */
  inputId?: string;
}

export function BuyerLookup({
  nip,
  onNipChange,
  onSelected,
  nipError,
  onValidationComplete,
  inputId,
}: Props) {
  const [isLoading, startLoading] = useTransition();
  const generowanyId = useId();
  const poleId = inputId ?? generowanyId;
  const opisId = `${poleId}-opis`;

  const handleLookup = () => {
    startLoading(async () => {
      let result: Awaited<ReturnType<typeof lookupBuyerAction>>;
      try {
        result = await lookupBuyerAction(nip);
      } catch (error) {
        Sentry.captureException(error, { tags: { obszar: 'nabywca-gus' } });
        toast.error(lookupThrowMessage(error), { duration: ERROR_TOAST_MS });
        return;
      }
      if (result.success) {
        onSelected(result.data);
        toast.success(
          result.source === 'cache'
            ? 'Uzupełniono z historii kontrahentów'
            : 'Uzupełniono danymi z GUS',
        );
      } else {
        toast.error(result.error);
      }
    });
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <NipValidatedInput
            id={poleId}
            invalid={Boolean(nipError)}
            describedBy={opisId}
            value={nip}
            onChange={(v) =>
              onNipChange(v.replace(/\D/g, '').slice(0, 10))
            }
            onValidationComplete={onValidationComplete}
            placeholder="1234567890"
            disabled={isLoading}
            className={
              nipError
                ? 'border-red-500/60 focus-visible:border-red-500/60 focus-visible:ring-red-500/20'
                : ''
            }
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={handleLookup}
          disabled={nip.length !== 10 || isLoading}
          className="h-10 w-10 shrink-0 rounded-lg"
          aria-label="Wyszukaj w GUS lub historii kontrahentów"
        >
          {isLoading ? (
            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
          ) : (
            <Search aria-hidden="true" className="h-4 w-4 text-muted-foreground" />
          )}
        </Button>
      </div>
      {nipError ? (
        <p id={opisId} role="alert" className="text-xs text-red-600 dark:text-red-400">
          {nipError}
        </p>
      ) : (
        <p id={opisId} className="text-xs text-muted-foreground">
          Wpisz NIP — weryfikacja VAT w tle — i opcjonalnie kliknij lupę, żeby
          uzupełnić nazwę i adres (GUS / historia).
        </p>
      )}
    </div>
  );
}
