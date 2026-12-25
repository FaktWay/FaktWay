// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-039: statystyki biura na liczbach przykładowych. Prawdziwe są strona, dostęp,
 * decyzja „przykład czy nie”, zestaw liczb i kalendarz; atrapą jest baza i flaga.
 */

type Odpowiedz = { data: unknown; error: { message: string } | null };

const h = vi.hoisted(() => ({
  biura: (() => ({ data: [], error: null })) as () => Odpowiedz,
  zapytania: [] as string[],
  /** Ostatni dzień, który zna kalendarz; `null`: prawdziwy kalendarz bez końca. */
  koniecKalendarza: null as string | null,
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@/lib/dashboard/moi-klienci', async (original) => {
  const prawdziwe = await original<typeof import('@/lib/dashboard/moi-klienci')>();
  const najblizszyTermin: typeof prawdziwe.najblizszyTermin = (dzis, opcje) => {
    const termin = prawdziwe.najblizszyTermin(dzis, opcje);
    return termin && h.koniecKalendarza !== null && termin.data > h.koniecKalendarza ? null : termin;
  };
  return { ...prawdziwe, najblizszyTermin };
});
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async () => ({ data: ['biuro-1'], error: null }),
    from: (tabela: string) => ({
      select: async (kolumny: string) => {
        h.zapytania.push(`${tabela}: ${kolumny}`);
        return h.biura();
      },
    }),
  }),
}));

const { default: Statystyki } = await import('@/app/(dashboard)/biuro/statystyki/page');
const { statystykiPrzykladowe, terminyPrzykladowe } = await import('@/lib/demo/biuro-statystyki');

const NAPIS = 'Liczby przykładowe';
const BEZ_POMIARU = 'Statystyki pojawią się po uruchomieniu pomiaru';
const biura = (...demo: boolean[]) => () => ({ data: demo.map((d) => ({ demo: d })), error: null });
const suma = (liczby: number[]) => liczby.reduce((a, b) => a + b, 0);

async function strona(miesiac = '2026-10'): Promise<HTMLElement> {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(await Statystyki({ searchParams: Promise.resolve({ miesiac }) }));
  return host;
}

