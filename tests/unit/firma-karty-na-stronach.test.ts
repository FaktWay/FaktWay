import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { expect, it } from 'vitest';

/**
 * Formularz z `useFirmaKarty()` potrzebuje firmy ze strony, nie tylko z ramki:
 * ramka przeżywa przejście między stronami, więc pod menu firmy A może stać
 * strona z danymi firmy B (`components/dashboard/firma-karty.tsx`). Test idzie
 * po importach każdej strony i pilnuje, że strona z takim formularzem ma
 * własny `<FirmaKarty id={…}>`, a poza panelem takiego formularza nie ma.
 */
const plikImportu = (z: string, cel: string): string | null => {
  const baza = cel.startsWith('@/') ? resolve(cel.slice(2)) : cel.startsWith('.') ? resolve(dirname(z), cel) : null;
  if (!baza) return null;
  return [`${baza}.tsx`, `${baza}.ts`, join(baza, 'index.tsx'), join(baza, 'index.ts')].find(existsSync) ?? null;
};
const tresc = new Map<string, string>();
const czytaj = (plik: string) => tresc.get(plik) ?? (tresc.set(plik, readFileSync(plik, 'utf8')), tresc.get(plik)!);

/** Pierwszy formularz z firmą karty osiągalny z pliku (bez importów samych typów). */
function formularz(plik: string, widziane = new Set<string>()): string | null {
  if (widziane.has(plik)) return null;
  widziane.add(plik);
  const kod = czytaj(plik);
  if (kod.includes('= useFirmaKarty()')) return plik.slice(process.cwd().length + 1);
  for (const [, cel] of kod.matchAll(/^(?:import|export)(?! type)[^;]*? from '([^']+)'/gm)) {
    const dalej = plikImportu(plik, cel!);
    const wynik = dalej && /\/(components|app)\//.test(dalej) ? formularz(dalej, widziane) : null;
    if (wynik) return wynik;
  }
  return null;
}

const strony = readdirSync('app', { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('/page.tsx')).map((p) => resolve('app', p));

it('każda strona z formularzem firmy podaje własną firmę karty', () => {
  const zFormularzem = strony.map((strona) => ({ strona: strona.slice(process.cwd().length + 1), formularz: formularz(strona) })).filter((s) => s.formularz);
  expect(zFormularzem.map((s) => s.strona)).toEqual(expect.arrayContaining(['app/(dashboard)/settings/page.tsx', 'app/(dashboard)/invoices/new/page.tsx']));
  expect(zFormularzem.filter((s) => !s.strona.startsWith('app/(dashboard)/') || !/<FirmaKarty id=\{(ctx\.)?tenantId\}>/.test(czytaj(resolve(s.strona))))).toEqual([]);
});

/** Formularze dostępów, ustawień i wysyłki oraz strony, które podają im firmę: jawnie, żeby brak dostawcy było widać z nazwy. */
const FORMULARZE: Array<[formularz: string, strona: string]> = [
  ['components/settings/accountant-list.tsx', 'app/(dashboard)/settings/accountant/page.tsx'],
  ['components/settings/calendar-feed-card.tsx', 'app/(dashboard)/settings/page.tsx'],
  ['components/settings/api-keys-list.tsx', 'app/(dashboard)/settings/api/page.tsx'],
  ['components/settings/webhooks-list.tsx', 'app/(dashboard)/settings/api/page.tsx'],
  ['components/team/team-management.tsx', 'app/(dashboard)/settings/team/page.tsx'],
  ['components/reminders/reminder-settings-form.tsx', 'app/(dashboard)/settings/reminders/page.tsx'],
  ['components/settings/invoice-defaults-form.tsx', 'app/(dashboard)/settings/page.tsx'],
  ['components/settings/invoice-email-template-form.tsx', 'app/(dashboard)/settings/page.tsx'],
  ['components/settings/invoice-numbering-form.tsx', 'app/(dashboard)/settings/page.tsx'],
  ['components/settings/document-archive-form.tsx', 'app/(dashboard)/settings/page.tsx'],
  ['components/exports/co-pilot-settings-form.tsx', 'app/(dashboard)/settings/accountant/page.tsx'],
];

it.each(FORMULARZE)('%s dostaje firmę ze strony %s', (plik, strona) => {
  expect(czytaj(resolve(plik))).toContain('= useFirmaKarty()');
  const kod = czytaj(resolve(strona));
  expect(kod).toContain(`from '@/${plik.replace(/\.tsx$/, '')}'`);
  expect(kod).toMatch(/import \{ FirmaKarty \} from '@\/components\/dashboard\/firma-karty'/);
  expect(kod).toContain('<FirmaKarty id={tenantId}>');
});
