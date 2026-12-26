import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OPEN_DEADLINE_DAY, outagesFromMessages, type KsefOutage } from '@/lib/ksef/offline-awarie';
import { assertSendDeadline, loadKsefOutages, refreshKsefOutages } from '@/lib/ksef/offline-awarie-odczyt';
import {
  assertIssueDateSendable,
  regularIssueDateSendable,
  regularSendableIssueDateFrom,
  regularSendDeadlineDay,
} from '@/lib/ksef/special-issue-date';
import { unsentTexts } from '@/lib/ksef/unsent-invoice';

/**
 * B2b-3 (RP-TERM-05, art. 106nf ust. 4, 5 i 7, art. 106nha ustawy o VAT):
 * termin przesłania zwykłej faktury przy awarii KSeF ogłoszonej w Latarni.
 * Listopad 2026: 11.11 (środa) to święto. P_1 = piątek 13.11, termin zwykły 16.11.
 */

const store = vi.hoisted(() => new Map<string, unknown>());
const redis = vi.hoisted(() => ({ down: false }));
const sentry = vi.hoisted(() => vi.fn());
vi.mock('@sentry/nextjs', () => ({ captureMessage: sentry }));
vi.mock('@/lib/cache/redis', () => ({
  isRedisConfigured: () => true,
  getRedis: () => ({
    get: async (key: string) => {
      if (redis.down) throw new Error('Redis nie odpowiada');
      return store.get(key) ?? null;
    },
  }),
}));
vi.mock('@/lib/cache', () => ({
  cacheGet: async (key: string) => store.get(key) ?? null,
  cacheSet: async (key: string, value: unknown) => {
    store.set(key, value);
    return true;
  },
}));

const failure = (startDay: string, endDay: string | null, announcedDay = startDay): KsefOutage =>
  ({ kind: 'failure', startDay, endDay, announcedDay });
const total = (startDay: string, endDay: string | null): KsefOutage =>
  ({ kind: 'total', startDay, endDay, announcedDay: startDay });

const P1 = '2026-11-13';

describe('termin przesłania przy awarii', () => {
  it.each([
    ['bez awarii: następny dzień roboczy', [], '2026-11-16'],
    ['wystawiona w czasie awarii: 7 dni roboczych od jej końca', [failure('2026-11-12', '2026-11-13')], '2026-11-24'],
    ['awaria ogłoszona w ostatnim dniu terminu', [failure('2026-11-16', '2026-11-17')], '2026-11-26'],
    ['awaria ogłoszona po terminie nic nie zmienia', [failure('2026-11-17', '2026-11-18')], '2026-11-16'],
    ['awaria zakończona przed wystawieniem nic nie zmienia', [failure('2026-11-09', '2026-11-12')], '2026-11-16'],
    ['kolejna awaria w terminie liczy od swojego końca',
      [failure('2026-11-24', '2026-11-25'), failure('2026-11-16', '2026-11-17')], '2026-12-04'],
    ['kolejna awaria po przedłużonym terminie już nie',
      [failure('2026-11-16', '2026-11-17'), failure('2026-11-27', '2026-11-30')], '2026-11-26'],
    ['awaria trwa: daty jeszcze nie ma', [failure('2026-11-16', null)], OPEN_DEADLINE_DAY],
    // Data wystawienia nie ma godziny: dzień końca awarii liczymy jako czas awarii (pytanie do prawnika).
    ['wystawiona w dniu końca awarii', [failure('2026-11-12', '2026-11-13')], '2026-11-24'],
    ['awaria całkowita w terminie znosi przedłużenie',
      [failure('2026-11-16', '2026-11-17'), total('2026-11-19', '2026-11-20')], '2026-11-16'],
    ['awaria całkowita po terminie przedłużonym nie ma znaczenia',
      [failure('2026-11-16', '2026-11-17'), total('2026-12-07', '2026-12-08')], '2026-11-26'],
  ])('%s', (_label, outages, expected) => {
    expect(regularSendDeadlineDay(P1, outages)).toBe(expected);
  });

  it('wysyłka: ostatni dzień przechodzi, następny odmawia z datą i powodem', () => {
    const outages = [failure('2026-11-16', '2026-11-17')];
    expect(regularIssueDateSendable(P1, new Date('2026-11-26T22:59:59Z'), outages)).toBe(true);
    expect(() => assertIssueDateSendable('regular', P1, new Date('2026-11-26T23:00:01Z'), outages))
      .toThrow(/po awarii KSeF.*2026-11-26/);
  });

  it('dokument specjalny awaria nie dotyczy (00147)', () => {
    expect(() => assertIssueDateSendable('special', P1, new Date('2026-11-16T11:00:00Z'), [failure('2026-11-13', null)]))
      .toThrow(/ISSUE_DATE_PASSED/);
  });

  it('granica zapytania crona obejmuje każdą fakturę, którą wolno wysłać', () => {
    const outages = [failure('2026-11-16', '2026-11-17'), failure('2026-11-24', '2026-11-25')];
    for (let now = Date.parse('2026-11-13T11:00:00Z'); now < Date.parse('2026-12-15T11:00:00Z'); now += 86_400_000) {
      const from = regularSendableIssueDateFrom(new Date(now), outages);
      for (let d = Date.parse('2026-11-01T00:00:00Z'); d <= now; d += 86_400_000) {
        const issueDate = new Date(d).toISOString().slice(0, 10);
        if (regularIssueDateSendable(issueDate, new Date(now), outages)) expect(issueDate >= from).toBe(true);
      }
    }
    // Gdy żadna awaria już nie przedłuża, granica wraca do zwykłej.
    expect(regularSendableIssueDateFrom(new Date('2026-12-15T11:00:00Z'), outages)).toBe('2026-12-14');
  });

  it('wygasła, niepołączona awaria nie cofa granicy crona', () => {
    const outages = [failure('2026-10-05', '2026-10-06'), failure('2026-11-16', '2026-11-17')];
    expect(regularSendableIssueDateFrom(new Date('2026-11-20T11:00:00Z'), outages)).toBe('2026-11-13');
  });

  it('tekst alarmu przy trwającej awarii nie pokazuje sztucznej daty', () => {
    const texts = unsentTexts('auto', 'FV/1', OPEN_DEADLINE_DAY);
    expect(texts.deadlineNote).toContain('7 dni roboczych');
    expect(texts.deadlineNote).not.toContain('9999');
  });
});

