'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Download, Loader2 } from 'lucide-react';

import { Button } from '@/components/ui/button';

import { operatorRetryUpoAction } from '../actions';

/** D1: „Pobierz UPO ponownie” — zeruje licznik prób wpisu UPO i zleca pobranie. */
export function OperatorUpoRetry({ invoiceId, internalNumber }: { invoiceId: string; internalNumber: string | null }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const label = internalNumber ?? invoiceId;
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() => {
        if (!window.confirm(`Pobrać ponownie UPO faktury ${label}? Licznik prób zostanie wyzerowany.`)) return;
        start(async () => {
          const result = await operatorRetryUpoAction(invoiceId);
          if (!result.success) { toast.error(result.error); return; }
          toast.success(result.message);
          router.refresh();
        });
      }}
    >
      {pending ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
      Pobierz UPO ponownie
    </Button>
  );
}
