// @vitest-environment jsdom
import { act, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, memoryDb, type MemoryDb } from '../helpers/fake-supabase-memory';

/**
 * Z-055: „Zresetuj dane demo” na ekranie „Dane demo”. Prawdziwe są strona, dostęp,
 * komponent, akcje i `lib/jobs/biuro-demo-reset`. Atrapą jest baza w pamięci, sesja,
 * kolejka (`zadania`) i okno potwierdzenia bez portalu. Prawdziwa kolejka i praca
 * zadania: `tests/rls-biuro-demo-reset.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Zadanie {
  miesiac?: string;
  state: string;
  utworzone: string;
  zakonczone: string | null;
  wynik: string | null;
  powod: string | null;
}
const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  osoba: 'u-1' as string | null,
  zadania: [] as Zadanie[],
  /** Awaria kolejki przy odczycie stanu albo przy dodaniu zadania. */
  bladStanu: false,
  bladDodania: false,
  /** Zadanie trafia do kolejki, ale odpowiedź o tym ginie. */
  zgubionaOdpowiedz: false,
  /** Odczyt stanu widzi kolejkę z chwili pytania, a odpowiada dopiero po tej obietnicy. */
  wstrzymaj: null as Promise<void> | null,
}));
const klient = () => ({
  ...fakeSupabase(m.db),
  rpc: async () => ({ data: m.db.tables.biuro_pracownicy!.filter((w) => w.user_id === m.osoba).map((w) => w.biuro_id), error: null }),
  auth: { getUser: async () => ({ data: { user: m.osoba ? { id: m.osoba } : null }, error: null }) },
});

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  useRouter: () => ({ refresh: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true, getGlobalFlagForExecution: async () => true }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => klient(), createAdminClient: () => klient() }));
vi.mock('@/lib/supabase/auth-context', async (orig) => {
  const actual = await orig<typeof import('@/lib/supabase/auth-context')>();
  return {
    ...actual,
    requireVerifiedUser: async () => {
      if (!m.osoba) throw new actual.ActionAuthError('Niezalogowany');
      return { supabase: klient(), user: { id: m.osoba, email: null } };
    },
  };
});
vi.mock('@/lib/jobs/boss', () => ({
  startBoss: async () => ({
    getDb: () => ({
      executeSql: async () => {
        if (m.bladStanu) throw new Error('tajne szczegóły kolejki');
        const rows = m.zadania.slice(-1).map((z) => ({ ...z }));
        await m.wstrzymaj;
        return { rows };
      },
    }),
  }),
}));
vi.mock('@/lib/jobs/enqueue', () => ({
  sendJobEvent: async (zdarzenie: { data: { miesiac?: string } }, { inTransaction }: { inTransaction: (tx: unknown) => Promise<void> }) => {
    if (m.bladDodania) throw new Error('tajne szczegóły kolejki');
    await inTransaction({
      executeSql: async (sql: string) => ({ rows: sql.includes('.job') ? m.zadania.filter((z) => ['created', 'retry', 'active'].includes(z.state)) : [] }),
    });
    m.zadania.push({ miesiac: zdarzenie.data.miesiac, state: 'created', utworzone: new Date().toISOString(), zakonczone: null, wynik: null, powod: null });
    if (m.zgubionaOdpowiedz) throw new Error('połączenie zerwane');
  },
}));
vi.mock('@/components/ui/alert-dialog', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Przycisk = ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => <button type="button" onClick={onClick}>{children}</button>;
  return {
    AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div role="alertdialog">{children}</div> : null),
    AlertDialogContent: Pass, AlertDialogHeader: Pass, AlertDialogFooter: Pass, AlertDialogTitle: Pass, AlertDialogDescription: Pass,
    AlertDialogCancel: Przycisk, AlertDialogAction: Przycisk,
  };
});

const { default: DaneDemoPage } = await import('@/app/(dashboard)/biuro/dane-demo/page');
const { stanResetuDemoAction, zresetujDaneDemoAction } = await import('@/app/actions/biuro-demo');
const { BIURO_DEMO_ID } = await import('@/lib/biuro/dane-demo');

