'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { zatwierdzRachunekAction } from '@/app/actions/kadry-rachunki';
import { Button } from '@/components/ui/button';

/** Zatwierdzenie szkicu z listy; odmowa z wyjściem pokazuje się pod przyciskiem. */
export function ZatwierdzSzkic({ rachunekId }: { rachunekId: string }) {
  const router = useRouter();
  const [blad, setBlad] = useState<string | null>(null);
  const [trwa, start] = useTransition();
  return (
    <div className='space-y-1'>
      <Button
        type='button'
        size='sm'
        variant='outline'
        disabled={trwa}
        onClick={() =>
          start(async () => {
            const r = await zatwierdzRachunekAction(rachunekId);
            setBlad(r.success ? null : r.error);
            if (r.success) router.refresh();
          })
        }
      >
        Zatwierdź
      </Button>
      {blad ? <p className='max-w-xs text-xs text-destructive'>{blad}</p> : null}
    </div>
  );
}
