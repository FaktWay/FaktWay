import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/admin/ksef/actions', () => ({ operatorRetryUpoAction: vi.fn() }));

import { UpoSection } from '@/app/admin/ksef/_components/upo-section';
import { UPO_IDENTITY_MISMATCH, UPO_MAX_DOWNLOAD_ATTEMPTS, UPO_PERMANENT_ERROR, UPO_RETRY_EXHAUSTED } from '@/lib/ksef/upo-limits';

/** Z-011: sekcja UPO na /admin/ksef/<id>. */
const BUTTON = 'Pobierz UPO ponownie</button>';
const render = (upo: Parameters<typeof UpoSection>[0]['upo']) =>
  renderToStaticMarkup(<UpoSection invoiceId="f-1" internalNumber="FV/1" upo={upo} lastAttempt="20.12.2026, 10:00:00" />);
const row = (patch: object = {}) => ({ status: 'failed', downloadAttempts: UPO_MAX_DOWNLOAD_ATTEMPTS, lastAttemptAt: null,
  lastError: `${UPO_RETRY_EXHAUSTED}: KSeF zwrócił HTTP 503`, ...patch });

describe('UpoSection', () => {
  it('po limicie: stan, błąd, co robi automat i przycisk', () => {
    const html = render(row());
    expect(html).toContain('prób pobrania: 10');
    expect(html).toContain('20.12.2026, 10:00:00');
    expect(html).toContain('KSeF zwrócił HTTP 503');
    expect(html).toContain('najwyżej raz na dobę');
    expect(html).toContain(BUTTON);
  });

  it('po błędzie trwałym mówi, że automat już nie próbuje, a przycisk jest', () => {
    const html = render(row({ lastError: `${UPO_PERMANENT_ERROR} KSEF_NUMBER_INVALID: 21405` }));
    expect(html).toContain('automat już nie próbuje');
    expect(html).toContain(BUTTON);
  });

  it('przed limitem: automat ponawia co godzinę, przycisk jest', () => {
    const html = render(row({ status: 'pending', downloadAttempts: 2, lastError: null }));
    expect(html).toContain('co godzinę');
    expect(html).toContain(BUTTON);
  });

  it.each([
    ['UPO pobrane', row({ status: 'downloaded', lastError: null }), 'już pobrane'],
    ['wpis niezgodny z fakturą', row({ lastError: UPO_IDENTITY_MISMATCH }), 'nie zgadza się z fakturą'],
    ['brak wpisu', null, 'nie ma jeszcze wpisu UPO'],
  ])('%s: powód zamiast przycisku', (_name, upo, reason) => {
    const html = render(upo);
    expect(html).toContain(reason);
    expect(html).not.toContain(BUTTON);
  });
});
