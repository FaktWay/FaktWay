// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Z-058: operator wybiera firmę z listy pasujących do NIP i widzi, co zostaje po odpięciu. Akcje sprawdza `admin-biura-firmy.test.ts`. */

const m = vi.hoisted(() => ({ szukaj: vi.fn(), podepnij: vi.fn(), odepnij: vi.fn(), modul: vi.fn(), pytania: vi.fn() }));

vi.mock('@/app/admin/biura/actions', () => ({
  szukajFirmyAction: m.szukaj,
  podepnijFirmeAction: m.podepnij,
  odepnijFirmeAction: m.odepnij,
  przelaczModulAction: m.modul,
  przelaczPytaniaAction: m.pytania,
  dodajPracownikaAction: vi.fn(),
  zalozBiuroAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FirmaAkcje, PodepnijFirme, PrzelacznikModulu, PrzelacznikPytan } from '@/app/admin/biura/_components/firmy';

const BIURO = 'biuro-1';
const NIP = '1234567890';
const firma = (tenantId: string, nazwa: string, biuro: string) => ({ tenantId, nazwa, nip: NIP, zalozona: '4.05.2026', ksef: false, biuro });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const przycisk = (napis: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === napis)!;
const kliknij = (el: HTMLElement) => act(async () => el.click());
const wybor = () => [...host.querySelectorAll<HTMLInputElement>('input[type=radio]')];
async function wpisz(el: HTMLInputElement | HTMLSelectElement, wartosc: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, wartosc);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

describe('podpięcie firmy', () => {
  beforeEach(async () => {
    m.szukaj.mockResolvedValue({ success: true, firmy: [firma('a', 'Pierwsza', 'brak'), firma('b', 'Druga', 'brak'), firma('c', 'Trzecia', 'inne')] });
    await act(async () => root.render(<PodepnijFirme biuroId={BIURO} odMiesiaca="listopad 2026" />));
    await wpisz(host.querySelector<HTMLInputElement>('#firma-nip')!, NIP);
    await kliknij(przycisk('Szukaj firmy'));
  });

  it('żadna z pasujących firm nie jest wybrana z góry, a firmy z innym biurem nie da się wybrać', async () => {
    expect(m.szukaj.mock.calls).toEqual([[BIURO, NIP]]);
    expect(wybor().map((r) => [r.value, r.checked, r.disabled])).toEqual([['a', false, false], ['b', false, false], ['c', false, true]]);
    expect(przycisk('Podepnij').disabled).toBe(true);

    await kliknij(wybor()[1]!);
    expect(przycisk('Podepnij').disabled).toBe(true);
    await wpisz(host.querySelector<HTMLSelectElement>('#firma-rodzaj')!, 'dzialalnosc');
    m.podepnij.mockResolvedValue({ success: true, message: 'Firma podpięta' });
    await kliknij(przycisk('Podepnij'));
    expect(m.podepnij.mock.calls).toEqual([[BIURO, 'b', 'dzialalnosc']]);
    expect(wybor()).toEqual([]);
  });

  it('w trakcie szukania NIP jest zablokowany, więc lista zawsze dotyczy numeru w polu', async () => {
    let odpowiedz: (w: unknown) => void = () => {};
    m.szukaj.mockReturnValue(new Promise((r) => (odpowiedz = r)));
    const pole = host.querySelector<HTMLInputElement>('#firma-nip')!;
    await kliknij(przycisk('Szukaj firmy'));
    expect(pole.disabled).toBe(true);
    await act(async () => odpowiedz({ success: true, firmy: [firma('a', 'Pierwsza', 'brak')] }));
    expect(pole.disabled).toBe(false);
    expect(host.textContent).toContain(`Pierwsza, NIP ${NIP}`);
  });

  it('zmiana NIP chowa firmy znalezione dla poprzedniego', async () => {
    await wpisz(host.querySelector<HTMLInputElement>('#firma-nip')!, '1111111111');
    expect(wybor()).toEqual([]);
  });
});

const podpieta = { tenantId: 'a', nazwa: 'Pierwsza', nip: NIP, rodzaj: 'dzialalnosc' as const, podpietaOd: '1.12.2026', zDostepem: 1, modul: true, pytania: 'wlaczone' as const, czekajacePytania: 0 as number | null, usunieta: false };

it('okno odpięcia mówi, co zostaje, a rezygnacja niczego nie wywołuje', async () => {
  const okno = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await act(async () => root.render(<FirmaAkcje biuroId={BIURO} firma={podpieta} />));
  await kliknij(przycisk('Odepnij'));
  const tekst = String(okno.mock.calls[0]![0]);
  for (const zdanie of ['Odpiąć firmę Pierwsza', 'tylko do odczytu', 'miesiące i kwoty zostają', 'Moduł składek zostaje', 'wyłącza pytania do klienta', 'dalej mają dostęp']) expect(tekst).toContain(zdanie);
  expect(m.odepnij).not.toHaveBeenCalled();

  okno.mockReturnValue(true);
  m.odepnij.mockResolvedValue({ success: true, message: 'Firma odpięta' });
  await kliknij(przycisk('Odepnij'));
  expect(m.odepnij.mock.calls).toEqual([[BIURO, 'a']]);
});

/** Zdania o pytaniach, które zamknie zmiana (Z-152): te same w obu oknach. */
const ZDANIA = [
  [0, 'Żadne pytanie nie czeka teraz na klienta.'],
  [1, 'Zamknie się 1 pytanie, które czeka na klienta.'],
  [2, 'Zamkną się 2 pytania, które czekają na klienta.'],
  [5, 'Zamknie się 5 pytań, które czekają na klienta.'],
  [null, 'Nie udało się odczytać, ile pytań czeka na klienta. Zamkną się wszystkie.'],
] as const;

it.each(ZDANIA)('okno odpięcia przy liczbie pytań %s: „%s”, a odpiąć można zawsze', async (czekajacePytania, zdanie) => {
  const okno = vi.spyOn(window, 'confirm').mockReturnValue(true);
  m.odepnij.mockResolvedValue({ success: true, message: 'Firma odpięta' });
  await act(async () => root.render(<FirmaAkcje biuroId={BIURO} firma={{ ...podpieta, czekajacePytania }} />));
  await kliknij(przycisk('Odepnij'));
  expect(String(okno.mock.calls[0]![0])).toContain(zdanie);
  expect(m.odepnij.mock.calls).toEqual([[BIURO, 'a']]);
});

it('okno odpięcia nie obiecuje wyłączenia pytań, których nikt nie włączył', async () => {
  const okno = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await act(async () => root.render(<FirmaAkcje biuroId={BIURO} firma={{ ...podpieta, pytania: 'bez_wpisow' }} />));
  await kliknij(przycisk('Odepnij'));
  expect(String(okno.mock.calls[0]![0])).not.toContain('wyłącza pytania');
});

describe('przełącznik „Licz składki w FaktWay”', () => {
  const przelacznik = () => host.querySelector<HTMLElement>('[role=switch]')!;

  it('włączenie najpierw mówi o stronie VAT i czeka na zaznaczenie bramy', async () => {
    m.modul.mockResolvedValue({ success: true, message: 'ok' });
    await act(async () => root.render(<PrzelacznikModulu biuroId={BIURO} firma={{ ...podpieta, modul: false }} />));
    await kliknij(przelacznik());
    expect(m.modul).not.toHaveBeenCalled();
    expect(host.textContent).toContain('stronę VAT z kwotą z faktur');
    expect(host.textContent).toContain('Brama z sekcji 11');
    const wlacz = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Włącz')!;
    expect(wlacz().disabled).toBe(true);
    const brama = [...host.querySelectorAll('label')].find((l) => l.textContent!.includes('Brama z sekcji 11'))!.querySelector('input')!;
    expect(brama.checked).toBe(false);
    await kliknij(brama);
    await kliknij(wlacz());
    expect(m.modul.mock.calls).toEqual([[BIURO, 'a', true, true]]);
  });

  it('wyłączenie pyta o potwierdzenie, a rezygnacja niczego nie wywołuje', async () => {
    const okno = vi.spyOn(window, 'confirm').mockReturnValue(false);
    m.modul.mockResolvedValue({ success: true, message: 'ok' });
    await act(async () => root.render(<PrzelacznikModulu biuroId={BIURO} firma={podpieta} />));
    await kliknij(przelacznik());
    expect(m.modul).not.toHaveBeenCalled();
    okno.mockReturnValue(true);
    await kliknij(przelacznik());
    expect(m.modul.mock.calls).toEqual([[BIURO, 'a', false, false]]);
  });
});

describe('przełącznik „Zadawaj pytania klientowi” (Z-127)', () => {
  const przelacznik = () => host.querySelector<HTMLElement>('[role=switch]')!;
  const powod = () => host.querySelector<HTMLInputElement>('input[id^=powod-pytan]')!;
  const pokaz = (pytania: 'wlaczone' | 'wylaczone' | 'niepelne' | 'bez_wpisow', czekajacePytania: number | null = 0) =>
    act(async () => root.render(<PrzelacznikPytan biuroId={BIURO} firma={{ ...podpieta, pytania, czekajacePytania }} />));

  it.each(ZDANIA)('wyłączenie przy liczbie pytań %s: „%s”, a wyłączyć można zawsze', async (ile, zdanie) => {
    m.pytania.mockResolvedValue({ success: true, message: 'ok' });
    await pokaz('wlaczone', ile);
    await kliknij(przelacznik());
    expect(host.textContent).toContain(zdanie);
    await wpisz(powod(), 'Klient prosił o przerwę');
    await kliknij(przycisk('Wyłącz pytania'));
    expect(m.pytania.mock.calls).toEqual([[BIURO, 'a', false, 'Klient prosił o przerwę']]);
  });

  it('włączenie nie mówi o zamykaniu pytań', async () => {
    await pokaz('wylaczone', 2);
    await kliknij(przelacznik());
    expect(host.textContent).not.toContain('Zamkną się');
  });

  it('wyłączone pytania, z których część dalej czeka, da się domknąć po odświeżeniu strony', async () => {
    m.pytania.mockResolvedValue({ success: true, message: 'ok' });
    await pokaz('wylaczone', 2);
    await kliknij(przycisk('Zamknij pytania'));
    expect(host.textContent).toContain('Zamkną się 2 pytania');
    await wpisz(powod(), 'Dokończenie zmiany');
    await kliknij(przycisk('Zamknij pytania'));
    expect(m.pytania.mock.calls).toEqual([[BIURO, 'a', false, 'Dokończenie zmiany']]);
  });

  it('włączenie czeka na powód', async () => {
    m.pytania.mockResolvedValue({ success: true, message: 'ok' });
    await pokaz('wylaczone');
    await kliknij(przelacznik());
    expect(przycisk('Włącz pytania').disabled).toBe(true);
    await wpisz(powod(), '   abc ');
    expect(przycisk('Włącz pytania').disabled).toBe(true);
    expect(m.pytania).not.toHaveBeenCalled();
    await wpisz(powod(), 'Klient ma aplikację');
    await kliknij(przycisk('Włącz pytania'));
    expect(m.pytania.mock.calls).toEqual([[BIURO, 'a', true, 'Klient ma aplikację']]);
    expect(powod()).toBeNull();
  });

  it('po niepełnej zmianie formularz zostaje, a drugie kliknięcie ponawia to samo', async () => {
    m.pytania.mockResolvedValueOnce({ success: false, error: 'niepełna' }).mockResolvedValueOnce({ success: true, message: 'ok' });
    await pokaz('wlaczone', 2);
    await kliknij(przelacznik());
    expect(host.textContent).toContain('Zamkną się 2 pytania, które czekają na klienta. Klient już na nie nie odpowie, a ponowne włączenie ich nie otworzy.');
    await wpisz(powod(), 'Klient prosił o przerwę');
    await kliknij(przycisk('Wyłącz pytania'));
    // Lista po odświeżeniu pokazuje już stan niepełny, a cel zostaje ten sam.
    await pokaz('niepelne', 2);
    await kliknij(przycisk('Wyłącz pytania'));
    expect(m.pytania.mock.calls).toEqual([[BIURO, 'a', false, 'Klient prosił o przerwę'], [BIURO, 'a', false, 'Klient prosił o przerwę']]);
  });

  it.each(['niepelne', 'bez_wpisow'] as const)('stan „%s” da się dokończyć w obie strony', async (stan) => {
    await pokaz(stan);
    await kliknij(przycisk('Wyłącz wszystkie'));
    expect(przycisk('Wyłącz pytania')).toBeDefined();
    await kliknij(przycisk('Anuluj'));
    await kliknij(przelacznik());
    expect(przycisk('Włącz pytania')).toBeDefined();
    expect(m.pytania).not.toHaveBeenCalled();
  });

  it('pełny stan ma sam przełącznik, bez „Wyłącz wszystkie”', async () => {
    for (const stan of ['wlaczone', 'wylaczone'] as const) {
      await pokaz(stan);
      expect(przycisk('Wyłącz wszystkie')).toBeUndefined();
      expect(przycisk('Zamknij pytania')).toBeUndefined();
    }
  });
});
