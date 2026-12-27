// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Input } from '@/components/ui/input';
import { InputGroupInput } from '@/components/ui/input-group';
import { PoleZakresu } from '@/components/ui/pole-zakresu';

/**
 * Z-179: kliknięcie w pole z zerem stawiało kursor przed zerem i wpisane 150 dawało 1500.
 * Tu kolejność zdarzeń; to samo w prawdziwej przeglądarce sprawdza `e2e/tests/00-dymny.spec.ts`
 * (jsdom nie stawia kursora ani nie dopisuje znaków z klawiatury).
 */

let host: HTMLDivElement;
let root: Root;
let zaznaczono: string[];

beforeEach(() => {
  zaznaczono = [];
  vi.spyOn(HTMLInputElement.prototype, 'select').mockImplementation(function (this: HTMLInputElement) {
    zaznaczono.push(this.id);
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const pole = (id: string) => host.querySelector<HTMLInputElement>(`#${id}`)!;
const mysz = (el: HTMLElement, typ: string) => el.dispatchEvent(new MouseEvent(typ, { bubbles: true, button: 0 }));
/** Jak w przeglądarce: naciśnięcie, `focus`, puszczenie, kliknięcie. */
const kliknij = (id: string) =>
  act(async () => {
    const el = pole(id);
    mysz(el, 'mousedown');
    el.focus();
    mysz(el, 'mouseup');
    mysz(el, 'click');
  });
const pokaz = (el: React.ReactElement) => act(async () => root.render(el));

describe('pierwsze wejście w pole liczby zaznacza całą liczbę', () => {
  it('kliknięcie zaznacza po postawieniu kursora przez mysz, a drugie już nie', async () => {
    await pokaz(<Input id="cena" type="number" defaultValue={0} />);
    await act(async () => { mysz(pole('cena'), 'mousedown'); pole('cena').focus(); });
    const poWejsciu = zaznaczono.length;
    await act(async () => { mysz(pole('cena'), 'click'); });
    expect(zaznaczono.length).toBe(poWejsciu + 1);

    zaznaczono = [];
    await kliknij('cena');
    expect(zaznaczono).toEqual([]);
  });

  it('po wyjściu i powrocie zaznacza znowu', async () => {
    await pokaz(<><Input id="a" type="number" defaultValue={1} /><Input id="b" type="number" defaultValue={0} /></>);
    await kliknij('a');
    await kliknij('b');
    zaznaczono = [];
    await kliknij('a');
    expect(new Set(zaznaczono)).toEqual(new Set(['a']));
  });

  it('wejście bez myszy (etykieta, pole z błędem) też zaznacza', async () => {
    await pokaz(<Input id="vat" type="number" defaultValue={0} />);
    await act(async () => pole('vat').focus());
    expect(zaznaczono).toEqual(['vat']);
  });

  it('powrót do okna przeglądarki nie zaznacza, więc pisanie idzie dalej od tego samego miejsca', async () => {
    await pokaz(<Input id="vat" type="number" defaultValue={0} />);
    await kliknij('vat');
    zaznaczono = [];
    // Okno traci focus: pole dostaje `blur`, ale zostaje aktywnym elementem strony.
    await act(async () => {
      pole('vat').dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      pole('vat').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(document.activeElement).toBe(pole('vat'));
    expect(zaznaczono).toEqual([]);
  });

  it('po powrocie do okna wejście z innego pola zaznacza', async () => {
    await pokaz(<><Input id="a" type="number" defaultValue={0} /><Input id="b" type="number" defaultValue={0} /></>);
    await kliknij('a');
    await act(async () => { pole('a').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    zaznaczono = [];
    await act(async () => { pole('a').dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: pole('b') })); });
    expect(zaznaczono).toEqual(['a']);
  });

  it.each([
    ['liczba', <Input key="p" id="p" type="number" defaultValue={5} />, true],
    ['kwota jako tekst', <Input key="p" id="p" inputMode="decimal" defaultValue="0,00" />, true],
    ['liczba w grupie pól', <InputGroupInput key="p" id="p" type="number" defaultValue={5} />, true],
    ['tekst z `zaznaczaj`', <Input key="p" id="p" inputMode="numeric" zaznaczaj defaultValue="14" />, true],
    ['NIP', <Input key="p" id="p" inputMode="numeric" defaultValue="1234567890" />, false],
    ['zwykły tekst', <Input key="p" id="p" defaultValue="Usługa" />, false],
  ])('%s', async (_nazwa, element, zaznacza) => {
    await pokaz(element);
    await kliknij('p');
    expect(zaznaczono.length > 0).toBe(zaznacza);
  });

  it('obsługa zdarzeń z formularza działa dalej', async () => {
    const wolane: string[] = [];
    await pokaz(
      <Input
        id="p" type="number" defaultValue={0}
        onMouseDown={() => wolane.push('mousedown')} onFocus={() => wolane.push('focus')}
        onClick={() => wolane.push('click')} onBlur={() => wolane.push('blur')}
      />,
    );
    await kliknij('p');
    await act(async () => pole('p').blur());
    expect(wolane).toEqual(['mousedown', 'focus', 'click', 'blur']);
  });
});

describe('liczba z zakresu w ustawieniach', () => {
  async function wpisz(wartosc: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole('godzina'), wartosc);
      pole('godzina').dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  let zapisana = 0;
  function Godzina() {
    const [h, setH] = useState(9);
    return <PoleZakresu id="godzina" min={6} max={18} value={h} onValue={(n) => { zapisana = n; setH(n); }} />;
  }

  it('12 wpisane cyfra po cyfrze zostaje 12, a nie 62 przycięte do 18', async () => {
    await pokaz(<Godzina />);
    await wpisz('1');
    expect(pole('godzina').value).toBe('1');
    await wpisz(`${pole('godzina').value}2`);
    expect([pole('godzina').value, zapisana]).toEqual(['12', 12]);
  });

  it('zajrzenie do innego okna w połowie wpisywania nie podmienia wpisanej cyfry', async () => {
    await pokaz(<Godzina />);
    await act(async () => pole('godzina').focus());
    await wpisz('1');
    await act(async () => { pole('godzina').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(pole('godzina').value).toBe('1');
  });

  it('puste pole zostawia ostatnią liczbę, a liczba spoza zakresu przycina się po wyjściu', async () => {
    await pokaz(<Godzina />);
    await act(async () => pole('godzina').focus());
    await wpisz('');
    expect(pole('godzina').value).toBe('');
    await act(async () => pole('godzina').blur());
    expect(pole('godzina').value).toBe('9');
    await act(async () => pole('godzina').focus());
    await wpisz('40');
    await act(async () => pole('godzina').blur());
    expect([pole('godzina').value, zapisana]).toEqual(['18', 18]);
  });
});
