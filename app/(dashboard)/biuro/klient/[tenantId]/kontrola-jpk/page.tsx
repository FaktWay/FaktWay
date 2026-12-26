import Link from 'next/link';
import { notFound } from 'next/navigation';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { adresKlienta, filtryZAdresu, type ParametryAdresu } from '@/lib/biuro/adresy';
import { wymagajDostepuDoBiura } from '@/lib/biuro/dostep';
import { otworzKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { miesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { monthLabel } from '@/lib/expenses/month';

import { PrzyciskPonow } from '../../../_components/dzis-odswiezanie';
import { KontrolaJpk } from './_components/kontrola-jpk';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Kontrola JPK' };

/** Porównanie pliku JPK_V7M z programu biura z fakturami z KSeF (Z-032). Firma jest z adresu, ciasteczka strona nie zmienia. */
export default async function KontrolaJpkPage({ params, searchParams }: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<ParametryAdresu>;
}) {
  await wymagajDostepuDoBiura();
  const [{ tenantId }, parametry] = await Promise.all([params, searchParams]);
  const miesiac = miesiacBiura(parametry.miesiac);
  const klient = await otworzKlienta(tenantId);
  if (!klient.ok && klient.powod === 'brak_dostepu') notFound();

  let nazwa = 'Klient';
  if (klient.ok) {
    const { data, error } = await klient.client.from('tenants').select('name').eq('id', tenantId).maybeSingle();
    if (error) console.error('[biuro] kontrola JPK, nazwa firmy:', error.message);
    nazwa = (data as { name: string } | null)?.name ?? nazwa;
  }

  return (
    <div className="flex flex-col gap-6">
      <Link
        href={adresKlienta(tenantId, miesiac, filtryZAdresu(parametry))}
        prefetch={false}
        className="text-muted-foreground hover:text-foreground w-fit text-sm underline underline-offset-4"
      >
        Miesiąc klienta
      </Link>
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold">Kontrola JPK</h1>
        <p className="text-muted-foreground text-sm [overflow-wrap:anywhere]">
          {nazwa}, {monthLabel(miesiac)}
        </p>
      </div>
      {klient.ok ? (
        <KontrolaJpk key={`${tenantId}-${miesiac}`} tenantId={tenantId} miesiac={miesiac} />
      ) : (
        <Alert>
          <AlertDescription className="flex flex-col gap-3">
            Nie udało się wczytać klienta. Spróbuj ponownie za chwilę.
            <PrzyciskPonow />
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
