import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/app/actions/exports', () => ({ triggerCoPilotNowAction: vi.fn(), updateAccountantSettingsAction: vi.fn() }));

import { CoPilotSettingsForm, type ExportJobPreviewRow } from '@/components/exports/co-pilot-settings-form';

/**
 * Z-140: „Ostatnie paczki” w ustawieniach. Do 25.12.2026 nieudany eksport miał
 * samo „Błąd”, a gotowy, którego nikt nie dostał, napis „Wysłane”.
 */

const wiersz = (o: Partial<ExportJobPreviewRow>): string =>
  renderToStaticMarkup(
    <CoPilotSettingsForm
      initialSettings={null}
      recentJobs={[{
        id: 'job-1', format: 'kpir_excel', status: 'completed', period_start: '2026-12-01', period_end: '2026-12-31',
        created_at: '2027-01-05T07:00:00Z', invoices_count: 0, emailed_at: null, error_message: null,
        export_files: [{ id: 'plik-1' }],
        ...o,
      }]}
    />,
  );

describe('Co-Pilot: historia paczek (Z-140)', () => {
  it('nieudany eksport ma powód z error_message', () => {
    const html = wiersz({ status: 'failed', error_message: 'Samochód z innego kraju UE: koszt RE-2026/77', export_files: [] });
    expect(html).toContain('Błąd');
    expect(html).toContain('Samochód z innego kraju UE: koszt RE-2026/77');
    expect(html).not.toContain('Wysłane');
  });

  it('gotowy i niewysłany: „Gotowe” bez potwierdzenia wysyłki, nie „Wysłane”', () => {
    const html = wiersz({});
    expect(html).toContain('Gotowe');
    expect(html).toContain('brak potwierdzenia wysyłki');
    expect(html).not.toContain('Wysłane');
  });

  it('gotowy bez pliku: „Pusty”, nie „Wysłane”', () => {
    const html = wiersz({ export_files: [] });
    expect(html).toContain('Pusty');
    expect(html).toContain('nie ma dokumentów do tego pliku');
    expect(html).not.toContain('Wysłane');
    expect(html).not.toContain('brak potwierdzenia wysyłki');
  });

  it('wysłany: „Wysłane” z datą, bez starego powodu', () => {
    const html = wiersz({ emailed_at: '2027-01-05T07:05:00Z', error_message: 'stary błąd' });
    expect(html).toContain('Wysłane');
    expect(html).toContain('wysłano');
    expect(html).not.toContain('stary błąd');
  });
});
