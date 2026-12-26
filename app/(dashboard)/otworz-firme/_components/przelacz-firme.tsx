'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

import { setActiveOrganizationAction } from '@/app/actions/organizations';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';

/**
 * Przełącza firmę po otwarciu adresu z powiadomienia i przechodzi do celu (Z-154). Raz na wejście.
 * Odmowa zostawia zdanie i przycisk: „Spróbuj ponownie” wczytuje ten sam adres od nowa, więc po wygasłej sesji
 * albo bez kodu 2FA prowadzi przez logowanie i wraca tutaj z tym samym celem.
 */
export function PrzelaczFirme({ firma, nazwa, cel }: { firma: string; nazwa: string; cel: string }) {
  const router = useRouter();
  const ruszylo = useRef(false);
  const [blad, setBlad] = useState<string | null>(null);

  useEffect(() => {
    if (ruszylo.current) return;
    ruszylo.current = true;
    setActiveOrganizationAction(firma).then(
      (wynik) => (wynik.success ? router.replace(cel) : setBlad(wynik.error)),
      () => setBlad('Brak połączenia'),
    );
  }, [firma, cel, router]);

  if (blad === null) {
    return (
      <Card aria-busy="true">
        <CardHeader>
          <CardTitle role="heading" aria-level={1}>Otwieramy firmę {nazwa}</CardTitle>
          <CardDescription role="status">Ta wiadomość dotyczy innej firmy niż wybrana, więc najpierw ją przełączamy.</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={1}>Nie udało się otworzyć firmy {nazwa}</CardTitle>
        <CardDescription role="alert">{blad.replace(/\.$/, '')}. Wybrana firma się nie zmieniła.</CardDescription>
      </CardHeader>
      <CardContent>
        Wciśnij „Spróbuj ponownie”. Jeśli trzeba się zalogować albo podać kod, poprosimy o to, a potem otworzymy właściwą stronę.
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => window.location.reload()}>Spróbuj ponownie</Button>
        <Link href="/dashboard" className={buttonVariants({ variant: 'outline' })}>Przejdź na Pulpit</Link>
      </CardFooter>
    </Card>
  );
}
