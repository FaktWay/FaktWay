import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChevronLeft } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { szczegolyBiura } from '@/lib/admin/biura';
import { requireAdmin } from '@/lib/auth/admin-guard';

import { DodajPracownika } from '../_components/formularze';
import { PracownikAkcje } from '../_components/pracownik-akcje';

export const dynamic = 'force-dynamic';

export default async function AdminBiuroPage(props: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const { id } = await props.params;
  const biuro = await szczegolyBiura(id);
  if (!biuro) notFound();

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
    </div>
  );
}
