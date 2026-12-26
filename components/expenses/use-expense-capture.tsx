'use client';

import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import { unstable_isUnrecognizedActionError, useRouter } from 'next/navigation';
import { toast } from 'sonner';

import { getOcrJobStatusAction } from '@/app/actions/expenses';
import { useFirmaKarty } from '@/components/dashboard/firma-karty';
import { adresKosztu } from '@/lib/biuro/stan-miesiaca';
import { sendExpenseFile } from '@/lib/expenses/photo-upload';
import { OCR_POLL, nextPollDelay } from '@/lib/polling/poll-loop';
import { postExpenseUpload } from '@/lib/uploads/client';

/** Limit czekania na odczyt zdjęcia (komunikat „Przekroczono czas oczekiwania (60 s).”). */
const OCR_TIMEOUT_MS = 60_000;
/** Ostatnie pytanie o odczyt: 2 s przed limitem. */
const OCR_LAST_POLL_MS = OCR_TIMEOUT_MS - 2000;
/**
 * Tyle odrzuconych z rzędu pytań (poza brakiem sieci) daje jedno
 * `router.refresh()`, jak w `hooks/use-status-poll.ts`. Tak bramka logowania
 * (`proxy.ts`) odpowiada na akcję po wygaśnięciu sesji: przekierowaniem,
 * którego akcja nie przeczyta, a odświeżenie strony za nim pójdzie. Nie od
 * pierwszego razu: chwilowe 502 przy restarcie serwera daje to samo
 * odrzucenie, a odświeżenie przeniosłoby kartę na stronę błędu.
 */
const OCR_REJECTIONS_BEFORE_REFRESH = 3;

/**
 * Zadanie odczytu w toku, zapamiętane w karcie przeglądarki: przeładowanie
 * strony (nowe wdrożenie, bramka logowania, F5) nie może zgubić czekania, bo
 * klient wgrałby to samo zdjęcie drugi raz i powstałby drugi wydatek.
 * `sessionStorage`, nie `localStorage`: nowa karta zaczyna od zera (zduplikowana
 * kopiuje pamięć i też wraca do czekania, co niczego nie psuje).
 */
const PENDING_JOB_KEY = 'faktway:odczyt-wydatku';
/** Starszego zadania nie wznawiamy: odczyt dawno się skończył. */
const PENDING_JOB_MAX_AGE_MS = 10 * 60_000;
/**
 * Najkrótszy odstęp między odświeżeniami po akcji nieznanej serwerowi. Gdy
 * przez chwilę działają dwa buildy, wznowiona karta mogłaby trafiać na starszy
 * i przeładowywać się w kółko.
 */
const DEPLOY_REFRESH_COOLDOWN_MS = 30_000;
/**
 * Tyle ponowień po odświeżeniu, które nie przeładowało karty; potem koniec
 * czekania i odesłanie do listy, żeby przycisk nie został zablokowany na stałe.
 */
const OCR_BUILD_RETRIES = 3;
const OCR_BUILD_UNREADABLE =
  'Nie udało się sprawdzić odczytu zdjęcia. Przed ponownym dodaniem sprawdź listę wydatków.';

interface PendingJob {
  jobId: string;
  savedAt: number;
  /** Chwila wyboru pliku: starsze, porzucone wgranie nie nadpisuje nowszego. */
  startedAt: number;
  refreshedAt?: number;
}

/**
 * Zadania, których wynik ktoś już obsłużył. Na Kosztach stoją dwa przyciski
 * (pływający i w tabeli) i po przeładowaniu oba wracają do tego samego
 * zadania: toast i przejście robi tylko pierwszy.
 */
const settledJobs = new Set<string>();

function readPendingJob(): PendingJob | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_JOB_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PendingJob> | null;
    if (typeof value?.jobId !== 'string' || typeof value.savedAt !== 'number') return null;
    // Wartość bezwzględna: wpis „z przyszłości” po cofnięciu zegara też wygasa.
    return Math.abs(Date.now() - value.savedAt) < PENDING_JOB_MAX_AGE_MS ? (value as PendingJob) : null;
  } catch {
    // Zablokowana albo zepsuta pamięć: czekanie działa, tylko bez wznowienia.
    return null;
  }
}

