import { notFound } from 'next/navigation';

import { biuroDemo, wymagajDostepuDoBiura, type BiuroDemo } from '@/lib/biuro/dostep';
import { czytajLogoBiura } from '@/lib/storage/logo-biura';
import { LOGO_CONTENT_TYPE, logoFormatOfKey } from '@/lib/storage/logo';

import { DaneDemoForm, type PodgladLogo } from './_components/dane-demo-form';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Dane demo' };

async function podgladLogo({ id, logo_storage_key: klucz }: BiuroDemo): Promise<PodgladLogo> {
  if (klucz === null) return { stan: 'brak' };
  try {
    const plik = await czytajLogoBiura(klucz, id);
    if (!plik) return { stan: 'blad' };
    return { stan: 'jest', src: `data:${LOGO_CONTENT_TYPE[logoFormatOfKey(klucz)]};base64,${plik.toString('base64')}` };
  } catch (e) {
    console.error('[biuro] podgląd logo demo:', e instanceof Error ? e.message : 'nieznany błąd');
    return { stan: 'blad' };
  }
}

/** Nazwa i logo biura demo (Z-040). Poza biurem demo, bez roli właściciela i na produkcji: notFound. */
export default async function DaneDemoPage() {
  await wymagajDostepuDoBiura();
  const biuro = await biuroDemo();
  if (!biuro) notFound();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Dane demo</h1>
        <p className="text-muted-foreground text-sm">Nazwa i logo biura, które zobaczy klient w aplikacji.</p>
      </div>
      <DaneDemoForm nazwa={biuro.nazwa} logo={await podgladLogo(biuro)} />
    </div>
  );
}
