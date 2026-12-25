import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChevronLeft } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { szczegolyBiura } from '@/lib/admin/biura';
import { firmyBiura, type FirmaBiura } from '@/lib/admin/biuro-firmy';
import { requireAdmin } from '@/lib/auth/admin-guard';
import { domyslnyMiesiacBiura } from '@/lib/biuro/stan-miesiaca';
import { monthLabel } from '@/lib/expenses/month';

import { FirmaAkcje, PodepnijFirme } from '../_components/firmy';
import { DodajPracownika } from '../_components/formularze';
import { PracownikAkcje } from '../_components/pracownik-akcje';

export const dynamic = 'force-dynamic';

export default async function AdminBiuroPage(props: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const { id } = await props.params;
  const biuro = await szczegolyBiura(id);
  if (!biuro) notFound();
  const firmy = await firmyBiura(biuro.id);

  return (
    <div className="space-y-6">
      <header>
        <Link
          href="/admin/biura"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          Biura
        </Link>
        <h1 className="mt-2 font-display text-3xl font-semibold tracking-tighter-display">
          {biuro.nazwa}
          {biuro.demo ? <Badge variant="outline" className="ml-3 align-middle text-xs">Demo</Badge> : null}
        </h1>
        {biuro.demo ? (
          <p className="mt-1 text-sm text-muted-foreground">Biuro demo prowadzi skrypt, więc tutaj jest tylko do odczytu.</p>
        ) : null}
      </header>

      {biuro.demo ? null : <DodajPracownika biuroId={biuro.id} />}

      {biuro.demo || biuro.pracownicy.some((p) => p.rola === 'wlasciciel') ? null : (
        <p role="alert" className="text-sm text-destructive">
          To biuro nie ma właściciela. Dodaj osobę z rolą „Właściciel”.
        </p>
      )}

      <div className="overflow-x-auto rounded-2xl border border-glass-border bg-foreground/3 backdrop-blur-glass">
        <table className="w-full text-sm">
          <thead className="border-b border-glass-border">
            <tr className="text-left text-xs uppercase tracking-wider text-muted-foreground">
              <th className="px-4 py-2.5 font-medium">Osoba</th>
              <th className="px-4 py-2.5 font-medium">Rola</th>
              {biuro.demo ? null : <th className="px-4 py-2.5 text-right font-medium">Zmiany</th>}
            </tr>
          </thead>
          <tbody>
            {biuro.pracownicy.map((p) => (
              <tr key={p.id} className="border-b border-glass-border last:border-0">
                <td className="px-4 py-3">{p.email ?? 'Nie udało się odczytać adresu'}</td>
                <td className="px-4 py-3">{p.rola === 'wlasciciel' ? 'Właściciel' : 'Pracownik'}</td>
                {biuro.demo ? null : (
                  <td className="px-4 py-3">
                    <PracownikAkcje biuroId={biuro.id} pracownik={p} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section className="space-y-4">
        <h2 className="font-display text-xl font-semibold tracking-tighter-display">Firmy klientów</h2>
        {biuro.demo ? null : <PodepnijFirme biuroId={biuro.id} odMiesiaca={monthLabel(domyslnyMiesiacBiura())} />}
        {firmy.length === 0 ? (
          <p className="text-sm text-muted-foreground">To biuro nie ma jeszcze firm.</p>
        ) : (
          <ListaFirm biuroId={biuro.id} demo={biuro.demo} firmy={firmy} />
        )}
      </section>
    </div>
  );
}

function ListaFirm({ biuroId, demo, firmy }: { biuroId: string; demo: boolean; firmy: FirmaBiura[] }) {
  return (
    <>
      <div className="overflow-x-auto rounded-2xl border border-glass-border bg-foreground/3 backdrop-blur-glass">
        <table className="w-full text-sm">
          <thead className="border-b border-glass-border">
            <tr className="text-left text-xs uppercase tracking-wider text-muted-foreground">
              <th className="px-4 py-2.5 font-medium">Firma</th>
              <th className="px-4 py-2.5 font-medium">NIP</th>
              <th className="px-4 py-2.5 font-medium">Rodzaj</th>
              <th className="px-4 py-2.5 font-medium">Podpięta</th>
              <th className="px-4 py-2.5 font-medium">Osoby z biura z dostępem</th>
              <th className="px-4 py-2.5 font-medium">Moduł składek</th>
              {demo ? null : <th className="px-4 py-2.5 text-right font-medium">Zmiany</th>}
            </tr>
          </thead>
          <tbody>
            {firmy.map((f) => (
              <tr key={f.tenantId} className="border-b border-glass-border last:border-0">
                <td className="px-4 py-3">
                  {f.nazwa}
                  {f.usunieta ? <Badge variant="outline" className="ml-2 text-xs">firma usunięta</Badge> : null}
                </td>
                <td className="px-4 py-3 font-mono text-xs">{f.nip}</td>
                <td className="px-4 py-3">{f.rodzaj === 'spolka' ? 'Spółka' : 'Działalność'}</td>
                <td className="px-4 py-3">{f.podpietaOd}</td>
                <td className="px-4 py-3">{f.zDostepem === 0 ? 'biuro nie ma jeszcze dostępu' : f.zDostepem}</td>
                <td className="px-4 py-3">
                  {f.rodzaj === 'spolka' && !f.modul ? (
                    'nie dotyczy spółki'
                  ) : f.usunieta ? (
                    // `/admin/flags` nie pokazuje firm usuniętych.
                    f.modul ? 'włączony' : 'wyłączony'
                  ) : (
                    <Link href={`/admin/flags?q=${f.nip}`} className="underline underline-offset-4">
                      {f.modul ? 'włączony' : 'wyłączony'}
                    </Link>
                  )}
                </td>
                {demo ? null : (
                  <td className="px-4 py-3">
                    <FirmaAkcje biuroId={biuroId} firma={f} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>
          Dostęp do firmy daje jej właściciel albo administrator: w ustawieniach zespołu zaprasza osobę z biura z rolą
          „księgowy”. Bez tego firmy nie ma w panelu biura.
        </p>
        <p>
          Odpięcie nie wyłącza modułu składek. Wyłączysz go w{' '}
          <Link href="/admin/flags" className="underline underline-offset-4">
            przełącznikach funkcji
          </Link>
          .
        </p>
      </div>
    </>
  );
}