function writePendingJob(job: PendingJob) {
  try {
    window.sessionStorage.setItem(PENDING_JOB_KEY, JSON.stringify(job));
  } catch {
    // Jak wyżej.
  }
}

function rememberPendingJob(jobId: string, startedAt: number) {
  settledJobs.delete(jobId);
  const current = readPendingJob();
  if (current && current.startedAt > startedAt) return;
  writePendingJob({ jobId, savedAt: Date.now(), startedAt });
}

/** Ile jeszcze trzeba poczekać z odświeżeniem po nieznanej akcji; 0 = można od razu. */
function refreshCooldownLeft(jobId: string): number {
  const job = readPendingJob();
  if (job?.jobId !== jobId || !job.refreshedAt) return 0;
  const left = job.refreshedAt + DEPLOY_REFRESH_COOLDOWN_MS - Date.now();
  return Math.min(DEPLOY_REFRESH_COOLDOWN_MS, Math.max(0, left));
}

function markRefreshed(jobId: string) {
  const job = readPendingJob();
  if (job?.jobId === jobId) writePendingJob({ ...job, refreshedAt: Date.now() });
}

/** Kończy czekanie na zadanie; `true` tylko dla pierwszego wołającego. */
function settlePendingJob(jobId: string): boolean {
  if (settledJobs.has(jobId)) return false;
  settledJobs.add(jobId);
  if (readPendingJob()?.jobId === jobId) {
    try {
      window.sessionStorage.removeItem(PENDING_JOB_KEY);
    } catch {
      // Jak wyżej.
    }
  }
  return true;
}

export type CaptureState =
  | { kind: 'idle' }
  | { kind: 'uploading' }
  /**
   * `resumed`: zadanie przejęte po przeładowaniu strony, nie z tego wgrania.
   * `redirect`: jeszcze w czasie pierwotnego czekania, koniec przenosi na
   * wydatek; `stay`: później, koniec to komunikat i odświeżona lista.
   */
  | {
      kind: 'processing';
      jobId: string;
      resumed?: 'redirect' | 'stay';
      /** Która to próba po odświeżeniu, które nie przeładowało karty. */
      retry?: number;
    }
  | { kind: 'failed'; error: string };

/**
 * Dodanie kosztu ze zdjęcia albo pliku: wgranie, odpytywanie odczytu (OCR)
 * i przejście do rozpoznanego wydatku. Wspólne dla przycisku „+ Dodaj
 * wydatek” na Kosztach i plusa dolnego paska telefonu — obie drogi muszą
 * zachowywać się tak samo (E16: chwilowy błąd nie kończy czekania).
 * Nowe wdrożenie i bramka logowania w trakcie czekania kończą się
 * odświeżeniem strony, a nie komunikatem o czasie (gdy karta się nie
 * przeładuje: ponowienia co 30 s, potem odesłanie do listy). Po przeładowaniu (albo
 * powrocie na stronę w ciągu 10 minut) hak wraca do czekania na to samo
 * zadanie; po ponad minucie od wgrania nie przenosi już na wydatek.
 *
 * `inputs` trzeba wyrenderować: to ukryte pola pliku, które otwierają aparat
 * i galerię. `click()` na nich musi paść w obsłudze dotknięcia, inaczej iOS
 * nie otworzy aparatu.
 */
