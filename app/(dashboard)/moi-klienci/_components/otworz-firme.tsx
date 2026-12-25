'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { toast } from 'sonner';

import { setActiveOrganizationAction } from '@/app/actions/organizations';
import { Button } from '@/components/ui/button';

/**
 * Przełącza firmę i otwiera jej stronę; odmowa albo brak połączenia zostawia ekran z komunikatem.
 * Wspólne dla przycisku niżej i „Moje firmy” w menu konta panelu biura.
 */
export function useOtworzFirme(): { pending: boolean; otworz: (organizationId: string, cel?: string) => void } {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const otworz = (organizationId: string, cel = '/dashboard') => {
    startTransition(async () => {
      try {
        const wynik = await setActiveOrganizationAction(organizationId);
        if (wynik.success) router.push(cel);
        else toast.error(wynik.error);
      } catch {
        // Bez tego utrata połączenia zamieniłaby ekran na stronę błędu.
        toast.error('Nie udało się otworzyć firmy. Sprawdź połączenie i spróbuj ponownie.');
      }
    });
  };

  return { pending, otworz };
}

/**
 * „Otwórz” na ekranie „Moi klienci” oraz „Otwórz dokumenty klienta”, „Otwórz dokument” i „Otwórz Ewidencję”
 * w „Miesiącu klienta” biura: ta sama akcja co przełączanie w „Moje
 * firmy” (sesja po 2FA, członkostwo sprawdzone w bazie, ciasteczko aktywnej
 * firmy), potem pulpit tej firmy albo strona `cel`. Przycisk, nie link: link z przełączeniem
 * firmy byłby żądaniem GET ze skutkiem, które `next/link` potrafi wywołać
 * samym wstępnym pobraniem.
 */
export function OtworzFirme({ organizationId, nazwa, cel, tekst = 'Otwórz', etykieta = `Otwórz firmę ${nazwa}` }: {
  organizationId: string;
  nazwa: string;
  /** Strona, która otwiera się tylko w aktywnej firmie. */
  cel?: string;
  tekst?: string;
  etykieta?: string;
}) {
  const { pending, otworz } = useOtworzFirme();

  return (
    <Button
      type="button"
      variant="outline"
      className="w-full sm:w-auto [@media(pointer:coarse)]:h-11"
      disabled={pending}
      aria-label={etykieta}
      onClick={() => otworz(organizationId, cel)}
    >
      {pending ? 'Otwieram…' : tekst}
    </Button>
  );
}
