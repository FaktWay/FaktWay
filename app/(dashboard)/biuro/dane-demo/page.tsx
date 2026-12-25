import { notFound } from 'next/navigation';

import { BIURO_DEMO_ID, miesiaceDemo } from '@/lib/biuro/dane-demo';
import { biuroDemo, type BiuroDemo } from '@/lib/biuro/dostep';
import { stanResetuDemo, type StanResetu } from '@/lib/jobs/biuro-demo-reset';
import { czytajLogoBiura } from '@/lib/storage/logo-biura';
import { LOGO_CONTENT_TYPE, logoFormatOfKey } from '@/lib/storage/logo';

import { DaneDemoForm, type PodgladLogo } from './_components/dane-demo-form';
import { ResetDemo } from './_components/reset-demo';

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

/** Błąd kolejki nie zabiera całego ekranu: reset sam sprawdza potem stan jeszcze raz. */
async function stanResetu(): Promise<StanResetu | null> {
  try {
    return await stanResetuDemo();
  } catch (e) {
    console.error('[biuro] stan resetu demo:', e instanceof Error ? e.message : 'nieznany błąd');
    return null;
  }
}

/** Nazwa i logo biura demo (Z-040) oraz reset danych (Z-055), który ma tylko biuro ze skryptu. `biuroDemo` sprawdza też dostęp do panelu; każda odmowa i błąd to notFound. */
export default async function DaneDemoPage() {
  const biuro = await biuroDemo();
  if (!biuro) notFound();
  const maReset = biuro.id === BIURO_DEMO_ID;
  const [logo, stan] = await Promise.all([podgladLogo(biuro), maReset ? stanResetu() : null]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Dane demo</h1>
        <p className="text-muted-foreground text-sm">Nazwa i logo biura, które zobaczy klient w aplikacji.</p>
      </div>
      <DaneDemoForm nazwa={biuro.nazwa} logo={logo} />
      {maReset ? <ResetDemo poczatkowy={stan} miesiace={miesiaceDemo()} /> : null}
    </div>
  );
}
