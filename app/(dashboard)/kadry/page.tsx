import { notFound } from 'next/navigation';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { kadryDostepne } from '@/lib/kadry/wylacznik';

export const dynamic = 'force-dynamic';

/**
 * Kadry i płace, krok K1: strona informacyjna „wkrótce”. Za wyłącznikiem
 * `kadryEnabled`: bez niego (brak wiersza, `false`, błąd odczytu) to 404.
 * Żadnej kwoty ani zalecenia, tylko informacja (I-4, I-15 planu kadr).
 */
export default async function KadryPage() {
  if (!(await kadryDostepne())) notFound();
  return (
    <div className='mx-auto max-w-2xl space-y-4 p-4'>
      <h1 className='text-2xl font-semibold'>Kadry i płace</h1>
      <Alert>
        <AlertTitle>Wkrótce</AlertTitle>
        <AlertDescription>
          Ten moduł jest w przygotowaniu. Gdy będzie gotowy, poinformujemy Cię w aplikacji.
        </AlertDescription>
      </Alert>
    </div>
  );
}
