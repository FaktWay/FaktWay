import Link from 'next/link';
import { Landmark } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { listaBiur } from '@/lib/admin/biura';
import { requireAdmin } from '@/lib/auth/admin-guard';

import { ZalozBiuro } from './_components/formularze';

export const dynamic = 'force-dynamic';

export default async function AdminBiuraPage() {
  await requireAdmin();
  const biura = await listaBiur();

  return (
    <div className="space-y-6">
      <header>
        <h1 className="font-display text-3xl font-semibold tracking-tighter-display">Biura rachunkowe</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Zakładanie biura i lista jego pracowników. Właściciel musi mieć już konto w FaktWay.
        </p>
      </header>

      <ZalozBiuro />

      {biura.length === 0 ? (
        <EmptyState icon={Landmark} title="Brak biur" description="Załóż pierwsze biuro formularzem powyżej." />
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-glass-border bg-foreground/3 backdrop-blur-glass">
          <table className="w-full text-sm">
            <thead className="border-b border-glass-border">
              <tr className="text-left text-xs uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-2.5 font-medium">Biuro</th>
                <th className="px-4 py-2.5 text-right font-medium">Pracownicy</th>
                <th className="px-4 py-2.5 text-right font-medium">Klienci</th>
              </tr>
            </thead>
            <tbody>
              {biura.map((b) => (
                <tr key={b.id} className="border-b border-glass-border last:border-0 hover:bg-foreground/5">
                  <td className="px-4 py-3">
                    <Link href={`/admin/biura/${b.id}`} className="font-medium hover:underline">
                      {b.nazwa}
                    </Link>
                    {b.demo ? (
                      <Badge variant="outline" className="ml-2 text-xs">Demo</Badge>
                    ) : null}
                    {b.bezWlasciciela ? (
                      <Badge variant="destructive" className="ml-2 text-xs">bez właściciela</Badge>
                    ) : null}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{b.pracownicy}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{b.klienci}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