const message = (extra: Record<string, unknown>) => ({
  id: 'K/2026/AWR/01', category: 'FAILURE', type: 'FAILURE_START', eventId: 1002, version: 1,
  start: '2026-11-16T09:00:00+00:00', published: '2026-11-16T09:05:00+00:00', ...extra,
});

describe('komunikaty Latarni', () => {
  it('początek bez końca = awaria trwa; dni w czasie polskim', () => {
    expect(outagesFromMessages([message({ start: '2026-11-15T23:30:00+00:00' })])).toEqual([
      failure('2026-11-16', null, '2026-11-16'),
    ]);
  });

  it('koniec z powiązanego FAILURE_END, nowsza wersja wygrywa, niedostępność pominięta', () => {
    const end = message({ id: 'K/2026/AWR/02', type: 'FAILURE_END', end: '2026-11-17T12:00:00+00:00' });
    const older = message({ version: 0, start: '2026-11-10T09:00:00+00:00' });
    const maintenance = message({ id: 'K/2026/NI/01', category: 'MAINTENANCE', type: 'MAINTENANCE_ANNOUNCEMENT' });
    expect(outagesFromMessages([message({}), older, end, maintenance])).toEqual([
      failure('2026-11-16', '2026-11-17'),
    ]);
  });

  it('niepowiązany koniec zamyka otwartą awarię; koniec bez daty nie tworzy awarii bez końca', () => {
    const unlinked = message({ id: 'K/9', type: 'FAILURE_END', eventId: 7, start: '2026-11-17T12:00:00+00:00', end: '2026-11-17T12:00:00+00:00' });
    expect(outagesFromMessages([message({}), unlinked])).toContainEqual(failure('2026-11-16', '2026-11-17'));
    expect(outagesFromMessages([message({}), unlinked])!.every((o) => o.endDay !== null)).toBe(true);
    expect(outagesFromMessages([message({ id: 'K/9', type: 'FAILURE_END', end: null })])).toEqual([]);
  });

  it('awaria całkowita: ogłoszenie nie później niż jej początek, a cudzy koniec jej nie skraca', () => {
    const category = 'TOTAL_FAILURE';
    const updated = message({ category, version: 2, end: '2026-11-20T12:00:00+00:00', published: '2026-11-20T12:05:00+00:00' });
    expect(outagesFromMessages([updated])).toEqual([{ ...total('2026-11-16', '2026-11-20') }]);
    const otherEnd = message({ id: 'K/9', category, type: 'FAILURE_END', eventId: 7, start: '2026-11-17T08:00:00+00:00', end: '2026-11-17T12:00:00+00:00' });
    expect(outagesFromMessages([message({ category }), otherEnd])).toContainEqual(total('2026-11-16', null));
  });

  it('koniec powiązany identyfikatorem zdarzenia także po zmianie kategorii', () => {
    const end = message({ id: 'K/9', category: 'TOTAL_FAILURE', type: 'FAILURE_END', start: '2026-11-17T08:00:00+00:00', end: '2026-11-17T12:00:00+00:00' });
    // Zwykła awaria podniesiona do całkowitej: przedłużenia nie ma (art. 106nf ust. 7).
    expect(outagesFromMessages([message({}), end])).toEqual([total('2026-11-16', '2026-11-17')]);
  });

  it('nieczytelna data ogłoszenia = nie znamy obrazu', () => {
    expect(outagesFromMessages([message({ published: '2026-11-16T09:05:00' })])).toBeNull();
  });

  it('znacznik czasu bez strefy = nie znamy dnia', () => {
    expect(outagesFromMessages([message({ end: '2026-11-17T23:30:00' })])).toBeNull();
  });

  it('komunikat o awarii bez czytelnego początku = nie znamy obrazu', () => {
    expect(outagesFromMessages([message({ start: null })])).toBeNull();
  });
});

