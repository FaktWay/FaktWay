/**
 * Sonda maila: uruchamiana przez tests/unit/maile-tresc-paczki.test.ts z flagami
 * workera z Dockerfile. Prawdziwe paczki (React Email, html-to-text, htmlparser2,
 * domutils, Resend), podstawiona jest tylko sieć. Wypisuje JSON z tym, co poszłoby
 * do Resend, i wersją tekstową z obu kopii `@react-email/render`.
 */
import { render as renderZComponents } from '@react-email/components';
import { render } from '@react-email/render';

import { sendInvoiceAcceptedEmail } from '@/lib/email/send';
import InvoiceAccepted from '@/lib/email/templates/InvoiceAccepted';

const dane = { ksefNumber: '1234567890-20261222-ABCDEF-01', invoiceId: 'inv-1' };

async function main(): Promise<void> {
  let wyslany: { html?: string } = {};
  globalThis.fetch = async (url, init) => {
    const adres = url instanceof Request ? url.url : String(url);
    if (adres.startsWith('https://api.resend.com/')) {
      wyslany = JSON.parse(String(init?.body)) as { html?: string };
      return Response.json({ id: 'm-1' });
    }
    // Baza: brak odbić i wypisów.
    return Response.json([]);
  };
  const wynik = await sendInvoiceAcceptedEmail('klient@example.test', dane);
  if (!wynik.sent) throw new Error(`Mail nie poszedł: ${wynik.reason}`);

  const mail = InvoiceAccepted({ ...dane, appUrl: process.env.NEXT_PUBLIC_APP_URL ?? '' });
  const tekst = await render(mail, { plainText: true });
  const tekstZComponents = await renderZComponents(mail, { plainText: true });
  process.stdout.write(`SONDA_MAIL ${JSON.stringify({ html: wyslany.html, tekst, tekstZComponents })}\n`, () => process.exit(0));
}

main().catch((error: unknown) => {
  console.error('SONDA_BŁĄD', error);
  process.exit(1);
});
