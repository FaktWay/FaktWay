import type { InvoiceUpo } from '@/lib/admin/invoice-upo';
import { automaticUpoRetryNote, operatorUpoRefusal } from '@/lib/admin/upo-operator';

import { OperatorUpoRetry } from './operator-upo-retry';

/** Sekcja UPO na karcie faktury przyjętej w KSeF (Z-011): stan wpisu i „Pobierz UPO ponownie”. */
export function UpoSection({ invoiceId, internalNumber, upo, lastAttempt }: {
  invoiceId: string;
  internalNumber: string | null;
  upo: InvoiceUpo | null;
  /** Czas ostatniej próby gotowy do pokazania. */
  lastAttempt: string;
}) {
  const refusal = operatorUpoRefusal(upo);
  return (
    <section className="space-y-3">
      <h2 className="font-semibold text-lg">UPO</h2>
      {upo ? (
        <p className="text-sm">
          Status: <span className="font-mono">{upo.status}</span> · prób pobrania: {upo.downloadAttempts} · ostatnia próba: {lastAttempt}
        </p>
      ) : null}
      {upo?.lastError ? (
        <p className="rounded-xl border border-red-500/20 bg-red-500/5 p-3 text-sm break-words">{upo.lastError}</p>
      ) : null}
      {refusal === null && upo ? (
        <>
          <p className="text-sm text-muted-foreground">{automaticUpoRetryNote(upo)}</p>
          <OperatorUpoRetry invoiceId={invoiceId} internalNumber={internalNumber} />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{refusal}</p>
      )}
    </section>
  );
}
