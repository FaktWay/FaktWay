/**
 * Testy fundamentu lib/jobs/ (Etap 1 planu Etapu 7 — migracja na pg-boss).
 *
 * Krytyczne: parytet decyzji retry z Inngest (w tym schedule KSeF 30s→1h)
 * oraz alarm dryfu mapy eventów względem lib/jobs/events.ts.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  NonRetriableError as InngestNonRetriableError,
  RetryAfterError as InngestRetryAfterError,
} from '@/lib/jobs/errors';
import { describe, expect, it } from 'vitest';

import { parseDurationMs } from '@/lib/jobs/duration';
import { NonRetriableError, RetryAfterError } from '@/lib/jobs/errors';
import {
  allEventQueues,
  CRON_JOBS,
  EVENT_QUEUE_MAP,
  queuesForEvent,
} from '@/lib/jobs/queues';
import {
  ATTEMPT_KEY,
  decideRetry,
  defaultRetryDelayMs,
  readAttempt,
} from '@/lib/jobs/retry';
import { getKsefRetryDelay, KSEF_MAX_RETRIES } from '@/lib/jobs/retry-schedule';

describe('parseDurationMs', () => {
  it('parsuje jednostki z jobów Inngest', () => {
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('2m')).toBe(120_000);
    expect(parseDurationMs('1h')).toBe(3_600_000);
    expect(parseDurationMs('3d')).toBe(259_200_000);
    expect(parseDurationMs(1500)).toBe(1500);
  });

  it('odrzuca śmieci', () => {
    expect(() => parseDurationMs('abc')).toThrow();
    expect(() => parseDurationMs('30')).toThrow();
    expect(() => parseDurationMs(-1)).toThrow();
  });
});

describe('decideRetry — parytet z Inngest', () => {
  const policy = { maxRetries: 5, getDelayMs: defaultRetryDelayMs };

  it('NonRetriable → natychmiast exhausted (odpowiednik onFailure)', () => {
    const d = decideRetry(new NonRetriableError('walidacja'), 0, policy);
    expect(d).toEqual({ action: 'exhausted', reason: 'non-retriable' });
  });

  it('zwykły błąd → retry z default schedule i inkrementacją attempt', () => {
    const d = decideRetry(new Error('ECONNRESET'), 0, policy);
    expect(d).toEqual({ action: 'retry', delayMs: 10_000, nextAttempt: 1, nextWaits: 0 });
  });

  it('RetryAfter wygrywa z default schedule (jawne opóźnienie)', () => {
    const d = decideRetry(new RetryAfterError('KSeF 503', '2m'), 1, policy);
    expect(d).toEqual({ action: 'retry', delayMs: 120_000, nextAttempt: 2, nextWaits: 0 });
  });

  it('wyczerpanie prób: attempt >= maxRetries → exhausted', () => {
    const d = decideRetry(new Error('x'), 5, policy);
    expect(d).toEqual({ action: 'exhausted', reason: 'attempts-exhausted' });
  });

  it('PEŁNY schedule KSeF 30s→2m→5m→15m→1h przechodzi 1:1', () => {
    const ksefPolicy = {
      maxRetries: KSEF_MAX_RETRIES,
      getDelayMs: (a: number) => parseDurationMs(getKsefRetryDelay(a)),
    };
    const expected = [30_000, 120_000, 300_000, 900_000, 3_600_000];
    for (let attempt = 0; attempt < KSEF_MAX_RETRIES; attempt++) {
      const d = decideRetry(new Error('503'), attempt, ksefPolicy);
      expect(d).toEqual({
        action: 'retry',
        delayMs: expected[attempt],
        nextAttempt: attempt + 1,
        nextWaits: 0,
      });
    }
    // 6. wykonanie (attempt=5) → exhausted → ścieżka Offline24 w onExhausted.
    expect(decideRetry(new Error('503'), KSEF_MAX_RETRIES, ksefPolicy)).toEqual({
      action: 'exhausted',
      reason: 'attempts-exhausted',
    });
  });
});

describe('decideRetry — błędy KLAS INNGEST (runnery są współdzielone)', () => {
  const policy = { maxRetries: 5, getDelayMs: defaultRetryDelayMs };

  it('NonRetriableError z pakietu inngest → exhausted (regresja: E2E paczki C)', () => {
    // Realny błąd wykryty w E2E: job rzucał klasę Inngest, a worker ponawiał
    // go zamiast wywołać onExhausted (pasek postępu w UI wisiałby w nieskończoność).
    const err = new InngestNonRetriableError('Job nie istnieje');
    expect(decideRetry(err, 0, policy)).toEqual({
      action: 'exhausted',
      reason: 'non-retriable',
    });
  });

  it('RetryAfterError z pakietu inngest → honoruje jego opóźnienie (sekundy!)', () => {
    // KRYTYCZNE dla paczki D: cały schedule KSeF 30s→1h jedzie na tej klasie.
    const err = new InngestRetryAfterError('KSeF 503', '30s');
    expect(decideRetry(err, 0, policy)).toEqual({
      action: 'retry',
      delayMs: 30_000,
      nextAttempt: 1,
      nextWaits: 0,
    });
    expect(decideRetry(new InngestRetryAfterError('x', '1h'), 2, policy)).toEqual({
      action: 'retry',
      delayMs: 3_600_000,
      nextAttempt: 3,
      nextWaits: 0,
    });
  });

  it('RetryAfterError nie omija limitu prób', () => {
    const err = new InngestRetryAfterError('KSeF 503', '30s');
    expect(decideRetry(err, 5, policy)).toEqual({
      action: 'exhausted',
      reason: 'attempts-exhausted',
    });
  });
});

describe('readAttempt', () => {
  it('czyta licznik z danych joba, default 0', () => {
    expect(readAttempt({ [ATTEMPT_KEY]: 3, foo: 1 })).toBe(3);
    expect(readAttempt({ foo: 1 })).toBe(0);
    expect(readAttempt(null)).toBe(0);
  });
});

describe('EVENT_QUEUE_MAP — alarm dryfu względem lib/jobs/events.ts', () => {
  it('pokrywa DOKŁADNIE eventy zdefiniowane w lib/jobs/events.ts', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'lib/jobs/events.ts'),
      'utf8',
    );
    const inClient = new Set(
      [...src.matchAll(/'([a-z]+\/[a-z0-9.-]+)'/g)].map((m) => m[1]!),
    );
    const inMap = new Set(Object.keys(EVENT_QUEUE_MAP));

    const missingInMap = [...inClient].filter((e) => !inMap.has(e)).sort();
    const extraInMap = [...inMap].filter((e) => !inClient.has(e)).sort();

    expect(missingInMap, 'eventy w kliencie bez kolejki').toEqual([]);
    expect(extraInMap, 'kolejki bez eventu w kliencie').toEqual([]);
  });

  it('nazwy kolejek w bezpiecznym charsecie, bez duplikatów', () => {
    const queues = allEventQueues();
    for (const q of queues) expect(q).toMatch(/^[a-z0-9.-]+$/);
    expect(new Set(queues).size, 'duplikat nazwy kolejki').toBe(queues.length);
  });

  it('queuesForEvent rzuca na nieznanym evencie', () => {
    expect(() => queuesForEvent('foo/bar')).toThrow(/Nieznany event/);
  });

  it('fan-out: wynik wysyłki faktury trafia do CZTERECH kolejek (przyjęcie: webhook i dzwonek)', () => {
    // Parytet z Inngest: powiadomienie użytkownika ORAZ obsługa Offline24
    // słuchają tego samego eventu. Pominięcie jednej = cicho martwy job.
    // Krok 7.1, część 3 (00187): przyjęcie w KSeF to także zdarzenie webhooka
    // `invoice.ksef_accepted` dla programów klienta (bez zmian w wysyłce).
    // 2 → 4: dzwonek w aplikacji (krok 8.1 planu kompletnej aplikacji, część 2,
    // 00188) to osobny odbiorca tych samych zdarzeń; wysyłka bez zmian.
    expect(queuesForEvent('invoice/submit.succeeded')).toEqual([
      'invoice.submit.succeeded.notify',
      'invoice.submit.succeeded.offline-queue',
      'invoice.submit.succeeded.webhook',
      'invoice.submit.succeeded.bell',
    ]);
    expect(queuesForEvent('invoice/submit.failed')).toEqual([
      'invoice.submit.failed.notify',
      'invoice.submit.failed.offline-queue',
      'invoice.submit.failed.bell',
    ]);
  });

  it('fan-out: wpłata do faktury trafia do DWÓCH kolejek (push i dzwonek)', () => {
    // 1 → 2: wpis w dzwonku przy wpłacie (krok 8.1 planu kompletnej aplikacji,
    // część 3, 00197) to osobny odbiorca tego samego zdarzenia; push bez zmian.
    expect(queuesForEvent('invoice/payment.received')).toEqual([
      'invoice.payment.received',
      'invoice.payment.received.bell',
    ]);
  });
});

describe('CRON_JOBS', () => {
  it('29 cronów (stan 22 paź 2026), unikalne kolejki cron.*', () => {
    // 22 → 23: doszedł `cron.flo-tick`, puls agenta FLO (krok 13 planu).
    // 23 → 24: `cron.flo-shadow-settle`, rozstrzyganie trybu cichego (K3.2) —
    // raz w tygodniu, więc jeden przebieg na tydzień.
    // 24 → 25: `cron.ops-heartbeat`, ping zewnętrznego strażnika co minutę
    // (1 440 przebiegów na dobę — tyle samo co `cron.ksef-health-check`).
    // 25 → 24: wycofany `cron.refresh-materialized-views` — przeliczał co
    // godzinę widoki, których nikt nie czytał (AUD-118, 02.10.2026).
    // Ta liczba jest celowo wpisana na sztywno: cron dokłada się cicho,
    // a każdy nowy kosztuje przebiegi na produkcji. Zmiana tu ma być
    // 24 → 25: `cron.inbox-backfill` (K2, 03.10.2026) — co 15 min domyka
    // faktury ze skrzynki bez kosztu/XML; 96 lekkich przebiegów na dobę.
    // 25 → 27: cykl życia faktury (PR 4b, 03.10.2026) — `cron.ksef-lifecycle-reconcile`
    // co 15 min (I1, ponowienia transient, hamulec; 96 lekkich przebiegów na dobę)
    // i `cron.ksef-lifecycle-report` raz dziennie o 07:30.
    // 27 → 28: `cron.support-chat-retention` (15.10.2026) — polityka prywatności
    // obiecuje czat pomocy „do 24 miesięcy od ostatniej wiadomości”; raz na
    // dobę o 03:30 (1 przebieg; przy kadencji miesięcznej rozmowa żyłaby do
    // 25 miesięcy).
    // 28 → 29: cron.ksef-history-sync (decyzja Bartosza 22.10.2026) — 96 przebiegów
    // na dobę: wybór firm i fan-out automatycznej synchronizacji historii KSeF
    // (zastępuje Magiczny import); pobrania mają własny budżet i ustępują skrzynce.
    // 29 → 31: moduł księgowości (K5, 07.11.2026): `cron.ksiegowosc-miesiac`
    // (1-3. dnia miesiąca o 07:00, 3 przebiegi w miesiącu) i
    // `cron.ksiegowosc-terminy` (codziennie o 08:00, 1 przebieg na dobę);
    // oba pracują tylko dla firm w pilotażu, a idempotencję trzyma
    // `tax_notifications` (00169).
    // 31 → 32: `cron.webhooks-deliver` (krok 7.1, część 3, 00187) co minutę:
    // ponowienia dostaw webhooków (1 min, 5 min, 30 min, 2 h, 12 h). 1 440
    // przebiegów na dobę; przy wyłączonej fladze `publicApiEnabled` kończy
    // się na odczycie flagi z pamięci podręcznej, a przy włączonej to jedno
    // zapytanie o należne dostawy (indeks częściowy na `pending`).
    // 32 → 33: `cron.document-archive-cleanup` (11.11.2026, plan kompletnej
    // aplikacji, krok 6.4, część 2): raz na dobę o 04:30 (1 przebieg na dobę)
    // usuwa z magazynu pliki paczek archiwum po wygaśnięciu linku (00190).
    // 33 → 34: `cron.cleanup-invoice-form-drafts` (16.11.2026, plan kompletnej
    // aplikacji, krok 2.8, 00207): raz na dobę o 03:30 (1 lekki przebieg na dobę:
    // jedno DELETE) usuwa kopie robocze formularza faktury starsze niż 30 dni
    // (dane nabywcy, retencja także wtedy, gdy nikt nie wraca do formularza).
    // Ta liczba jest celowo wpisana na sztywno: cron dokłada się cicho,
    // a każdy nowy kosztuje przebiegi na produkcji. Zmiana tu ma być
    // świadoma, nie automatyczna.
    // +1: `cron.ksef-unsent-alarm` (B2b-2, 30.11.2026), 5 razy na godzinę — alarm
    // o fakturze, która nie poszła do KSeF (RP-TERM-05); 120 lekkich przebiegów na dobę.
    // 35 → 36: `cron.import-number-repair` (Z-108, 24.12.2026), raz na dobę o 05:20: dawne numery
    // faktur z importu; po poprawieniu wszystkich dwa zapytania na dobę.
    expect(CRON_JOBS.length).toBe(36);
    const queues = CRON_JOBS.map((c) => c.queue);
    expect(new Set(queues).size).toBe(queues.length);
    for (const c of CRON_JOBS) {
      expect(c.queue).toMatch(/^cron\.[a-z0-9-]+$/);
      expect(c.cron.trim().split(/\s+/).length).toBe(5);
    }
  });
});
