import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * LIM-05, punkt 1 „Ryzyk, które zostają” z #1049: zapis błędu odczytu bez
 * treści dokumentu.
 *
 * `error` z silnika OCR to dokładnie to, co job zapisuje w
 * `ocr_jobs.error_message`. Odpowiedź modelu to odczyt dokumentu (sprzedawca,
 * adres, NIP, kwoty, przy JDG imię i nazwisko), więc nie może trafić do zapisu
 * nawet we fragmencie. Prawdziwy silnik i prawdziwy klient SDK, atrapa tylko
 * dla `fetch`. Dane są fikcyjne.
 */

const sdk = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('@/lib/anthropic/client', () => ({
  OCR_MODEL: 'claude-test',
  getAnthropic: () => sdk.client,
}));

import { extractInvoiceFromImage } from '@/lib/ocr/engine';

/** „%PDF-1.4\n”: silnik wysyła PDF bez przygotowania obrazu. */
const PDF = 'JVBERi0xLjQK';

/** Kawałki odczytu, których w zapisie błędu nie może być. */
const DANE_DOKUMENTU = ['Kowalski', 'Zmyślona', '1234567890', 'FV/77', '4321', 'seller_'];

const ODCZYT = {
  seller_name: 'Jan Kowalski Usługi',
  seller_nip: '1234567890',
  seller_address: 'ul. Zmyślona 7, 00-001 Warszawa',
  document_number: 'FV/77/2026',
  document_type: 'invoice',
  issue_date: '2026-11-20',
  net_amount: 4321,
  vat_amount: 993.83,
  gross_amount: 5314.83,
  vat_rate: '23',
  line_items: null,
  ocr_confidence: 0.9,
  notes: null,
};

function podstawOdpowiedz(body: string): void {
  sdk.client = new Anthropic({
    apiKey: 'syntetyczny-klucz',
    maxRetries: 0,
    fetch: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
}

function podstawTekstModelu(text: string, stopReason = 'end_turn'): void {
  podstawOdpowiedz(
    JSON.stringify({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'text', text }],
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  );
}

async function zapisSilnika(): Promise<string> {
  const wynik = await extractInvoiceFromImage(PDF, 'application/pdf');
  expect(wynik.success).toBe(false);
  return wynik.error ?? '';
}

function bezDanychDokumentu(zapis: string): void {
  for (const dana of DANE_DOKUMENTU) expect(zapis).not.toContain(dana);
}

beforeEach(() => {
  vi.stubEnv('E2E_MOCK_ANTHROPIC', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('zapis błędu odczytu nie niesie danych dokumentu', () => {
  it.each([
    ['proza zamiast JSON-a', `Sprzedawcą jest Jan Kowalski, ul. Zmyślona 7, NIP 1234567890, FV/77/2026, netto 4321 zł.`, 'end_turn'],
    ['JSON ucięty na limicie tokenów', JSON.stringify(ODCZYT).slice(0, 180), 'max_tokens'],
    ['tekst przed JSON-em', `Oto odczyt: ${JSON.stringify(ODCZYT)}`, 'end_turn'],
  ])('%s: przedrostek, długość i powód zatrzymania', async (_opis, tekst, powod) => {
    podstawTekstModelu(tekst, powod);

    const zapis = await zapisSilnika();

    bezDanychDokumentu(zapis);
    expect(zapis).toBe(`Claude zwrócił nieprawidłowy JSON (znaków: ${tekst.length}, stop_reason: ${powod})`);
  });

  it('uszkodzona odpowiedź API: komunikat parsera nie cytuje jej treści', async () => {
    // SDK parsuje ciało odpowiedzi, a `SyntaxError` z V8 cytuje fragment wokół błędu.
    podstawOdpowiedz('{"content":[{"type":"text","text":Jan Kowalski 1234567890');

    const zapis = await zapisSilnika();

    bezDanychDokumentu(zapis);
    expect(zapis).toBe('Odpowiedź API nie jest poprawnym JSON-em');
  });

  it('walidacja schematu: nazwy pól i komunikaty bez odczytanych wartości', async () => {
    podstawTekstModelu(
      JSON.stringify({
        ...ODCZYT,
        seller_name: ['Jan Kowalski'],
        seller_nip: 'PL 1234567890',
        document_number: 4321,
        document_type: 'FV/77/2026',
        issue_date: 'Zmyślona 7',
        currency: 'Kowalski',
        net_amount: '4321 zł',
        vat_rate: 'Kowalski',
        line_items: [{ name: 4321, quantity: 'Kowalski', unit_price: null, gross: null }],
        // Nieznany klucz od modelu: nie może wejść do ścieżki błędu.
        'Kowalski 1234567890': 'Zmyślona',
      }),
    );

    const zapis = await zapisSilnika();

    expect(zapis).toMatch(/^Schema validation: /);
    expect(zapis).toContain('line_items.0.name: ');
    // Nazwy pól schematu zostają (operator widzi, które pole padło); wartości nie.
    bezDanychDokumentu(zapis.replaceAll('seller_', ''));
  });
});