describe('odczyt i zapis', () => {
  const respond = (body: unknown, ok = true) =>
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => body })));

  beforeEach(() => {
    store.clear();
    redis.down = false;
    sentry.mockClear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('zapisany odczyt przeżywa brak odpowiedzi Latarni; otwarta awaria wygasa po dobie', async () => {
    const now = new Date('2026-11-18T10:00:00Z');
    respond([message({}), message({ id: 'K/2', eventId: 5, start: '2026-11-17T09:00:00+00:00', end: '2026-11-17T12:00:00+00:00' })]);
    await refreshKsefOutages('production', now);
    respond(null, false);
    await refreshKsefOutages('production', new Date('2026-11-18T11:00:00Z'));

    expect(await loadKsefOutages('production', now)).toHaveLength(2);
    const later = await loadKsefOutages('production', new Date('2026-11-19T10:00:01Z'));
    expect(later).toEqual([failure('2026-11-17', '2026-11-17', '2026-11-16')]);
  });

  it('odpowiedź o nieznanym kształcie daje sygnał operatorowi, brak odpowiedzi nie', async () => {
    respond(null, false);
    await refreshKsefOutages('production');
    expect(sentry).not.toHaveBeenCalled();
    respond([{ id: 1 }]);
    await refreshKsefOutages('production');
    expect(sentry).toHaveBeenCalledTimes(1);
  });

  it('przed wysyłką: błąd Redisa po zwykłym terminie to ponowienie, nie ostateczna odmowa', async () => {
    redis.down = true;
    const late = new Date('2026-11-18T10:00:00Z');
    await expect(assertSendDeadline('regular', P1, 'production', late)).rejects.toThrow('Redis nie odpowiada');
    // W zwykłym terminie Redis nie jest potrzebny.
    await expect(assertSendDeadline('regular', P1, 'production', new Date('2026-11-16T10:00:00Z'))).resolves.toBeUndefined();
    redis.down = false;
    await expect(assertSendDeadline('regular', P1, 'production', late)).rejects.toThrow('ISSUE_DATE_PASSED');
    store.set('ksef:latarnia:outages:production', { fetchedAt: late.toISOString(), outages: [failure('2026-11-16', '2026-11-17')] });
    await expect(assertSendDeadline('regular', P1, 'production', late)).resolves.toBeUndefined();
  });

  const late = new Date('2026-11-18T10:00:00Z');
  const retryable = async (now: Date) => {
    const error = await assertSendDeadline('regular', P1, 'production', now).then(() => null, (e: Error) => e);
    expect(error).not.toBeNull();
    expect(error!.message).not.toContain('ISSUE_DATE_PASSED');
  };

  it('nieczytelna odpowiedź: stare dane nie przedłużają, a wysyłka się ponawia zamiast ostatecznej odmowy', async () => {
    respond([message({})]);
    await refreshKsefOutages('production', late);
    expect(await loadKsefOutages('production', late)).toHaveLength(1);
    respond([{ id: 1 }]);
    await refreshKsefOutages('production', late);
    expect(await loadKsefOutages('production', late)).toEqual([]);
    await retryable(late);
    // Następny czytelny odczyt przywraca terminy.
    respond([message({})]);
    await refreshKsefOutages('production', late);
    await expect(assertSendDeadline('regular', P1, 'production', late)).resolves.toBeUndefined();
  });

  it('stary odczyt z otwartą awarią całkowitą nie przywraca przedłużenia', async () => {
    store.set('ksef:latarnia:outages:production', {
      fetchedAt: late.toISOString(),
      outages: [failure('2026-11-16', '2026-11-17'), total('2026-11-18', null)],
    });
    const dayLater = new Date(late.getTime() + 86_400_001);
    expect(await loadKsefOutages('production', dayLater)).toEqual([]);
    await retryable(dayLater);
  });

  it('bez odczytu i poza produkcją nie ma żadnej awarii', async () => {
    respond([message({})]);
    expect(await loadKsefOutages('production')).toEqual([]);
    await refreshKsefOutages('test');
    expect(fetch).not.toHaveBeenCalled();
    expect(await loadKsefOutages('test')).toEqual([]);
    expect(await loadKsefOutages(null)).toEqual([]);
  });
});
