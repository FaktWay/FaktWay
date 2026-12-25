'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';

import { operatorRetryUpoAction } from '../actions';

/** „Pobierz UPO ponownie” (Z-011): zeruje licznik prób tej faktury i zleca pobranie. */
export function OperatorUpoRetry({ invoiceId, internalNumber }: { invoiceId: string; internalNumber: string | null }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const retry = () => {
    if (!window.confirm(`Pobrać ponownie UPO faktury ${internalNumber ?? invoiceId}? Licznik prób zostanie wyzerowany.`)) return;
    startTransition(async () => {
      try {
        const result = await operatorRetryUpoAction(invoiceId);
        if (result.success) toast.success(result.message);
        else toast.error(result.error);
      } catch {
        toast.error('Nie udało się zlecić pobrania UPO. Odśwież stronę i spróbuj ponownie.');
      }
      router.refresh();
    });
  };
  return (
    <Button variant="outline" disabled={pending} onClick={retry}>
      {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden /> : null}
      Pobierz UPO ponownie
    </Button>
  );
}
