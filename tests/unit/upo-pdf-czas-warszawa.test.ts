import PDFDocument from 'pdfkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { generateUpoPdf, type UpoPdfData } from '@/lib/ksef/upo-pdf-generator';

/**
 * UPO-01 (nocny zespół, 02.12.2026): PDF UPO drukował „Data i czas akceptacji”
 * i stopkę „Wygenerowano” w strefie procesu. Kontener produkcyjny ma TZ=UTC,
 * więc godzina przyjęcia faktury w KSeF wychodziła o 1 h (zimą) albo 2 h
 * (latem) wcześniejsza niż w Polsce, a od północy do 01:00 (latem do 02:00)
 * z datą poprzedniego dnia. Zasada RP-MIES-01 i niezmiennik NZ-WSP-06: dzień
 * i godzina w strefie Europe/Warsaw, wynik nie zależy od strefy serwera.
 *
 * Prawdziwy generator i prawdziwy pdfkit; podsłuch tylko na `text`, żeby
 * przeczytać, co trafia na stronę (wzór: tests/unit/pdf-stopka-adres.test.ts).
 */

const STREFY_SERWERA = ['UTC', 'Europe/Warsaw', 'America/Los_Angeles', 'Pacific/Kiritimati'] as const;

function dane(zmiany: Partial<UpoPdfData> = {}): UpoPdfData {
  return {
    ksefNumber: '1234567890-20260105-0A1B2C3D4E5F-AB',
    invoiceNumber: 'FV 1/01/2026',
    issueDate: '2026-01-05',
    sellerName: 'Firma Testowa',
    sellerNip: '1234567890',
    buyerName: 'Nabywca Testowy',
    buyerNip: '1234567890',
    grossAmount: 123,
    acceptanceTimestamp: '2026-01-05T23:30:00Z',
    upoXmlHash: 'a'.repeat(64),
    ...zmiany,
  };
}

/**
 * Strefa procesu dla przypadku. Działa w osobnym procesie (`pool: 'forks'`);
 * w wątku przypisanie `TZ` nie zmienia strefy i test zzieleniałby po cichu
 * na starym kodzie, więc sprawdzamy, że zmiana weszła.
 */
function serwerWStrefie(strefa: string): void {
  process.env.TZ = strefa;
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(strefa);
}

/** Teksty narysowane na stronie PDF, po kolei. */
async function teksty(zmiany: Partial<UpoPdfData> = {}): Promise<string[]> {
  const text = vi.spyOn(PDFDocument.prototype, 'text');
  await generateUpoPdf(dane(zmiany));
  return text.mock.calls.map((c) => String(c[0]));
}

let poprzedniaStrefa: string | undefined;

beforeEach(() => {
  poprzedniaStrefa = process.env.TZ;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (poprzedniaStrefa === undefined) delete process.env.TZ;
  else process.env.TZ = poprzedniaStrefa;
});

describe('UPO-01: PDF UPO drukuje „Data i czas akceptacji” i stopkę w czasie polskim', () => {
  it.each(STREFY_SERWERA)('zimą 23:30 UTC to 00:30 następnego dnia w Polsce (serwer %s)', async (strefa) => {
    serwerWStrefie(strefa);
    const t = await teksty({ acceptanceTimestamp: '2026-01-05T23:30:00Z' });
    expect(t).toContain('06.01.2026, 00:30:00');
    expect(t).not.toContain('05.01.2026, 23:30:00');
  });

  it.each(STREFY_SERWERA)('latem 22:15 UTC to 00:15 następnego dnia w Polsce (serwer %s)', async (strefa) => {
    serwerWStrefie(strefa);
    const t = await teksty({ acceptanceTimestamp: '2026-07-14T22:15:00Z' });
    expect(t).toContain('15.07.2026, 00:15:00');
  });

  it('w środku dnia godzina też jest polska, nie godzina serwera w UTC', async () => {
    serwerWStrefie('UTC');
    const t = await teksty({ acceptanceTimestamp: '2026-11-02T10:00:00Z' });
    expect(t).toContain('02.11.2026, 11:00:00');
    expect(t).not.toContain('02.11.2026, 10:00:00');
  });

  it('noc zmiany czasu na letni: 01:00 UTC to 03:00 w Polsce (serwer UTC)', async () => {
    serwerWStrefie('UTC');
    const t = await teksty({ acceptanceTimestamp: '2026-03-29T01:00:00Z' });
    expect(t).toContain('29.03.2026, 03:00:00');
  });

  it('stopka „Wygenerowano” podaje czas polski (serwer UTC, noc zmiany miesiąca)', async () => {
    serwerWStrefie('UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-31T22:45:00Z'));
    const stopka = (await teksty()).find((x) => x.startsWith('Wygenerowano:'));
    expect(stopka).toContain('1.04.2026, 00:45');
    expect(stopka).not.toContain('31.03.2026');
  });
});

describe('UPO-01: data wystawienia to dzień z kalendarza na każdym serwerze', () => {
  it.each(STREFY_SERWERA)('2026-01-05 zostaje 5 stycznia (serwer %s)', async (strefa) => {
    serwerWStrefie(strefa);
    const t = await teksty({ issueDate: '2026-01-05' });
    expect(t).toContain('5.01.2026');
    expect(t).not.toContain('4.01.2026');
  });
});
