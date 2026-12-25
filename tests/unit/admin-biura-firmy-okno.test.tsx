// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Z-058: operator wybiera firmę z listy pasujących do NIP i widzi, co zostaje po odpięciu. Akcje sprawdza `admin-biura-firmy.test.ts`. */

const m = vi.hoisted(() => ({ szukaj: vi.fn(), podepnij: vi.fn(), odepnij: vi.fn(), modul: vi.fn(), blad: vi.fn() }));

vi.mock('@/app/admin/biura/actions', () => ({
  szukajFirmyAction: m.szukaj,
  podepnijFirmeAction: m.podepnij,
  odepnijFirmeAction: m.odepnij,
  wlaczModulAction: m.modul,
  dodajPracownikaAction: vi.fn(),
  zalozBiuroAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: m.blad } }));

import { FirmaAkcje, PodepnijFirme } from '@/app/admin/biura/_components/firmy';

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

  it('po niepełnym podpięciu wybór zostaje, więc drugie kliknięcie je kończy', async () => {
    await kliknij(wybor()[0]!);
    await wpisz(host.querySelector<HTMLSelectElement>('#firma-rodzaj')!, 'dzialalnosc');
    m.podepnij.mockResolvedValue({ success: false, error: 'Podpięcie jest niepełne' });
    await kliknij(przycisk('Podepnij'));
    expect(m.blad).toHaveBeenCalledWith('Podpięcie jest niepełne');
    await kliknij(przycisk('Podepnij'));
    expect(m.podepnij.mock.calls).toEqual([[BIURO, 'a', 'dzialalnosc'], [BIURO, 'a', 'dzialalnosc']]);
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

it('okno odpięcia mówi, co zostaje, a rezygnacja niczego nie wywołuje', async () => {
  const okno = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const podpieta = { tenantId: 'a', nazwa: 'Pierwsza', nip: NIP, rodzaj: 'dzialalnosc' as const, podpietaOd: '1.12.2026', zDostepem: 1, modul: true, usunieta: false };
  await act(async () => root.render(<FirmaAkcje biuroId={BIURO} firma={podpieta} />));
  await kliknij(przycisk('Odepnij'));
  const tekst = String(okno.mock.calls[0]![0]);
  for (const zdanie of ['Odpiąć firmę Pierwsza', 'miesiące i kwoty zostają', 'Moduł składek zostaje', 'dalej mają dostęp']) expect(tekst).toContain(zdanie);
  expect(m.odepnij).not.toHaveBeenCalled();

  okno.mockReturnValue(true);
  m.odepnij.mockResolvedValue({ success: true, message: 'Firma odpięta' });
  await kliknij(przycisk('Odepnij'));
  expect(m.odepnij.mock.calls).toEqual([[BIURO, 'a']]);
});