/** 25.12.2026, 14:05 w Polsce. */
const TERAZ = new Date('2026-12-25T13:05:00Z');
let root: Root | null = null;
let host: HTMLElement;
const reset = () => host.querySelector<HTMLElement>('section[aria-labelledby="reset-demo"]');
const tekst = () => reset()!.querySelector('[role="status"]')!.textContent!;
const przycisk = (nazwa: string, w: ParentNode = reset()!) => [...w.querySelectorAll('button')].find((b) => b.textContent === nazwa);
const kliknij = (b: HTMLButtonElement | undefined) => act(async () => { b!.click(); await vi.advanceTimersByTimeAsync(50); });
const minelo = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function wejdz() {
  act(() => root?.unmount());
  document.body.innerHTML = '';
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const strona = (await DaneDemoPage()) as ReactElement;
  await act(async () => { root!.render(strona); await vi.advanceTimersByTimeAsync(50); });
}
/** Przycisk, a potem „Zresetuj” w oknie. */
async function potwierdz(nazwa = 'Zresetuj dane demo') {
  await kliknij(przycisk(nazwa));
  await kliknij(przycisk('Zresetuj', reset()!.querySelector('[role="alertdialog"]')!));
}
/** Worker kończy ostatnie zadanie minutę po starcie. */
const skoncz = (wynik: 'succeeded' | 'failed', powod: string | null = null) =>
  Object.assign(m.zadania.at(-1)!, { state: 'completed', zakonczone: '2026-12-25T13:06:00Z', wynik, powod });

