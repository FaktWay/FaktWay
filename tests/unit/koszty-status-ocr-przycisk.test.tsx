// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * E16: przycisk „Dodaj wydatek” po wgraniu zdjęcia odpytuje stan odczytu.
 * Chwilowy błąd (odpowiedź `retryable: true` albo odrzucona obietnica akcji)
 * nie może kończyć czekania porażką — klient wgrałby zdjęcie drugi raz
 * i powstałby drugi wydatek. Pytania nie nakładają się: wolna odpowiedź nie
 * daje podwójnego toastu ani przejścia.
 *
 * Plan skalowania, sesja 11 (REQ-08, CAC-10) — świadoma zmiana oczekiwań:
 * zamiast co 2 s przez całą minutę (31 pytań) pytamy od razu, potem po 2 s,
 * 3 s, 4,5 s, 6,75 s i co 10 s, a ostatnie pytanie 2 s przed limitem, jak
 * dawniej (10 pytań do 58 s). Limit 60 s bez zmian.
 *
 * Gdy odświeżenie nie przeładuje karty (dwa buildy naraz), po 30 s pytamy
 * znowu, najwyżej trzy razy, a potem odsyłamy do listy wydatków: przycisk
 * nigdy nie zostaje zablokowany na stałe.
 *
 * Nowe wdrożenie i bramka logowania w trakcie czekania: odrzucenie akcji nie
 * może po cichu dociągnąć do komunikatu o czasie, bo odczyt mógł już utworzyć
 * wydatek. Akcja nieznana serwerowi (inny build) kończy pytania jednym
 * `router.refresh()`, trzy inne odrzucenia z rzędu dają jedno odświeżenie,
 * brak sieci (`TypeError`) nic. Wzorzec z `hooks/use-status-poll.ts`.
 *
 * Przeładowanie strony w trakcie czekania (ograniczenie z #845): identyfikator
 * zadania odczytu zostaje w karcie przeglądarki (`sessionStorage`), więc nowy
 * przycisk wraca do „Rozpoznaję...” zamiast pozwolić wgrać to samo zdjęcie
 * drugi raz (drugi wydatek).
 */

type StatusResult = Awaited<
  ReturnType<typeof import('@/app/actions/expenses').getOcrJobStatusAction>
>;

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  upload: vi.fn(),
  router: { push: vi.fn(), refresh: vi.fn() },
  toast: { success: vi.fn(), error: vi.fn() },
}));

