// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * Z-098: strona faktury mówi prawdę o UPO, którego nie udało się pobrać.
 * Stan `failed` ma wpis, który automat jeszcze ponawia, i wpis po błędzie
 * trwałym (lib/ksef/upo-limits.ts), więc tekst nie obiecuje ani czasu, ani
 * że coś się właśnie generuje.
 */

vi.mock('@/app/(dashboard)/invoices/[id]/upo-actions', () => ({
  getUpoPdfAction: vi.fn(),
  getUpoXmlAction: vi.fn(),
}));

import { UpoDownload } from '@/components/invoices/upo-download';

type Stan = Parameters<typeof UpoDownload>[0]['upoStatus'];

function ekran(upoStatus: Stan, ksefNumber: string | null = '1234567890-20261017-ABC') {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    <UpoDownload invoiceId="i-1" upoStatus={upoStatus} ksefNumber={ksefNumber} />,
  );
  return {
    tekst: (host.textContent ?? '').replace(/\s+/g, ' '),
    kolko: host.querySelector('.animate-spin') !== null,
    przyciski: [...host.querySelectorAll('button')].map((b) => b.textContent),
  };
}

describe('UPO na stronie faktury', () => {
  it('failed: faktura przyjęta, UPO jeszcze nie pobrano, bez kółka i bez podanego czasu', () => {
    const { tekst, kolko, przyciski } = ekran('failed');

    expect(tekst).toContain('Faktura jest przyjęta w KSeF');
    expect(tekst).toContain('nie udało się jeszcze pobrać');
    expect(tekst).toContain('Nie musisz nic robić');
    expect(tekst).toContain('pokaże się w tym miejscu');
    // Wyjście dla klienta także wtedy, gdy automat już nie ponawia (błąd trwały).
    expect(tekst).toContain('napisz do pomocy FaktWay');

    expect(tekst).not.toMatch(/w trakcie generowania/i);
    expect(tekst).not.toMatch(/\d|minut|godzin|wkrótce|za chwilę/i);
    expect(kolko).toBe(false);
    expect(przyciski).toEqual([]);
  });

  it('failed bez numeru KSeF: nic nie pokazuje, więc nie twierdzi, że faktura jest przyjęta', () => {
    expect(ekran('failed', null).tekst).toBe('');
  });

  it.each([['pending'], [null], [undefined]] as Stan[][])('%s: tekst i kółko jak dotąd', (stan) => {
    const { tekst, kolko, przyciski } = ekran(stan);

    expect(tekst).toBe(
      'UPO w trakcie generowania' +
        'KSeF generuje UPO asynchronicznie — to może potrwać 1–5 minut. Odśwież stronę.',
    );
    expect(kolko).toBe(true);
    expect(przyciski).toEqual([]);
  });

  it('downloaded: oba przyciski pobrania', () => {
    const { tekst, kolko, przyciski } = ekran('downloaded');

    expect(tekst).toContain('UPO dostępne');
    expect(przyciski).toEqual(['Pobierz UPO (PDF)', 'Pobierz XML']);
    expect(kolko).toBe(false);
  });
});