beforeEach(() => {
  // Baza w pamięci też czeka na `setTimeout`, więc zegar musi iść także sam.
  vi.useFakeTimers({ now: TERAZ, shouldAdvanceTime: true });
  Object.assign(m, { osoba: 'u-1', zadania: [], bladStanu: false, bladDodania: false, zgubionaOdpowiedz: false, wstrzymaj: null });
  m.db = memoryDb({
    biura: [{ id: BIURO_DEMO_ID, nazwa: 'Biuro testowe', logo_storage_key: null, demo: true }],
    biuro_pracownicy: [{ id: 'p-1', biuro_id: BIURO_DEMO_ID, user_id: 'u-1', rola: 'wlasciciel' }],
  });
  vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'development');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('reset danych demo na ekranie', () => {
  it('potwierdzenie dodaje jedno zadanie, a ekran przechodzi od „trwa” do wyniku z godziną', async () => {
    await wejdz();
    expect(tekst()).toBe('');
    await kliknij(przycisk('Zresetuj dane demo'));
    expect(reset()!.querySelector('[role="alertdialog"]')!.textContent).toContain('dokumenty za listopad 2026');
    expect(m.zadania).toEqual([]);
    await kliknij(przycisk('Zresetuj', reset()!.querySelector('[role="alertdialog"]')!));

    expect(m.zadania).toMatchObject([{ miesiac: '2026-11' }]);
    expect(reset()!.querySelector('[role="alertdialog"]')).toBeNull();
    expect(tekst()).toContain('Reset trwa od 25.12.2026, 14:05');
    expect(przycisk('Zresetuj dane demo')!.disabled).toBe(true);

    m.zadania[0]!.state = 'active';
    await minelo(10_000);
    expect(tekst()).toContain('Reset trwa');

    skoncz('succeeded');
    await minelo(3_100);
    expect(tekst()).toBe('Dane przywrócone 25.12.2026, 14:06.');
    expect(przycisk('Zresetuj dane demo')!.disabled).toBe(false);
    expect(m.zadania).toHaveLength(1);
  });

  it('w styczniu 2027 r. domyślny jest grudzień 2026, ten sam miesiąc, na którym otwiera się panel (Z-172)', async () => {
    vi.setSystemTime(new Date('2027-01-05T13:05:00Z'));
    await wejdz();
    await potwierdz();
    expect(m.zadania).toMatchObject([{ miesiac: '2026-12' }]);
  });

  it('„Anuluj” niczego nie uruchamia', async () => {
    await wejdz();
    await kliknij(przycisk('Zresetuj dane demo'));
    await kliknij(przycisk('Anuluj'));
    expect(m.zadania).toEqual([]);
  });

  it('kliknięcie w trakcie resetu z drugiej karty nie dodaje zadania, a ekran mówi, że reset trwa', async () => {
    await wejdz();
    await zresetujDaneDemoAction('2026-10');
    expect(m.zadania).toHaveLength(1);
    await potwierdz();
    expect(m.zadania).toMatchObject([{ miesiac: '2026-10' }]);
    expect(tekst()).toContain('Poprzedni reset jeszcze trwa, więc drugiego nie dodaliśmy.');
    skoncz('succeeded');
    await minelo(3_100);
    expect(tekst()).toBe('Dane przywrócone 25.12.2026, 14:06.');
  });

  it('po powrocie na stronę w trakcie resetu dalej widać „trwa”, także gdy przeglądarka przywróci dawny widok', async () => {
    const dawna = (await DaneDemoPage()) as ReactElement;
    await wejdz();
    await potwierdz();
    await wejdz();
    expect(tekst()).toContain('Reset trwa od 25.12.2026, 14:05');

    act(() => root!.unmount());
    root = createRoot(host);
    await act(async () => { root!.render(dawna); });
    await minelo(50);
    expect(tekst()).toContain('Reset trwa od 25.12.2026, 14:05');
  });

  it('błąd zadania: komunikat z powodem i przycisk ponowienia, który uruchamia nowe zadanie', async () => {
    await wejdz();
    await potwierdz();
    skoncz('failed', 'Zapis do payments: przerwane w teście');
    await minelo(3_100);
    expect(tekst()).toContain('Reset nie udał się 25.12.2026, 14:06.');
    expect(tekst()).toContain('uruchom go jeszcze raz');
    expect(tekst()).toContain('Powód: Zapis do payments: przerwane w teście');
    await potwierdz('Spróbuj ponownie');
    expect(m.zadania).toHaveLength(2);
    expect(tekst()).toContain('Reset trwa');
    expect(tekst()).not.toContain('Powód');
  });

  it('po błędzie ekran pyta dalej: wznowione zadanie, które potem się udało, pokazuje wynik bez odświeżania', async () => {
    await wejdz();
    await potwierdz();
    skoncz('failed', 'Poprzedni reset danych demo jeszcze trwa. Tego nie zaczynam.');
    await minelo(3_100);
    expect(tekst()).toContain('Reset nie udał się');
    skoncz('succeeded');
    await minelo(3_100);
    expect(tekst()).toBe('Dane przywrócone 25.12.2026, 14:06.');
  });

  it('nieudane uruchomienie: komunikat bez szczegółów, a przycisk działa dalej', async () => {
    await wejdz();
    m.bladDodania = true;
    await potwierdz();
    expect(reset()!.querySelector('[role="alert"]')!.textContent).toBe('Nie udało się uruchomić resetu. Spróbuj ponownie za chwilę.');
    m.bladDodania = false;
    await potwierdz();
    expect(m.zadania).toHaveLength(1);
    expect(reset()!.querySelector('[role="alert"]')).toBeNull();
  });

  it('zadanie dodane, a odpowiedź zginęła: ekran sam sprawdza stan i nie zostawia błędu ani zdania o poprzednim resecie', async () => {
    await wejdz();
    await zresetujDaneDemoAction('2026-10');
    await potwierdz();
    expect(tekst()).toContain('drugiego nie dodaliśmy');
    skoncz('succeeded');
    await minelo(3_100);

    m.zgubionaOdpowiedz = true;
    await potwierdz();
    expect(m.zadania).toHaveLength(2);
    expect(tekst()).toContain('Reset trwa od');
    expect(tekst()).not.toContain('drugiego nie dodaliśmy');
    expect(reset()!.querySelector('[role="alert"]')).toBeNull();
  });

  it('zdanie o poprzednim resecie znika razem z nim, także gdy następny uruchomi druga karta', async () => {
    await wejdz();
    await zresetujDaneDemoAction('2026-10');
    await potwierdz();
    skoncz('failed', 'przerwane w teście');
    await minelo(3_100);
    await zresetujDaneDemoAction('2026-10');
    await minelo(3_100);
    expect(tekst()).toContain('Reset trwa od');
    expect(tekst()).not.toContain('drugiego nie dodaliśmy');
  });

  it('spóźniona odpowiedź sprzed kliknięcia nie zasłania uruchomionego resetu', async () => {
    m.bladStanu = true;
    await wejdz();
    m.bladStanu = false;
    let pusc = () => {};
    m.wstrzymaj = new Promise((gotowe) => { pusc = gotowe; });
    await minelo(3_100);
    m.wstrzymaj = null;
    await potwierdz();
    expect(tekst()).toContain('Reset trwa');
    pusc();
    await minelo(100);
    expect(tekst()).toContain('Reset trwa');
  });

  it('kolejka nie odpowiada: ekran działa, mówi o tym i pyta dalej, aż dostanie stan', async () => {
    m.bladStanu = true;
    await wejdz();
    expect(host.querySelector<HTMLInputElement>('#demo-nazwa')!.value).toBe('Biuro testowe');
    expect(tekst()).toContain('Nie udało się sprawdzić stanu resetu');
    // Zadanie trafiło do kolejki, choć stanu nie da się odczytać.
    await potwierdz();
    expect(m.zadania).toHaveLength(1);
    expect(tekst()).toContain('Reset trwa');
    await minelo(3_100);
    expect(tekst()).toContain('Nie udało się sprawdzić stanu resetu');
    skoncz('succeeded');
    m.bladStanu = false;
    await minelo(3_100);
    expect(tekst()).toBe('Dane przywrócone 25.12.2026, 14:06.');
  });
});

describe('dostęp sprawdza sama akcja', () => {
  const biuro = () => m.db.tables.biura![0]!;
  const praca = () => m.db.tables.biuro_pracownicy![0]!;

  it.each<[string, () => void, string]>([
    ['rola pracownik', () => { praca().rola = 'pracownik'; }, 'niedostępny'],
    ['biuro z demo = false', () => { biuro().demo = false; }, 'niedostępny'],
    ['środowisko produkcyjne', () => { vi.stubEnv('NEXT_PUBLIC_APP_ENV', 'production'); }, 'niedostępny'],
    ['inne biuro ze znacznikiem demo', () => { biuro().id = praca().biuro_id = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'; }, 'niedostępny'],
    ['brak sesji', () => { m.osoba = null; }, 'Niezalogowany'],
  ])('%s: odmowa, bez zadania i bez stanu', async (_opis, ustaw, komunikat) => {
    ustaw();
    const odmowa = { success: false, error: expect.stringContaining(komunikat) };
    expect(await zresetujDaneDemoAction('2026-11')).toEqual(odmowa);
    expect(await stanResetuDemoAction()).toEqual(odmowa);
    expect(m.zadania).toEqual([]);
  });

  it('inne biuro ze znacznikiem demo ma ekran z nazwą i logo, ale bez resetu', async () => {
    biuro().id = praca().biuro_id = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    await wejdz();
    expect(host.querySelector('#demo-nazwa')).not.toBeNull();
    expect(reset()).toBeNull();
  });

  it.each(['2026-12', '2026-03', '', 'listopad', null])('miesiąc spoza listy (%j): odmowa bez zadania', async (miesiac) => {
    expect(await zresetujDaneDemoAction(miesiac as string)).toEqual({ success: false, error: 'Wybierz miesiąc z listy.' });
    expect(m.zadania).toEqual([]);
  });
});