export function useExpenseCapture({
  onFileChosen,
  miesiacPowrotu,
}: {
  /** Plik wybrany — np. zamknięcie arkusza z wyborem źródła. */
  onFileChosen?: () => void;
  /** Miesiąc „Miesiąca klienta”, do którego biuro wraca z rozpoznanego kosztu (RRRR-MM). */
  miesiacPowrotu?: string;
} = {}) {
  const router = useRouter();
  const firma = useFirmaKarty();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<CaptureState>({ kind: 'idle' });
  const [, startUpload] = useTransition();

  const processingJobId =
    state.kind === 'processing' ? state.jobId : null;
  const resumed = state.kind === 'processing' ? state.resumed : undefined;
  const retry = state.kind === 'processing' ? (state.retry ?? 0) : 0;

  // Po hydracji, bo serwer nie zna `sessionStorage`.
  useEffect(() => {
    const pending = readPendingJob();
    if (!pending) return;
    // Próg liczony przy wznowieniu; potem biegnie nowe 60 s czekania.
    const resumedAs = Date.now() - pending.savedAt < OCR_TIMEOUT_MS ? 'redirect' : 'stay';
    // eslint-disable-next-line react-hooks/set-state-in-effect -- stan początkowy jak na serwerze (spoczynek)
    setState((s) => (s.kind === 'idle' ? { kind: 'processing', jobId: pending.jobId, resumed: resumedAs } : s));
  }, []);

  useEffect(() => {
    if (!processingJobId) return;

    const jobId = processingJobId;
    let cancelled = false;
    const timers: {
      tick?: ReturnType<typeof setTimeout>;
      deadline?: ReturnType<typeof setTimeout>;
      refresh?: ReturnType<typeof setTimeout>;
      retry?: ReturnType<typeof setTimeout>;
    } = {};
    const stopTicks = () => {
      if (timers.tick) clearTimeout(timers.tick);
      timers.tick = undefined;
    };
    // Jedno pytanie naraz: odpowiedź wolniejsza niż takt nie może
    // nakładać się na następne — dwie odpowiedzi „completed” dałyby
    // podwójny toast i podwójne przejście do wydatku.
    let inFlight = false;
    // Odrzucone pytania z rzędu; odpowiedź serwera liczy od nowa.
    let rejections = 0;

    // Karta stoi po odświeżeniu: kolejna próba (nowy limit 60 s), a po
    // `OCR_BUILD_RETRIES` próbach koniec z komunikatem.
    function retryOrGiveUp() {
      if (retry < OCR_BUILD_RETRIES) {
        setState((s) =>
          s.kind === 'processing' && s.jobId === jobId ? { ...s, retry: retry + 1 } : s,
        );
        return;
      }
      const first = settlePendingJob(jobId);
      setState((s) =>
        s.kind === 'processing' && s.jobId === jobId
          ? { kind: 'failed', error: OCR_BUILD_UNREADABLE }
          : s,
      );
      if (first) toast.error(OCR_BUILD_UNREADABLE);
    }

    async function pollOnce() {
      if (cancelled || inFlight) return;
      inFlight = true;
      let status: Awaited<ReturnType<typeof getOcrJobStatusAction>>;
      try {
        status = await getOcrJobStatusAction(jobId);
      } catch (error) {
        // Odrzucona obietnica akcji: stan zadania nieznany.
        inFlight = false;
        if (cancelled) return;
        if (unstable_isUnrecognizedActionError(error)) {
          // Nowe wdrożenie: serwer nie zna akcji ze starego buildu, więc
          // dalsze pytania nic nie dadzą, a komunikat o czasie po 60 s
          // skłoniłby klienta do drugiego wgrania, choć odczyt mógł już
          // utworzyć wydatek. Odświeżenie wykryje inny build i przeładuje
          // kartę; do tego czasu przycisk czeka zablokowany. Gdy karta zostaje
          // (serwer oddał ten sam build), po 30 s pytamy od nowa.
          cancelled = true;
          stopTicks();
          clearTimeout(timers.deadline);
          const refresh = () => {
            markRefreshed(jobId);
            router.refresh();
            timers.retry = setTimeout(retryOrGiveUp, DEPLOY_REFRESH_COOLDOWN_MS);
          };
          // Karta odświeżona przed chwilą znów trafiła na inny build: jeszcze
          // raz dopiero po odstępie, żeby nie przeładowywać się w kółko.
          const wait = refreshCooldownLeft(jobId);
          if (wait > 0) timers.refresh = setTimeout(refresh, wait);
          else refresh();
          return;
        }
        // Brak sieci (`fetch` rzuca `TypeError`): pytamy przy następnym takcie.
        if (error instanceof TypeError) return;
        // Inne odrzucenie (chwilowe 502 przy restarcie, przekierowanie bramki
        // logowania): pytamy dalej, a trzecie z rzędu odświeża stronę.
        rejections += 1;
        if (rejections < OCR_REJECTIONS_BEFORE_REFRESH) return;
        rejections = 0;
        router.refresh();
        return;
      }
      inFlight = false;
      rejections = 0;
      if (cancelled) return;

      if (!status.success) {
        // Chwilowy błąd odczytu: zadanie mogło się udać, więc nie pokazujemy
        // porażki (klient wgrałby zdjęcie drugi raz → drugi wydatek). Pytamy
        // dalej; limit 60 s niżej i tak zakończy czekanie.
        if (status.retryable) return;
        stopTicks();
        const first = settlePendingJob(jobId);
        // Wznowionego zadania to konto może nie widzieć (inna firma albo
        // użytkownik w tej samej karcie): wracamy do spoczynku bez komunikatu.
        if (resumed) {
          setState({ kind: 'idle' });
          return;
        }
        setState({ kind: 'failed', error: status.error });
        if (first) toast.error(status.error);
        return;
      }

      if (status.job.status === 'completed' && status.job.expense_id) {
        stopTicks();
        if (settlePendingJob(jobId)) {
          toast.success('Wydatek rozpoznany!');
          // Powrót po czasie: klient robi już coś innego, więc go nie przenosimy.
          if (resumed === 'stay') router.refresh();
          else router.push(adresKosztu(status.job.expense_id, miesiacPowrotu));
        }
        setState({ kind: 'idle' });
        return;
      }

      if (status.job.status === 'failed') {
        stopTicks();
        const first = settlePendingJob(jobId);
        setState({
          kind: 'failed',
          error: status.job.error_message ?? 'Nieznany błąd',
        });
        if (first) toast.error('Nie udało się rozpoznać');
      }
    }

    // Pytanie od razu, potem takty z rosnącym odstępem: 2 s, 3 s, 4,5 s,
    // 6,75 s i co 10 s, a ostatni 2 s przed limitem, jak przy dawnym takcie
    // co 2 s (plan skalowania, sesja 11; dawniej 31 pytań na minutę, teraz
    // 10). Bez ostatniego odczyt gotowy w ostatnich sekundach skończyłby się
    // komunikatem o czasie i drugim wgraniem zdjęcia. Takt w trakcie pytania
    // przepada. Na karcie w tle pytamy dalej: limit 60 s niżej liczy czas
    // ścienny, więc pauza kończyłaby czekanie porażką zaraz po powrocie.
    let gap = OCR_POLL.firstMs;
    let scheduledMs = 0;
    const scheduleTick = () => {
      const wait = Math.min(gap, OCR_LAST_POLL_MS - scheduledMs);
      if (wait <= 0) return;
      scheduledMs += wait;
      timers.tick = setTimeout(() => {
        gap = nextPollDelay(gap, OCR_POLL);
        scheduleTick();
        void pollOnce();
      }, wait);
    };
    void pollOnce();
    scheduleTick();

    timers.deadline = setTimeout(() => {
      cancelled = true;
      stopTicks();
      const first = settlePendingJob(jobId);
      setState((s) =>
        s.kind === 'processing' && s.jobId === jobId
          ? {
              kind: 'failed',
              error: 'Przekroczono czas oczekiwania (60 s).',
            }
          : s,
      );
      if (first) toast.error('Przekroczono czas oczekiwania');
    }, OCR_TIMEOUT_MS);

    return () => {
      cancelled = true;
      stopTicks();
      clearTimeout(timers.deadline);
      clearTimeout(timers.refresh);
      clearTimeout(timers.retry);
    };
  }, [processingJobId, resumed, retry, router, miesiacPowrotu]);

  const handleFile = (file: File) => {
    onFileChosen?.();
    setState({ kind: 'uploading' });
    const startedAt = Date.now();

    startUpload(async () => {
      // Zdjęcie zmniejszone, plik ponad limit zatrzymany z komunikatem
      // (sesja 4), wysyłka trasą `/api/uploads/expense` zamiast Server
      // Action z limitem 1 MB (sesja 31).
      const result = await sendExpenseFile(file, firma, postExpenseUpload);

      if (!result.success) {
        setState({ kind: 'failed', error: result.error });
        toast.error(result.error);
        return;
      }

      // Przed `setState`: także gdy klient opuścił stronę w trakcie wgrywania
      // (czekanie wróci przy następnym zamontowaniu; samo wgrywanie nie jest chronione).
      rememberPendingJob(result.ocrJobId, startedAt);
      setState({ kind: 'processing', jobId: result.ocrJobId });
    });
  };

  const inputs: ReactNode = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*,application/pdf"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFile(f);
          e.target.value = '';
        }}
      />
    </>
  );

  return {
    state,
    busy: state.kind === 'uploading' || state.kind === 'processing',
    openCamera: () => fileInputRef.current?.click(),
    openGallery: () => galleryInputRef.current?.click(),
    inputs,
  };
}
