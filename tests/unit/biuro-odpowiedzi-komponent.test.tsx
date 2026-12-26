// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OdpowiedziKlienta } from '@/lib/biuro/odpowiedzi';

/** Z-034: sekcja „Odpowiedzi klienta” na otwartej stronie. Pętla odpytywania jest prawdziwa, atrapą jest akcja. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({ akcja: vi.fn(), refresh: vi.fn(), nieznana: false }));
vi.mock('@/app/actions/biuro-odpowiedzi', () => ({ odpowiedziKlientaAction: m.akcja }));
vi.mock('next/navigation', () => {
  const router = { refresh: m.refresh };
  return { useRouter: () => router, unstable_isUnrecognizedActionError: () => m.nieznana };
});

const { Odpowiedzi } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/_components/odpowiedzi');

/** Kryterium zadania: nowa odpowiedź najpóźniej po 10 s. */
const NAJPOZNIEJ_MS = 10_000;
const PYTANIE = 'Za co był ten przelew?';
const SZCZEGOLY = '23,00 zł, odbiorca: Jan Testowy, 30.10.2026';
const CZEKA: OdpowiedziKlienta = {
  czekaja: [{ id: 'k1', pytanie: PYTANIE, szczegoly: SZCZEGOLY, miesiac: '2026-10', od: '2026-10-31T23:30:00Z', zamykaKomplet: false }],
  odpowiedzi: [],
};
const ODPOWIEDZIAL: OdpowiedziKlienta = {
  czekaja: [],
  odpowiedzi: [{ id: 'k1', pytanie: PYTANIE, szczegoly: SZCZEGOLY, miesiac: '2026-10', odpowiedz: 'Prywatne', nieWiem: false, kto: 'Osoba Testowa', kiedy: '2026-12-03T10:15:00Z' }],
};

let host: HTMLDivElement;
let root: Root;
let widocznosc: DocumentVisibilityState;

const pokaz = (poczatkowe: OdpowiedziKlienta | null) =>
  act(async () => root.render(<Odpowiedzi tenantId="firma" miesiac="2026-11" poczatkowe={poczatkowe} />));