// Stały obiekt routera, jak w Next — efekt odpytywania zależy od `router`.
// `unstable_isUnrecognizedActionError` prawdziwy: rozpoznaje akcję nieznaną serwerowi po nowym wdrożeniu.
vi.mock('next/navigation', async () => ({
  useRouter: () => mocks.router,
  unstable_isUnrecognizedActionError: (await import('next/dist/client/components/unrecognized-action-error'))
    .unstable_isUnrecognizedActionError,
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('@/app/actions/expenses', () => ({
  getOcrJobStatusAction: mocks.getStatus,
}));
// Wgranie: trasa `/api/uploads/expense` (plan skalowania, sesja 31).
vi.mock('@/lib/uploads/client', () => ({ postExpenseUpload: mocks.upload }));

import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';

import { CaptureButton } from '@/components/expenses/capture-button';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const EXPENSE_ID = '22222222-2222-4222-8222-222222222222';

const RETRYABLE: StatusResult = {
  success: false,
  retryable: true,
  error: 'Nie mogę teraz sprawdzić stanu odczytu',
};
const MISSING: StatusResult = { success: false, retryable: false, error: 'Job nie istnieje' };

function job(status: 'pending' | 'processing' | 'completed' | 'failed', expenseId: string | null = null) {
  return {
    success: true,
    job: { id: JOB_ID, status, error_message: null, expense_id: expenseId, extracted_data: null },
  } as StatusResult;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

beforeEach(() => {
  // `reset`, nie `clear`: kolejka `mockResolvedValueOnce` niezużyta w jednym
  // teście (np. gdy test pada w połowie) nie może przeciec do następnego.
  vi.resetAllMocks();
  vi.useFakeTimers();
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  mocks.upload.mockResolvedValue({ success: true, ocrJobId: JOB_ID });
  // Zadanie z jednego testu nie może wznowić się w następnym.
  window.sessionStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  process.off('unhandledRejection', onUnhandled);
});

/** Renderuje przycisk i wgrywa zdjęcie — po tym trwa odpytywanie. */
async function renderAndUpload(parametrPowrotu?: string) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<CaptureButton parametrPowrotu={parametrPowrotu} />);
  });

  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(['x'], 'paragon.jpg', { type: 'image/jpeg' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Akcja wgrania odpowiada asynchronicznie; potem efekt odpytywania
  // pyta od razu (bez czekania na pierwszy takt).
  await act(async () => {});
  expect(mocks.upload).toHaveBeenCalledOnce();
  return host;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function buttonText() {
  return host!.querySelector('button')!.textContent;
}

describe('CaptureButton — odpytywanie stanu odczytu (E16)', () => {
  it('zdjęcie dodane z miesiąca klienta: rozpoznany koszt ma powrót do tego miesiąca', async () => {
    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    await renderAndUpload('miesiac=2026-11');
    expect(mocks.router.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${EXPENSE_ID}?miesiac=2026-11`);
  });

  it('retryable → pending → completed: przejście do wydatku, bez toastu błędu', async () => {
    mocks.getStatus
      .mockResolvedValueOnce(RETRYABLE)
      .mockResolvedValueOnce(job('pending'))
      .mockResolvedValueOnce(job('completed', EXPENSE_ID));

    await renderAndUpload();
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    expect(mocks.getStatus).toHaveBeenLastCalledWith(JOB_ID);
    expect(buttonText()).toContain('Rozpoznaję');
    expect(mocks.toast.error).not.toHaveBeenCalled();

    await advance(2000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    expect(buttonText()).toContain('Rozpoznaję');

    // Drugi odstęp to 3 s (sesja 11; dawniej znów 2 s).
    await advance(2999);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(mocks.getStatus).toHaveBeenCalledTimes(3);
    expect(mocks.router.push).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
    expect(mocks.toast.success).toHaveBeenCalledOnce();

    // Po sukcesie koniec: ani kolejnych pytań, ani toastu o przekroczeniu czasu.
    await advance(70_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(3);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('retryable: false → jeden toast z błędem i koniec odpytywania', async () => {
    mocks.getStatus.mockResolvedValue(MISSING);

    await renderAndUpload();
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith('Job nie istnieje');
    expect(buttonText()).toContain('Dodaj wydatek');

    await advance(70_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it('odrzucona obietnica akcji → kolejne pytanie po 2 s, bez unhandled rejection', async () => {
    mocks.getStatus
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(job('completed', EXPENSE_ID));

    await renderAndUpload();
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Rozpoznaję');

    await advance(1999);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    expect(mocks.router.push).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
    expect(mocks.toast.error).not.toHaveBeenCalled();

    // Node zgłasza nieobsłużone odrzucenie po opróżnieniu kolejki mikrozadań —
    // dajemy mu prawdziwy takt pętli zdarzeń.
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
  });

  it('nowe wdrożenie w trakcie czekania (akcja nieznana serwerowi) → jedno router.refresh(), przez 30 s bez pytań i bez komunikatu o czasie', async () => {
    mocks.getStatus
      .mockResolvedValueOnce(job('processing'))
      .mockResolvedValueOnce(job('processing'))
      .mockRejectedValue(new UnrecognizedActionError('Server Action "00ab" was not found on the server.'));

    await renderAndUpload();
    await advance(2000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    expect(mocks.router.refresh).not.toHaveBeenCalled();

    // Pytanie po 5 s trafia już na nowy build.
    await advance(3000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(3);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    // Odświeżenie wykryje inny build i przeładuje kartę. Przez 30 s ani
    // pytań, ani „Przekroczono czas oczekiwania”: odczyt mógł już utworzyć
    // wydatek, a drugie wgranie zdjęcia dałoby drugi. Przycisk czeka zablokowany.
    await advance(29_999);
    expect(mocks.getStatus).toHaveBeenCalledTimes(3);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.router.push).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Rozpoznaję');

    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
  });

  it('bramka logowania (przekierowanie zamiast odpowiedzi akcji) → trzecie odrzucenie z rzędu daje jedno router.refresh(), szóste drugie', async () => {
    mocks.getStatus.mockRejectedValue(new Error('An unexpected response was received from the server.'));

    await renderAndUpload();
    await advance(2000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    expect(mocks.router.refresh).not.toHaveBeenCalled();

    await advance(3000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(3);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    // Odświeżenie pójdzie za przekierowaniem na logowanie. Dopóki karta stoi,
    // pytamy dalej i liczymy od nowa (pytania po 9,5 s, 16,25 s i 26,25 s).
    await advance(11_250);
    expect(mocks.getStatus).toHaveBeenCalledTimes(5);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    await advance(10_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(6);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('brak sieci (`TypeError`) nie odświeża i nie liczy się do trzech; odpowiedź serwera liczy od nowa', async () => {
    const gate = () => new Error('An unexpected response was received from the server.');
    const offline = () => new TypeError('Failed to fetch');
    mocks.getStatus
      .mockRejectedValueOnce(gate()) // 0 s: pierwsze
      .mockRejectedValueOnce(offline()) // 2 s: bez liczenia
      .mockRejectedValueOnce(gate()) // 5 s: drugie
      .mockResolvedValueOnce(RETRYABLE) // 9,5 s: serwer odpowiedział, od nowa
      .mockRejectedValueOnce(gate()) // 16,25 s: pierwsze
      .mockRejectedValueOnce(gate()) // 26,25 s: drugie
      .mockRejectedValueOnce(offline()) // 36,25 s: bez liczenia
      .mockRejectedValueOnce(gate()) // 46,25 s: trzecie z rzędu, odświeżenie
      .mockResolvedValue(job('processing'));

    await renderAndUpload();
    await advance(36_250);
    expect(mocks.getStatus).toHaveBeenCalledTimes(7);
    expect(mocks.router.refresh).not.toHaveBeenCalled();

    await advance(10_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(8);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('odmontowanie w trakcie pytania → spóźnione odrzucenie (nowe wdrożenie) nie odświeża strony', async () => {
    let reject!: (reason: unknown) => void;
    mocks.getStatus.mockReturnValue(
      new Promise<StatusResult>((_, r) => {
        reject = r;
      }),
    );

    await renderAndUpload();
    act(() => root!.unmount());
    root = null;

    await act(async () => {
      reject(new UnrecognizedActionError('Server Action "00ab" was not found on the server.'));
    });
    await advance(70_000);
    expect(mocks.router.refresh).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.getStatus).toHaveBeenCalledOnce();
  });

  it('odrzucenie (nowe wdrożenie) po limicie 60 s → bez odświeżenia, został jeden komunikat o czasie', async () => {
    let reject!: (reason: unknown) => void;
    mocks.getStatus.mockReturnValue(
      new Promise<StatusResult>((_, r) => {
        reject = r;
      }),
    );

    await renderAndUpload();
    await advance(60_000);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith('Przekroczono czas oczekiwania');

    await act(async () => {
      reject(new UnrecognizedActionError('Server Action "00ab" was not found on the server.'));
    });
    expect(mocks.router.refresh).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('ciągle retryable → po 60 s „Przekroczono czas oczekiwania” i koniec pytań', async () => {
    mocks.getStatus.mockResolvedValue(RETRYABLE);

    await renderAndUpload();
    await advance(58_000);
    // Pytanie od razu, potem po 2 s, 5 s, 9,5 s, 16,25 s, 26,25 s, 36,25 s,
    // 46,25 s, 56,25 s i ostatnie po 58 s, 2 s przed limitem: 10 pytań do
    // 58 s (przed sesją 11: co 2 s, 30 pytań).
    expect(mocks.getStatus).toHaveBeenCalledTimes(10);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Rozpoznaję');

    await advance(2000);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith('Przekroczono czas oczekiwania');
    expect(buttonText()).toContain('Dodaj wydatek');

    const calls = mocks.getStatus.mock.calls.length;
    await advance(20_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(calls);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.router.push).not.toHaveBeenCalled();
  });

  it('odczyt gotowy tuż przed limitem: ostatnie pytanie 2 s przed 60 s go widzi, bez komunikatu o czasie', async () => {
    // Pytania do 56,25 s widzą odczyt w toku; zadanie kończy się chwilę później.
    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    for (let i = 0; i < 9; i++) mocks.getStatus.mockResolvedValueOnce(job('processing'));

    await renderAndUpload();
    await advance(57_999);
    expect(mocks.getStatus).toHaveBeenCalledTimes(9);
    expect(mocks.router.push).not.toHaveBeenCalled();

    await advance(1);
    // Bez tego pytania klient dostałby „Przekroczono czas oczekiwania”,
    // choć wydatek już powstał, i wgrałby zdjęcie drugi raz.
    expect(mocks.getStatus).toHaveBeenCalledTimes(10);
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);

    await advance(10_000);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledOnce();
    expect(mocks.getStatus).toHaveBeenCalledTimes(10);
  });

  it('wisząca odpowiedź → jedno pytanie naraz; po odpowiedzi jedno przejście i jeden toast', async () => {
    let resolve!: (value: StatusResult) => void;
    mocks.getStatus.mockReturnValue(
      new Promise<StatusResult>((r) => {
        resolve = r;
      }),
    );

    await renderAndUpload();
    await advance(10_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolve(job('completed', EXPENSE_ID));
    });
    expect(mocks.router.push).toHaveBeenCalledOnce();
    expect(mocks.toast.success).toHaveBeenCalledOnce();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('odmontowanie w trakcie pytania → spóźnione „completed” nie przenosi i nie pokazuje toastu', async () => {
    let resolve!: (value: StatusResult) => void;
    mocks.getStatus.mockReturnValue(
      new Promise<StatusResult>((r) => {
        resolve = r;
      }),
    );

    await renderAndUpload();
    expect(mocks.getStatus).toHaveBeenCalledOnce();

    // Klient przechodzi na inną stronę, zanim serwer odpowie.
    act(() => root!.unmount());
    root = null;
    // jsdom zdarzenie `storage` po zapisie do sessionStorage wysyła krótkim timerem; liczymy tylko timery haka.
    await advance(1);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      resolve(job('completed', EXPENSE_ID));
    });
    await advance(70_000);
    expect(mocks.router.push).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.getStatus).toHaveBeenCalledOnce();
  });

  it('odpowiedź wisi dłużej niż 60 s → jeden toast o czasie, spóźnione „completed” nic nie robi', async () => {
    let resolve!: (value: StatusResult) => void;
    mocks.getStatus.mockReturnValue(
      new Promise<StatusResult>((r) => {
        resolve = r;
      }),
    );

    await renderAndUpload();
    await advance(60_000);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith('Przekroczono czas oczekiwania');
    expect(buttonText()).toContain('Dodaj wydatek');
    // jsdom zdarzenie `storage` po zapisie do sessionStorage wysyła krótkim timerem; liczymy tylko timery haka.
    await advance(1);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      resolve(job('completed', EXPENSE_ID));
    });
    expect(mocks.router.push).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.getStatus).toHaveBeenCalledOnce();
  });

  it('po zwolnieniu blokady pytamy dalej (wolna odpowiedź pending, potem completed)', async () => {
    let resolve!: (value: StatusResult) => void;
    mocks.getStatus
      .mockReturnValueOnce(
        new Promise<StatusResult>((r) => {
          resolve = r;
        }),
      )
      .mockResolvedValueOnce(job('completed', EXPENSE_ID));

    await renderAndUpload();
    await advance(5000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolve(job('processing'));
    });
    expect(mocks.router.push).not.toHaveBeenCalled();

    // Takty po 2 s i 5 s przepadły (pytanie w toku); następny (9,5 s) pyta znowu.
    await advance(4499);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    expect(mocks.router.push).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
  });

  it('rosnący odstęp: od razu, po 2 s, 3 s, 4,5 s, 6,75 s, potem co 10 s', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));

    await renderAndUpload();
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    const gaps = [2000, 3000, 4500, 6750, 10_000, 10_000];
    for (const [i, gap] of gaps.entries()) {
      await advance(gap - 1);
      expect(mocks.getStatus).toHaveBeenCalledTimes(i + 1);
      await advance(1);
      expect(mocks.getStatus).toHaveBeenCalledTimes(i + 2);
    }
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });
});

/** Przeładowanie karty: stare drzewo znika, nowe montuje się z tym samym `sessionStorage`. */
async function reload(element: ReactElement = <CaptureButton />) {
  act(() => root?.unmount());
  host?.remove();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  await act(async () => {});
}

function buttonDisabled() {
  return host!.querySelector('button')!.disabled;
}

const UNRECOGNIZED = () => new UnrecognizedActionError('Server Action "00ab" was not found on the server.');
const BUILD_UNREADABLE = 'Nie udało się sprawdzić odczytu zdjęcia. Przed ponownym dodaniem sprawdź listę wydatków.';

/** Takt zegara z przerwą na efekty: po zmianie stanu w timerze pytanie rusza w następnym `act`. */
async function step(ms: number) {
  await advance(ms);
  await act(async () => {});
}

describe('CaptureButton — odczyt w toku po przeładowaniu strony', () => {
  it('po przeładowaniu przycisk wraca do „Rozpoznaję...” (zablokowany), pyta o to samo zadanie i kończy przejściem do wydatku', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    mocks.getStatus.mockClear();
    mocks.getStatus.mockResolvedValueOnce(job('processing')).mockResolvedValue(job('completed', EXPENSE_ID));
    await reload();

    expect(buttonText()).toContain('Rozpoznaję');
    expect(buttonDisabled()).toBe(true);
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    expect(mocks.getStatus).toHaveBeenLastCalledWith(JOB_ID);
    expect(mocks.upload).toHaveBeenCalledOnce();

    await advance(2000);
    expect(mocks.toast.success).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('po przeładowaniu listy otwartej z miesiąca klienta rozpoznany koszt dalej ma powrót', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload('miesiac=2026-11');
    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    await reload(<CaptureButton parametrPowrotu="miesiac=2026-11" />);
    expect(mocks.router.push).toHaveBeenCalledExactlyOnceWith(`/expenses/${EXPENSE_ID}?miesiac=2026-11`);
  });

  it('po nowym wdrożeniu przeładowana strona wraca do odczytu', async () => {
    mocks.getStatus.mockRejectedValue(UNRECOGNIZED());
    await renderAndUpload();
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    mocks.getStatus.mockReset();
    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    await reload();
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
  });

  it('zakończony odczyt nie wraca po przeładowaniu (sukces)', async () => {
    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    await renderAndUpload();
    expect(mocks.router.push).toHaveBeenCalledOnce();

    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
    expect(buttonDisabled()).toBe(false);
  });

  it.each([
    ['nieudany odczyt', job('failed')],
    ['zadanie nie istnieje', MISSING],
  ])('zakończony odczyt nie wraca po przeładowaniu (%s)', async (_nazwa, result) => {
    mocks.getStatus.mockResolvedValue(result);
    await renderAndUpload();

    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('po „Przekroczono czas oczekiwania” przeładowanie niczego nie wznawia', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();
    await advance(60_000);

    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('wznowione zadanie, którego to konto nie widzi (inna firma, inny użytkownik) → po cichu wraca przycisk, bez błędu', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    mocks.getStatus.mockClear();
    mocks.getStatus.mockResolvedValue(MISSING);
    await reload();
    expect(mocks.getStatus).toHaveBeenCalledTimes(1);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');

    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('zadanie starsze niż 10 minut nie wraca', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    act(() => root!.unmount());
    root = null;
    vi.setSystemTime(Date.now() + 10 * 60_000);
    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  const TWO_BUTTONS = (
    <>
      <CaptureButton />
      <CaptureButton />
    </>
  );

  it('dwa przyciski na jednej stronie (Koszty: pływający i w tabeli) → oba „Rozpoznaję...”, jeden toast i jedno przejście', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    mocks.getStatus.mockClear();
    await reload(TWO_BUTTONS);
    const texts = () => Array.from(host!.querySelectorAll('button'), (b) => b.textContent);
    expect(texts()).toEqual([expect.stringContaining('Rozpoznaję'), expect.stringContaining('Rozpoznaję')]);

    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    await advance(70_000);
    expect(mocks.toast.success).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledOnce();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(texts()).toEqual([expect.stringContaining('Dodaj wydatek'), expect.stringContaining('Dodaj wydatek')]);
  });

  it('dwa przyciski i brak odpowiedzi do końca → jeden komunikat o czasie', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    await reload(TWO_BUTTONS);
    await advance(60_000);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith('Przekroczono czas oczekiwania');
  });

  it('dwa przyciski po przeładowaniu i nowe wdrożenie → jedno odświeżenie od razu, bez komunikatu o czasie', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    mocks.getStatus.mockReset();
    mocks.getStatus.mockRejectedValue(UNRECOGNIZED());
    await reload(TWO_BUTTONS);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    await advance(10_000);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);

    // Strona się nie przeładowała: oba ponawiają, a kończy je jeden komunikat.
    for (let i = 0; i < 8; i++) await step(30_000);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith(BUILD_UNREADABLE);
    for (const button of host!.querySelectorAll('button')) expect(button.textContent).toContain('Dodaj wydatek');
  });

  it('odświeżenie nie przeładowało strony (ten sam build) → po 30 s pytamy znowu i kończymy przejściem do wydatku', async () => {
    mocks.getStatus.mockRejectedValueOnce(UNRECOGNIZED()).mockResolvedValue(job('completed', EXPENSE_ID));
    await renderAndUpload();
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    await step(30_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(2);
    expect(mocks.toast.success).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('akcja nieznana po każdym odświeżeniu → trzy ponowienia co 30 s, potem komunikat o liście wydatków i wolny przycisk', async () => {
    mocks.getStatus.mockRejectedValue(UNRECOGNIZED());
    await renderAndUpload();
    for (let i = 0; i < 3; i++) await step(30_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(4);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(4);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Rozpoznaję');

    await step(30_000);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(mocks.toast.error).toHaveBeenCalledWith(BUILD_UNREADABLE);
    expect(buttonText()).toContain('Dodaj wydatek');
    expect(buttonDisabled()).toBe(false);

    await step(120_000);
    expect(mocks.getStatus).toHaveBeenCalledTimes(4);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(4);
    expect(mocks.toast.error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    // Czekanie zakończone, więc przeładowanie niczego nie wznawia.
    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it('stary build po przeładowaniu: drugie odświeżenie dopiero po 30 s, bez pętli przeładowań', async () => {
    mocks.getStatus.mockRejectedValue(UNRECOGNIZED());
    await renderAndUpload();
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    await reload();
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    expect(buttonText()).toContain('Rozpoznaję');
    await advance(26_000);
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    await advance(11_000);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(2);
  });

  it('powrót po ponad minucie od wgrania → komunikat i odświeżona lista, bez przerzucania na wydatek', async () => {
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    act(() => root!.unmount());
    root = null;
    vi.setSystemTime(Date.now() + 2 * 60_000);
    mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
    await reload();

    expect(mocks.toast.success).toHaveBeenCalledOnce();
    expect(mocks.router.refresh).toHaveBeenCalledOnce();
    expect(mocks.router.push).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('wgranie porzucone przy zmianie strony nie nadpisuje nowszego zadania', async () => {
    const NEWER_JOB = '33333333-3333-4333-8333-333333333333';
    let finishOlder!: (value: unknown) => void;
    mocks.upload.mockReturnValueOnce(
      new Promise((resolve) => {
        finishOlder = resolve;
      }),
    );
    mocks.getStatus.mockResolvedValue(job('processing'));
    await renderAndUpload();

    // Klient zmienił stronę, wrócił i wgrał drugie zdjęcie; ono kończy się pierwsze.
    await advance(1000);
    mocks.upload.mockResolvedValue({ success: true, ocrJobId: NEWER_JOB });
    await reload();
    const input = host!.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', {
      value: [new File(['y'], 'drugi.jpg', { type: 'image/jpeg' })],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});
    await act(async () => {
      finishOlder({ success: true, ocrJobId: JOB_ID });
    });

    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).toHaveBeenLastCalledWith(NEWER_JOB);
  });

  it('cofnięty zegar: odświeżenie czeka najwyżej 30 s, a stary wpis o godzinę „w przyszłości” nie wraca', async () => {
    mocks.getStatus.mockRejectedValue(UNRECOGNIZED());
    await renderAndUpload();
    expect(mocks.router.refresh).toHaveBeenCalledOnce();

    act(() => root!.unmount());
    root = null;
    vi.setSystemTime(Date.now() - 5 * 60_000);
    await reload();
    await advance(30_000);
    expect(mocks.router.refresh).toHaveBeenCalledTimes(2);

    act(() => root!.unmount());
    root = null;
    vi.setSystemTime(Date.now() - 60 * 60_000);
    mocks.getStatus.mockClear();
    await reload();
    expect(mocks.getStatus).not.toHaveBeenCalled();
    expect(buttonText()).toContain('Dodaj wydatek');
  });

  it('zablokowana pamięć przeglądarki: wgranie i odczyt działają jak dotąd', async () => {
    const blocked = () => {
      throw new DOMException('blocked', 'SecurityError');
    };
    const spies = (['getItem', 'setItem', 'removeItem'] as const).map((method) =>
      vi.spyOn(Storage.prototype, method).mockImplementation(blocked),
    );
    try {
      mocks.getStatus.mockResolvedValue(job('completed', EXPENSE_ID));
      await renderAndUpload();
      expect(mocks.toast.success).toHaveBeenCalledOnce();
      expect(mocks.router.push).toHaveBeenCalledWith(`/expenses/${EXPENSE_ID}`);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
