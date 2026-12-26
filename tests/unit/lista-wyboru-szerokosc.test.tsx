// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

/**
 * Lista wyboru nie może mieć szerokości przycisku: przycisk ma szerokość wybranej wartości, więc dłuższe opcje były ucięte
 * (formularz korekty, uwaga po Z-076). jsdom nie liczy układu, więc tu sprawdzamy same reguły; prawdziwe szerokości mierzy
 * w przeglądarce `e2e/helpers/lista-wyboru.ts`.
 */
const OPCJE = [
  { value: 'a', label: 'Krótka' },
  { value: 'b', label: 'Nowa okoliczność po sprzedaży (rabat, zwrot, zmiana ceny)' },
];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('szerokość listy wyboru', () => {
  it.each([true, false])('nad przyciskiem: %s: szerokość bierze się z najdłuższej opcji, przycisk jest tylko dolną granicą, a okno górną', async (alignItemWithTrigger) => {
    await act(async () =>
      root.render(
        <Select items={OPCJE} value="a" defaultOpen>
          <SelectTrigger aria-label="Lista">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={alignItemWithTrigger}>
            {OPCJE.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
          </SelectContent>
        </Select>,
      ),
    );
    const lista = document.querySelector('[data-slot="select-content"]')!;
    const klasy = [...lista.classList];
    expect(klasy).toContain('w-max');
    expect(klasy).not.toContain('w-(--anchor-width)');
    expect(klasy).toContain('max-w-[calc(100vw-1rem)]');
    expect(klasy.find((k) => k.startsWith('min-w-'))).toMatch(/^min-w-\[min\(max\(.*--anchor-width.*\),calc\(100vw-1rem\)\)\]$/);
    const opcje = [...lista.querySelectorAll('[role="option"]')];
    expect(opcje.map((o) => o.textContent)).toEqual(OPCJE.map((o) => o.label));
    for (const o of opcje) {
      const tekst = [...o.firstElementChild!.classList];
      expect(tekst).toContain('whitespace-normal');
      expect(tekst).not.toContain('whitespace-nowrap');
    }
  });
});