const minie = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const ustawWidocznosc = (v: DocumentVisibilityState) =>
  act(async () => {
    widocznosc = v;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
const tekst = () => host.textContent ?? '';

beforeEach(() => {
  vi.useFakeTimers();
  widocznosc = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => widocznosc);
  m.akcja.mockReset().mockResolvedValue({ success: true, dane: CZEKA });
  m.refresh.mockReset();
  m.nieznana = false;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('czekające pytanie ma miesiąc i dzień zadania w Polsce', async () => {
  await pokaz(CZEKA);
  const wiersz = host.querySelector('[data-czeka="k1"]')?.textContent;
  expect(wiersz).toContain(`${PYTANIE}${SZCZEGOLY}`);
  expect(wiersz).toContain('październik 2026');
  // 31 października 23:30 UTC to w Polsce już 1 listopada.
  expect(wiersz).toContain('Czeka od 1 listopada 2026');
});

it('przy pytaniu o brakujący dokument stoi, że zamykają je „Dokumenty kompletne” za jego miesiąc (Z-151)', async () => {
  const [pytanie] = CZEKA.czekaja;
  await pokaz({ ...CZEKA, czekaja: [pytanie!, { ...pytanie!, id: 'k2', miesiac: '2026-11', zamykaKomplet: true }] });
  const wiersz = (id: string) => host.querySelector(`[data-czeka="${id}"]`)?.textContent;
  expect(wiersz('k2')).toContain('Klient nie odpowiada? Na liście klientów wybierz listopad 2026 i kliknij „Dokumenty kompletne”. To zamknie pytanie.');
  expect(wiersz('k1')).not.toContain('Dokumenty kompletne');
});

describe('odpytywanie', () => {
  it('nowa odpowiedź pojawia się po kolejnym odpytaniu, bez przeładowania strony', async () => {
    await pokaz(CZEKA);
    await minie(NAJPOZNIEJ_MS);
    expect(m.akcja).toHaveBeenCalledWith({ tenantId: 'firma', miesiac: '2026-11' });
    expect(host.querySelector('[data-czeka="k1"]')).not.toBeNull();
    expect(m.refresh).not.toHaveBeenCalled();

    m.akcja.mockResolvedValue({ success: true, dane: ODPOWIEDZIAL });
    await minie(NAJPOZNIEJ_MS);
    const wiersz = host.querySelector('[data-odpowiedz="k1"]')?.textContent;
    expect(wiersz).toContain(`${PYTANIE}${SZCZEGOLY}`);
    expect(wiersz).toContain('Prywatne');
    expect(wiersz).toContain('październik 2026');
    expect(wiersz).toMatch(/Osoba Testowa, 03\.12\.2026, 11:15/);
    expect(host.querySelector('[data-czeka="k1"]')).toBeNull();
    // Wyjątki i lista kontrolna liczą te same pytania.
    expect(m.refresh).toHaveBeenCalledTimes(1);
    await minie(NAJPOZNIEJ_MS);
    expect(m.refresh).toHaveBeenCalledTimes(1);
  });

  it('ukryta karta przeglądarki nie wysyła zapytań, a po powrocie pyta od razu', async () => {
    await pokaz(CZEKA);
    await ustawWidocznosc('hidden');
    await minie(10 * 60_000);
    expect(m.akcja).not.toHaveBeenCalled();
    await ustawWidocznosc('visible');
    expect(m.akcja).toHaveBeenCalledTimes(1);
  });

  it('po wyjściu ze strony nie pyta', async () => {
    await pokaz(CZEKA);
    await act(async () => root.render(null));
    await minie(60_000);
    expect(m.akcja).not.toHaveBeenCalled();
  });
});

describe('gdy odczyt się nie udaje', () => {
  it('jedna awaria nic nie zmienia, trzy z rzędu mówią, że lista może być nieaktualna; udany odczyt zdejmuje komunikat', async () => {
    m.akcja.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ success: false });
    await pokaz(CZEKA);
    await minie(16_000);
    expect(tekst()).not.toContain('nieaktualna');
    await minie(8_000);
    expect(tekst()).toContain('Lista może być nieaktualna');
    expect(tekst()).toContain(PYTANIE);
    m.akcja.mockResolvedValue({ success: true, dane: CZEKA });
    await minie(8_000);
    expect(tekst()).not.toContain('nieaktualna');
  });

  it('odmowa nie kończy odpytywania: limit logowania mija, a nowa odpowiedź dochodzi sama', async () => {
    m.akcja.mockResolvedValue({ success: false });
    await pokaz(CZEKA);
    await minie(5 * 60_000);
    expect(tekst()).toContain('Lista może być nieaktualna');
    m.akcja.mockResolvedValue({ success: true, dane: ODPOWIEDZIAL });
    await minie(NAJPOZNIEJ_MS);
    expect(tekst()).toContain('Prywatne');
    expect(tekst()).not.toContain('nieaktualna');
  });

  it('udane „Spróbuj ponownie” zdejmuje komunikat od razu', async () => {
    m.akcja.mockResolvedValue({ success: false });
    await pokaz(CZEKA);
    await minie(30_000);
    expect(tekst()).toContain('nieaktualna');
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Spróbuj ponownie')!.click());
    expect(m.refresh).toHaveBeenCalledTimes(1);
    await pokaz(ODPOWIEDZIAL);
    expect(tekst()).not.toContain('nieaktualna');
  });

  it('akcja nieznana po nowym wdrożeniu kończy odpytywanie z komunikatem', async () => {
    m.nieznana = true;
    m.akcja.mockRejectedValue(new Error('unrecognized'));
    await pokaz(CZEKA);
    await minie(60_000);
    expect(m.akcja).toHaveBeenCalledTimes(1);
    expect(tekst()).toContain('Lista może być nieaktualna');
  });

  it('błąd przy otwarciu strony to nie „żadne pytanie nie czeka”; następne odpytanie go naprawia', async () => {
    await pokaz(null);
    expect(tekst()).toContain('Nie udało się odczytać pytań do klienta');
    expect(tekst()).not.toContain('Żadne pytanie nie czeka');
    await minie(NAJPOZNIEJ_MS);
    expect(tekst()).not.toContain('Nie udało się odczytać');
    expect(tekst()).toContain(PYTANIE);
  });

  it('nieudany odczyt przy odświeżeniu strony nie zabiera listy z ekranu, a udany ją podmienia', async () => {
    await pokaz(CZEKA);
    await pokaz(null);
    expect(tekst()).toContain(PYTANIE);
    await pokaz(ODPOWIEDZIAL);
    expect(tekst()).toContain('Prywatne');
  });
});

it('pusta lista mówi, od kiedy nie ma odpowiedzi', async () => {
  await pokaz(CZEKA);
  expect(tekst()).toContain('Od 1 listopada 2026 nie ma żadnej odpowiedzi klienta.');
});

it('odpowiedź bez zapisanej treści mówi o tym wprost', async () => {
  await pokaz({ czekaja: [], odpowiedzi: [{ ...ODPOWIEDZIAL.odpowiedzi[0]!, odpowiedz: null }] });
  expect(tekst()).toContain('treści odpowiedzi nie ma w zapisie');
  expect(tekst()).toContain('Żadne pytanie nie czeka na odpowiedź.');
});

it('przy odpowiedzi osoby z biura stoi, kto odpowiedział, a przy odpowiedzi klienta nie (Z-161)', async () => {
  const [klienta] = ODPOWIEDZIAL.odpowiedzi;
  await pokaz({ czekaja: [], odpowiedzi: [klienta!, { ...klienta!, id: 'k2', zBiura: true }, { ...klienta!, id: 'k3', zBiura: true, odpowiedz: null }] });
  const wiersz = (id: string) => host.querySelector(`[data-odpowiedz="${id}"]`)?.textContent;
  expect(wiersz('k1')).not.toContain('z biura');
  expect(wiersz('k2')).toMatch(/PrywatneOsoba Testowa, 03\.12\.2026, 11:15, odpowiedziała osoba z biura/);
  expect(wiersz('k3')).toContain('odpowiedziała osoba z biura');
  expect(wiersz('k3')).not.toContain('Klient odpowiedział');
});