/** Tekst, który słyszy czytnik ekranu: bez części oznaczonych `aria-hidden`. */
function dlaCzytnika(element: Element): string {
  const kopia = element.cloneNode(true) as Element;
  for (const ukryty of kopia.querySelectorAll('[aria-hidden="true"]')) ukryty.remove();
  return kopia.textContent!.replace(/\s+/g, ' ');
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z'), toFake: ['Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.biura = biura(true);
  h.zapytania = [];
  h.koniecKalendarza = null;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('kto widzi liczby przykładowe', () => {
  it.each([
    ['biuro z demo = false', biura(false)],
    ['pracownik biura demo i prawdziwego', biura(true, false)],
    ['bez wiersza biura', biura()],
    ['błąd odczytu', () => ({ data: null, error: { message: 'baza nie odpowiada' } })],
    ['wyjątek przy odczycie', () => { throw new Error('sieć'); }],
  ])('%s: komunikat i żadnej liczby', async (_opis, odpowiedz) => {
    h.biura = odpowiedz;
    const host = await strona();
    expect(host.textContent).toContain(BEZ_POMIARU);
    expect(host.textContent).not.toContain(NAPIS);
    expect(host.querySelector('[data-wykres]')).toBeNull();
    // Jedyna liczba na ekranie to rok wybranego miesiąca.
    expect(host.textContent!.match(/\d+/g)).toEqual(['2026']);
  });

  it('biuro z demo = true: napis stoi przed pierwszą liczbą, razem z danymi', async () => {
    const host = await strona();
    expect(h.zapytania).toEqual(['biura: demo']);
    // Nad napisem jest tylko nagłówek strony z miesiącem.
    expect(host.firstElementChild!.children).toHaveLength(2);
    const tekst = dlaCzytnika(host.firstElementChild!.lastElementChild!);
    expect(tekst).toContain(NAPIS);
    expect(tekst.indexOf(NAPIS)).toBeLessThan(tekst.search(/\d/));
    expect(host.querySelectorAll('[data-wykres]')).toHaveLength(3);
    expect(tekst).toContain('60 klientów');
    expect(tekst).not.toContain(BEZ_POMIARU);
  });
});

describe('spójność liczb', () => {
  const dane = statystykiPrzykladowe('2026-12-10');

  it('każdy podział klientów daje 60', () => {
    expect(dane.klienci).toBe(60);
    expect(suma(dane.etapy.map((e) => e.klienci))).toBe(60);
    expect(suma(dane.zespol.map((p) => p.klienci))).toBe(60);
    expect(suma(dane.czas.map((c) => c.klienci))).toBe(60);
  });

  it('zatwierdzone miesiące zespołu to klienci na etapie „Zatwierdzony”', () => {
    expect(suma(dane.zespol.map((p) => p.zatwierdzone))).toBe(dane.zatwierdzone);
    expect(dane.etapy.find((e) => e.nazwa === 'Zatwierdzony')?.klienci).toBe(dane.zatwierdzone);
    for (const p of dane.zespol) expect(p.zatwierdzone).toBeLessThanOrEqual(p.klienci);
  });

  it('średni czas na klienta wynika z czasu obu rodzajów klientów', () => {
    expect(dane.sredniCzasMin * dane.klienci).toBe(suma(dane.czas.map((c) => c.klienci * c.minutNaKlienta)));
  });

  it('braki spółek i działalności mieszczą się w liczbie klientów danego rodzaju, terminy też', () => {
    const rodzaj = (nazwa: string) => dane.czas.find((c) => c.nazwa === nazwa)!.klienci;
    const etap = (nazwa: string) => dane.etapy.find((e) => e.nazwa === nazwa)!.klienci;
    expect(etap('Brak dokumentów')).toBeLessThanOrEqual(rodzaj('Spółki'));
    // Spółki nikt nie zatwierdza i nie wysyła jej kwot (Z-117).
    expect(etap('Do ponownego zatwierdzenia') + etap('Do wysłania')).toBeLessThanOrEqual(rodzaj('Działalności'));
    expect(dane.terminy!.length).toBeGreaterThan(0);
    for (const t of dane.terminy!) expect(t.klienci).toBeLessThanOrEqual(rodzaj('Działalności'));
  });

  it('osoby bez imion, a na ekranie bez kwot pieniężnych', async () => {
    expect(dane.zespol.map((p) => p.nazwa)).toEqual(dane.zespol.map((_, i) => `Pracownik ${i + 1}`));
    expect((await strona()).textContent).not.toMatch(/zł|PLN|opłacaln/i);
  });
});

describe('terminy z najbliższych 14 dni', () => {
  const opisy = (dzis: string) => terminyPrzykladowe(dzis)?.map((t) => `${t.data} ${t.nazwa} ${t.klienci}`);

  it('daty są z kalendarza, po przesunięciu z dni wolnych', () => {
    // 20.12.2026 to niedziela, a 25.12 święto, po którym jest sobota i niedziela.
    expect(opisy('2026-12-14')).toEqual(['2026-12-21 ZUS i podatek dochodowy 48', '2026-12-28 VAT i JPK_V7M 36']);
    expect(opisy('2026-12-15')).toEqual(opisy('2026-12-14'));
  });

  it('dzień terminu i czternasty dzień się liczą, piętnasty już nie', () => {
    expect(opisy('2026-12-21')).toHaveLength(2);
    expect(opisy('2026-12-22')).toEqual(['2026-12-28 VAT i JPK_V7M 36']);
    expect(opisy('2026-12-07')).toEqual(['2026-12-21 ZUS i podatek dochodowy 48']);
    expect(opisy('2026-12-06')).toEqual([]);
  });

  it('bez dat w kalendarzu nie twierdzi, że terminów nie ma', () => {
    expect(terminyPrzykladowe('2019-03-10')).toBeNull();
  });

  it('kalendarz kończy się w środku 14 dni: niepełna lista nie udaje pełnej', async () => {
    h.koniecKalendarza = '2026-12-22';
    expect(terminyPrzykladowe('2026-12-14')).toBeNull();
    vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
    const tekst = (await strona()).textContent;
    expect(tekst).toContain('Kalendarz nie ma jeszcze dat na ten czas.');
    expect(tekst).not.toContain('21.12.2026');
  });

  it('kalendarz kończy się po czternastym dniu: lista jest pełna', () => {
    h.koniecKalendarza = '2026-12-21';
    // Ostatni termin w oknie wypada czternastego dnia, więc dalej nie ma o co pytać.
    expect(opisy('2026-12-07')).toEqual(['2026-12-21 ZUS i podatek dochodowy 48']);
  });

  it('ekran odróżnia brak terminów od braku dat', async () => {
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    expect((await strona()).textContent).toContain('W najbliższych 14 dniach nie ma miesięcznych terminów ZUS, podatku dochodowego ani VAT.');
    vi.setSystemTime(new Date('2019-03-10T12:00:00Z'));
    const tekst = (await strona()).textContent;
    expect(tekst).toContain('Kalendarz nie ma jeszcze dat na ten czas.');
    expect(tekst).not.toContain('W najbliższych 14 dniach');
  });

  it('dzień liczy się w Warszawie', async () => {
    // 23:30 UTC 28.12 to już 29.12 w Warszawie: termin 28.12 minął.
    vi.setSystemTime(new Date('2026-12-28T23:30:00Z'));
    expect((await strona()).textContent).not.toContain('28.12.2026');
  });
});

describe('dostępność i telefon', () => {
  it('każdy wykres ma nazwę, a jego słupki są opisane tekstem', async () => {
    const dane = statystykiPrzykladowe('2026-12-23');
    const wykresy = [...(await strona()).querySelectorAll('[data-wykres]')];
    const oczekiwane = [
      dane.etapy.map((e) => [e.nazwa, String(e.klienci)]),
      dane.zespol.map((p) => [p.nazwa, `${p.zatwierdzone} z ${p.klienci} zatwierdzonych`]),
      dane.czas.map((c) => [c.nazwa, `${c.minutNaKlienta} min`]),
    ];
    wykresy.forEach((wykres, i) => {
      const id = wykres.getAttribute('aria-labelledby')!;
      expect(wykres.closest('section')!.querySelector(`#${id}`)?.textContent).toBeTruthy();
      const wiersze = [...wykres.querySelectorAll('li')];
      expect(wiersze).toHaveLength(oczekiwane[i]!.length);
      wiersze.forEach((wiersz, j) => {
        expect(wiersz.querySelectorAll('[data-slupek][aria-hidden="true"]')).toHaveLength(1);
        for (const fragment of oczekiwane[i]![j]!) expect(dlaCzytnika(wiersz)).toContain(fragment);
      });
    });
  });

  it('375 px: jedna kolumna, zawijane wiersze i żadnej szerokości na sztywno', async () => {
    // jsdom nie liczy układu; pomiar w przeglądarce jest w docs/budowa/postep/Z-039.md.
    const host = await strona();
    const klasy = [...host.querySelectorAll('[class]')].flatMap((e) => e.getAttribute('class')!.split(/\s+/));
    expect(klasy.filter((k) => /^(min-)?w-(\d|\[)/.test(k) && !/^min-w-0$/.test(k))).toEqual([]);
    expect(klasy).not.toContain('whitespace-nowrap');
    expect(klasy.filter((k) => /^grid-cols-/.test(k) && k !== 'grid-cols-1')).toEqual([]);
    for (const wiersz of host.querySelectorAll('[data-wykres] li > div:first-child, [data-terminy] li')) {
      expect(wiersz.classList).toContain('flex-wrap');
    }
  });
});
