// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-098: okno „Usuń z biura” mówi operatorowi, że usunięcie z biura nie
 * odbiera dostępu do firm klientów, i kto go odbiera.
 */

const m = vi.hoisted(() => ({ usun: vi.fn(), zmienRole: vi.fn(), refresh: vi.fn() }));

vi.mock('@/app/admin/biura/actions', () => ({
  usunPracownikaAction: m.usun,
  zmienRoleAction: m.zmienRole,
  dodajPracownikaAction: vi.fn(),
  zalozBiuroAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }));

import { PracownikAkcje } from '@/app/admin/biura/_components/pracownik-akcje';

const BIURO = '10000000-0000-4000-8000-000000000001';
const OSOBA = '10000000-0000-4000-8000-000000000021';

let host: HTMLDivElement;
let root: Root;
let okno: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.resetAllMocks();
  m.usun.mockResolvedValue({ success: true, message: 'Osoba usunięta z biura' });
  okno = vi.spyOn(window, 'confirm');
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <PracownikAkcje
        biuroId={BIURO}
        pracownik={{ id: OSOBA, email: 'anna@example.test', rola: 'pracownik' } as never}
      />,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  okno.mockRestore();
});

async function kliknijUsun() {
  const przycisk = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Usuń z biura');
  await act(async () => przycisk!.click());
}

describe('okno usunięcia osoby z biura', () => {
  it('mówi, że dostęp do firm klientów zostaje i kto go odbiera', async () => {
    okno.mockReturnValue(false);
    await kliknijUsun();

    expect(okno).toHaveBeenCalledTimes(1);
    const tekst = String(okno.mock.calls[0]![0]);
    expect(tekst).toContain('Usunąć anna@example.test z biura?');
    expect(tekst).toContain('Straci dostęp do panelu biura');
    expect(tekst).toContain('Dostęp do firm klientów zostaje');
    expect(tekst).toMatch(/osobno w każdej firmie/);
    expect(tekst).toMatch(/właściciel albo administrator tej firmy/);
    expect(tekst).toMatch(/w ustawieniach zespołu/);
  });

  it('rezygnacja niczego nie wywołuje', async () => {
    okno.mockReturnValue(false);
    await kliknijUsun();

    expect(okno).toHaveBeenCalledTimes(1);
    expect(m.usun).not.toHaveBeenCalled();
    expect(m.zmienRole).not.toHaveBeenCalled();
    expect(m.refresh).not.toHaveBeenCalled();
  });

  it('potwierdzenie usuwa osobę z biura tą samą akcją', async () => {
    okno.mockReturnValue(true);
    await kliknijUsun();

    expect(m.usun.mock.calls).toEqual([[BIURO, OSOBA]]);
    expect(m.zmienRole).not.toHaveBeenCalled();
    expect(m.refresh).toHaveBeenCalledTimes(1);
  });
});
