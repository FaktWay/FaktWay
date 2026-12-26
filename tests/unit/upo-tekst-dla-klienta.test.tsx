// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

const NUMER = '1234567890-20261017-ABC';
/** Strona zbudowana 5 minut po przyjęciu, faktura wysłana z FaktWay. */
const SWIEZA = { upoExpected: true, acceptedAt: '2026-12-26T10:00:00.000Z', renderedAt: '2026-12-26T10:05:00.000Z' };
type Czas = { upoExpected: boolean | null; acceptedAt: string | null; renderedAt: string };

function ekran(upoStatus: Stan, ksefNumber: string | null = NUMER, czas: Partial<Czas> = {}) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    <UpoDownload invoiceId="i-1" upoStatus={upoStatus} ksefNumber={ksefNumber} {...SWIEZA} {...czas} />,
  );
  return odczyt(host);
}

function odczyt(host: HTMLElement) {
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

  it.each([['pending'], [null], [undefined]] as Stan[][])('%s, faktura z FaktWay w pierwszej godzinie: tekst i kółko jak dotąd', (stan) => {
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

describe('Z-163: UPO, które nie przyjdzie, i UPO, które się spóźnia', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  afterEach(() => { vi.useRealTimers(); });
  const ZDANIE = 'UPO ma program, z którego wysłano tę fakturę.';

  it.each([['pending'], ['failed'], [null], [undefined]] as Stan[][])(
    'z historii KSeF bez naszej wysyłki (%s): samo zdanie, bez kółka', (stan) => {
      for (const renderedAt of [SWIEZA.renderedAt, '2027-03-01T10:00:00.000Z']) {
        expect(ekran(stan, NUMER, { upoExpected: false, renderedAt })).toEqual({ tekst: ZDANIE, kolko: false, przyciski: [] });
      }
    });

  it('pobrane UPO ma przyciski, także gdy odczyt wysyłki się nie udał', () => {
    for (const upoExpected of [true, false, null]) {
      expect(ekran('downloaded', NUMER, { upoExpected }).przyciski).toEqual(['Pobierz UPO (PDF)', 'Pobierz XML']);
    }
  });

  it('nieudany odczyt: ani „w trakcie generowania”, ani „ma program, z którego wysłano”', () => {
    for (const stan of [null, 'failed'] as Stan[]) {
      const { tekst, kolko } = ekran(stan, NUMER, { upoExpected: null });
      expect(tekst).toBe('Nie udało się sprawdzić, czy jest UPO tej faktury. Odśwież stronę.');
      expect(kolko).toBe(false);
    }
  });

  it.each([
    ['59 minut po przyjęciu', '2026-12-26T10:59:00.000Z', true],
    ['równo godzinę po przyjęciu', '2026-12-26T11:00:00.000Z', false],
    ['następnego dnia', '2026-12-27T10:00:00.000Z', false],
  ])('wysłana z FaktWay, %s', (_nazwa, renderedAt, kolko) => {
    for (const stan of ['pending', null] as Stan[]) {
      const widok = ekran(stan, NUMER, { renderedAt });
      expect(widok.kolko).toBe(kolko);
      expect(widok.tekst).toContain(kolko ? '1–5 minut' : 'UPO nie udało się jeszcze pobrać');
      if (!kolko) expect(widok.tekst).not.toContain('1–5 minut');
    }
  });

  it('bez żadnej daty: nie obiecuje 1–5 minut', () => {
    expect(ekran(null, NUMER, { acceptedAt: null })).toMatchObject({ kolko: false });
  });

  it('strona otwarta od pierwszych minut: po godzinie od przyjęcia kółko znika samo', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SWIEZA.renderedAt));
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<UpoDownload invoiceId="i-1" upoStatus="pending" ksefNumber={NUMER} {...SWIEZA} />));
    act(() => { vi.advanceTimersByTime(54 * 60_000); });
    expect(odczyt(host).kolko).toBe(true);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(odczyt(host).kolko).toBe(false);
    expect(odczyt(host).tekst).toContain('UPO nie udało się jeszcze pobrać');
    act(() => root.unmount());
  });

  it('strona z pamięci przeglądarki, otwarta ponownie po godzinie: kółko znika od razu', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T14:00:00.000Z'));
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() => root.render(<UpoDownload invoiceId="i-1" upoStatus="pending" ksefNumber={NUMER} {...SWIEZA} />));
    act(() => { vi.advanceTimersByTime(1); });
    expect(odczyt(host).kolko).toBe(false);
    act(() => root.unmount());
  });
});
