// @vitest-environment jsdom
import { act, isValidElement, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Kreator ustawień podatkowych i jego strona (plan księgowości JDG, K2).
 * Strona: 404 poza pilotażem, dane z profilu, status VAT tylko pokazany.
 * Kreator: walidacja tym samym schematem co akcja, stawka tylko przy
 * ryczałcie, bez podpowiadania, tryb tylko do odczytu dla członka firmy.
 */

const mocks = vi.hoisted(() => ({
  akcja: vi.fn(),
  skladki: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  wlaczony: true,
  wersje: [] as unknown[],
  rola: 'owner',
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }));
vi.mock('@/app/actions/ksiegowosc-profil', () => ({ zapiszProfilPodatkowyAction: mocks.akcja, zapiszSkladkiZusAction: mocks.skladki }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('@/lib/supabase/page-context', () => ({
  getPageContext: async () => ({ supabase: {}, tenantId: 'firma-1', role: mocks.rola }),
}));
vi.mock('@/lib/ksiegowosc/wylacznik', () => ({ czyKsiegowoscWlaczona: async () => ({ wlaczony: mocks.wlaczony }) }));
vi.mock('@/lib/format/warsaw-date', () => ({ todayInWarsaw: () => '2027-03-10' }));
vi.mock('@/lib/invoices/vat-exemption', () => ({ readTenantVatExemption: async () => null }));
vi.mock('@/lib/invoices/business-start', () => ({ readTenantBusinessStart: async () => null }));
vi.mock('@/lib/ksiegowosc/profil', async (orig) => ({
  ...(await orig<typeof import('@/lib/ksiegowosc/profil')>()),
  czytajWersjeProfilu: async () => mocks.wersje,
}));

const { FirmaKarty } = await import('@/components/dashboard/firma-karty');
const { zWiersza } = await import('@/lib/ksiegowosc/profil');
const { default: UstawieniaPodatkowePage } = await import('@/app/(dashboard)/reports/ustawienia-podatkowe/page');
const { UstawieniaPodatkoweForm } = await import('@/components/ksiegowosc/ustawienia-podatkowe-form');

const WERSJA = {
  id: 'p1',
  validFrom: '2027-01-01',
  forma: 'ryczalt' as const,
  stawkaDomyslna: 1200,
  zusEtap: 'pelny' as const,
  zusOd: null,
  chorobowe: true,
  nrsZus: null,
  najem: false,
  inneOsoby: 'nie' as const,
  wylaczenieUlg: null,
  wyzszaPodstawa: 'nie' as const,
  inneTytuly: 'nie' as const,
  najnizszaPensja: null,
  miesiacWieku: '2026-10',
};

function elementy(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((dziecko) => elementy(dziecko, out));
  else if (isValidElement(node)) {
    out.push(node);
    elementy((node.props as { children?: ReactNode }).children, out);
  }
  return out;
}

let root: Root | null = null;
let kontener: HTMLDivElement;

function pokaz(props: Partial<Parameters<typeof UstawieniaPodatkoweForm>[0]> = {}) {
  const wersje = props.poczatkowa ? [props.poczatkowa] : [];
  kontener = document.createElement('div');
  document.body.append(kontener);
  root = createRoot(kontener);
  act(() => {
    root!.render(
      <FirmaKarty id="firma-karty"><UstawieniaPodatkoweForm wersje={wersje} poczatkowa={null} domyslnyOd="2027-01-01" canEdit statusVat="Czynny podatnik VAT" {...props} /></FirmaKarty>,
    );
  });
}

function kliknij(element: Element | null | undefined) {
  if (!element) throw new Error('brak elementu');
  act(() => {
    (element as HTMLElement).click();
  });
}

const przycisk = (tekst: string) => [...kontener.querySelectorAll('button')].find((b) => b.textContent?.trim() === tekst);
const potwierdzZakres = () => kliknij(kontener.querySelector('#profil-zakres'));
const radio = (etykieta: string) =>
  [...kontener.querySelectorAll('label')].find((l) => l.textContent?.includes(etykieta))?.querySelector('[role="radio"]');

beforeEach(() => {
  mocks.akcja.mockReset().mockResolvedValue({ success: true, wersja: WERSJA });
  mocks.skladki.mockReset().mockResolvedValue({ success: true, wersja: WERSJA });
  mocks.toastError.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.wlaczony = true;
  mocks.wersje = [];
  mocks.rola = 'owner';
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('strona ustawień podatkowych', () => {
  it('firma poza pilotażem dostaje 404', async () => {
    mocks.wlaczony = false;
    await expect(UstawieniaPodatkowePage()).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('bez profilu: kreator z domyślnym 1 stycznia, bez historii', async () => {
    const drzewo = await UstawieniaPodatkowePage();
    const kreator = elementy(drzewo).find((el) => el.type === UstawieniaPodatkoweForm)!;
    expect(kreator.props).toMatchObject({ poczatkowa: null, domyslnyOd: '2027-01-01', canEdit: true, statusVat: 'Czynny podatnik VAT' });
    expect(renderToStaticMarkup(drzewo)).not.toContain('Historia ustawień');
  });

  it('z profilem: bieżąca wersja w kreatorze i historia; członek firmy bez edycji', async () => {
    mocks.wersje = [WERSJA];
    mocks.rola = 'member';
    const drzewo = await UstawieniaPodatkowePage();
    const kreator = elementy(drzewo).find((el) => el.type === UstawieniaPodatkoweForm)!;
    expect(kreator.props).toMatchObject({ poczatkowa: WERSJA, domyslnyOd: '2027-01-01', canEdit: false });
    const html = renderToStaticMarkup(drzewo);
    expect(html).toContain('Historia ustawień');
    expect(html).toContain('od 01.01.2027');
    expect(html).toContain('Pełne składki, z chorobowym, inne osoby w ZUS: nie, podstawa składek wyższa niż najniższa: nie');
  });

  it.each([
    ['owner', true, false],
    ['admin', true, false],
    ['accountant', false, true],
    ['member', false, false],
  ])('rola %s: wszystko %s, same składki %s', async (rola, canEdit, tylkoSkladki) => {
    mocks.wersje = [WERSJA];
    mocks.rola = rola;
    const kreator = elementy(await UstawieniaPodatkowePage()).find((el) => el.type === UstawieniaPodatkoweForm)!;
    expect(kreator.props).toMatchObject({ canEdit, tylkoSkladki });
  });

  it('kreator mówi o zakresie v1 i prosi o potwierdzenie', async () => {
    const html = renderToStaticMarkup(await UstawieniaPodatkowePage());
    expect(html).toContain('JPK_V7M');
    expect(html).toContain('nie zgłasza do ZUS innych osób');
    expect(html).not.toContain('nie płaci składek z Małego ZUS Plus');
    expect(html).toContain('Moje rozliczenie mieści się w zakresie modułu');
  });
});

/**
 * Z-110: strona z wersjami z „bazy” w pamięci. Akcje z atrapy robią to, co prawdziwe: właściciel zapisuje całą
 * wersję po dniu, a u księgowej reszta pól przychodzi z wersji obowiązującej w tym dniu (00255).
 */
describe('dzień w „Obowiązują od” a wczytana wersja', () => {
  type Wersja = import('@/lib/ksiegowosc/profil').WersjaProfilu;
  // Zmyślone numery z poprawną sumą kontrolną, inny w każdej wersji.
  const RACHUNEK_STYCZNIA = '16600000020260000000000001';
  const RACHUNEK_CZERWCA = '86600000020260000000000002';
  const STYCZEN: Wersja = {
    id: 'w1', validFrom: '2026-01-01', forma: 'ryczalt', stawkaDomyslna: 1200, zusEtap: 'preferencyjny', zusOd: '2025-07-01',
    chorobowe: false, najem: false, inneOsoby: null, wylaczenieUlg: 'nie', wyzszaPodstawa: 'nie', inneTytuly: 'nie', najnizszaPensja: null, miesiacWieku: null, nrsZus: RACHUNEK_STYCZNIA,
  };
  const CZERWIEC: Wersja = {
    id: 'w2', validFrom: '2026-06-01', forma: 'ryczalt', stawkaDomyslna: 850, zusEtap: 'pelny', zusOd: null,
    chorobowe: true, najem: true, inneOsoby: 'nie', wylaczenieUlg: null, wyzszaPodstawa: 'nie', inneTytuly: 'nie', najnizszaPensja: null, miesiacWieku: '2031-02', nrsZus: RACHUNEK_CZERWCA,
  };
  const baza = () => mocks.wersje as Wersja[];
  const wersjaOd = (dzien: string) => baza().find((w) => w.validFrom === dzien);
  const zapiszWBazie = (w: Wersja) => {
    mocks.wersje = [...baza().filter((x) => x.validFrom !== w.validFrom), w].sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    return { success: true, wersja: w };
  };

  const rysuj = async () => {
    const strona = await UstawieniaPodatkowePage();
    await act(async () => root!.render(strona));
  };
  async function otworz(rola: string, ...wersje: Wersja[]) {
    mocks.rola = rola;
    mocks.wersje = wersje;
    mocks.akcja.mockImplementation(async ({ zakresV1: _zakres, ...pola }) => zapiszWBazie({ id: `od-${pola.validFrom}`, ...pola }));
    mocks.skladki.mockImplementation(async (pola) => {
      const obowiazuje = baza().filter((w) => w.validFrom <= pola.validFrom).at(-1)!;
      return zapiszWBazie({ ...obowiazuje, id: `od-${pola.validFrom}`, ...pola });
    });
    kontener = document.createElement('div');
    document.body.append(kontener);
    root = createRoot(kontener);
    await rysuj();
  }
  const pole = (id: string) => kontener.querySelector<HTMLInputElement>(`#${id}`)!;
  const wpisz = (id: string, wartosc: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole(id), wartosc);
      pole(id).dispatchEvent(new Event('input', { bubbles: true }));
    });
  const dzien = (wartosc: string) => wpisz('profil-od', wartosc);
  const wybrane = (grupa: string) =>
    kontener.querySelector(`[aria-labelledby="profil-${grupa}"] [role="radio"][aria-checked="true"]`)?.closest('label')?.textContent ?? null;
  const zaznacz = (grupa: string, etykieta: string) =>
    kliknij(
      [...kontener.querySelectorAll(`[aria-labelledby="profil-${grupa}"] label`)].find((l) => l.textContent?.startsWith(etykieta))?.querySelector('[role="radio"]'),
    );
  const wlaczony = (id: string) => kontener.querySelector<HTMLInputElement>(`input#${id}`)?.checked ?? null;
  /** Wszystko, co widać w polach, także te, których przy danej formie albo etapie nie ma (`null`). */
  const pola = () => ({
    forma: wybrane('forma'), stawka: wybrane('stawka')?.split('%')[0] ?? null, najem: wlaczony('profil-najem'),
    etap: ['Ulga na start', 'Składki preferencyjne', 'Mały ZUS plus', 'Pełne składki', 'Etat obok działalności'].find((e) => wybrane('zus')?.startsWith(e)) ?? null,
    etapOd: pole('profil-zus-od').value, chorobowe: wlaczony('profil-chorobowe'),
    inneOsoby: wybrane('inneOsoby'), wylaczenieUlg: wybrane('wylaczenieUlg'), rachunek: pole('profil-nrs').value,
  });
  const RYCZALT = 'Ryczałt od przychodów ewidencjonowanych';
  const POLA_STYCZNIA = {
    forma: RYCZALT, stawka: '12 ', najem: false, etap: 'Składki preferencyjne', etapOd: '2025-07-01', chorobowe: false,
    inneOsoby: null, wylaczenieUlg: 'Nie', rachunek: RACHUNEK_STYCZNIA,
  };
  const POLA_CZERWCA = {
    forma: RYCZALT, stawka: '8,5 ', najem: true, etap: 'Pełne składki', etapOd: '', chorobowe: true,
    inneOsoby: 'Nie', wylaczenieUlg: null, rachunek: RACHUNEK_CZERWCA,
  };
  const zdanie = () => kontener.querySelector('#profil-od-wersja')?.textContent ?? null;
  /** Zapis i odświeżenie strony, które w aplikacji robi `revalidatePath`. */
  const zapisz = async () => {
    await act(async () => przycisk('Zapisz')!.click());
    await rysuj();
  };

  it('dzień wcześniejszej wersji wczytuje jej pola, a zapis samej odpowiedzi nie podmienia stawki ani składek', async () => {
    await otworz('owner', STYCZEN, CZERWIEC);
    expect(pola()).toEqual(POLA_CZERWCA);

    dzien('2026-01-01');
    expect(pola()).toEqual(POLA_STYCZNIA);

    zaznacz('inneOsoby', 'Nie');
    potwierdzZakres();
    await zapisz();
    expect(mocks.akcja).toHaveBeenCalledTimes(1);
    expect(baza()).toEqual([{ ...STYCZEN, id: 'od-2026-01-01', inneOsoby: 'nie' }, CZERWIEC]);
  });

  it('dzień między wersjami wczytuje wcześniejszą, a zapis tworzy z niej nową', async () => {
    await otworz('owner', { ...STYCZEN, inneOsoby: 'nie' }, CZERWIEC);
    dzien('2026-03-01');
    expect(pola()).toEqual({ ...POLA_STYCZNIA, inneOsoby: 'Nie' });

    potwierdzZakres();
    await zapisz();
    expect(baza()).toEqual([
      { ...STYCZEN, inneOsoby: 'nie' },
      { ...STYCZEN, id: 'od-2026-03-01', validFrom: '2026-03-01', inneOsoby: 'nie' },
      CZERWIEC,
    ]);

    // Po zapisie wczytana jest nowa wersja: dzień z jej okresu nie rusza pól, a dzień sprzed niej wczytuje styczeń.
    expect(zdanie()).toBe('Wczytane są ustawienia od 01.03.2026. Zapis je poprawi.');
    zaznacz('stawka', '15 %');
    dzien('2026-04-01');
    expect(pola().stawka).toBe('15 ');
    dzien('2026-02-01');
    expect(pola().stawka).toBe('12 ');
  });

  it('dzień z okresu wczytanej wersji zostawia pola i wpisane już zmiany', async () => {
    await otworz('owner', STYCZEN, CZERWIEC);
    zaznacz('stawka', '15 %');
    wpisz('profil-nrs', '11 2222');
    dzien('2026-09-01');
    expect(pola()).toEqual({ ...POLA_CZERWCA, stawka: '15 ', rachunek: '11 2222' });
  });

  it.each([
    ['rok wpisywany cyfra po cyfrze', ['0002-06-01', '0020-06-01', '0202-06-01', '2026-06-01']],
    ['puste pole', ['']],
    ['dzień sprzed pierwszej wersji', ['2026-01-15']],
    ['dzień sprzed początku modułu', ['2025-12-31']],
  ])('%s: pola i wpisane zmiany zostają', async (_nazwa, dni) => {
    await otworz('owner', { ...STYCZEN, validFrom: '2026-02-01' }, CZERWIEC);
    zaznacz('stawka', '15 %');
    for (const d of dni) {
      dzien(d);
      expect(pola()).toEqual({ ...POLA_CZERWCA, stawka: '15 ' });
    }
  });

  it('rok z cyfrą za dużo nie wczytuje późniejszej wersji', async () => {
    await otworz('owner', STYCZEN, CZERWIEC);
    dzien('2026-01-01');
    dzien('20260-01-01');
    expect(pola()).toEqual(POLA_STYCZNIA);
  });

  it('miesiąc wpisywany cyfra po cyfrze: powrót do wersji oddaje wpisane w niej zmiany', async () => {
    await otworz('owner', { ...STYCZEN, inneOsoby: 'nie' }, CZERWIEC);
    zaznacz('stawka', '15 %');
    // „10” w polu miesiąca przeglądarka podaje najpierw jako styczeń.
    dzien('2026-01-01');
    expect(pola()).toEqual({ ...POLA_STYCZNIA, inneOsoby: 'Nie' });
    dzien('2026-10-01');
    expect(pola()).toEqual({ ...POLA_CZERWCA, stawka: '15 ' });
  });

  it('po zapisie innej wersji niezapisane zmiany tej nie wracają: w polach jest to, co w bazie', async () => {
    await otworz('owner', { ...STYCZEN, inneOsoby: 'nie' }, CZERWIEC);
    zaznacz('stawka', '15 %');
    dzien('2026-01-01');
    potwierdzZakres();
    await zapisz();
    dzien('2026-06-01');
    expect(pola()).toEqual(POLA_CZERWCA);
    expect(wersjaOd('2026-06-01')).toEqual(CZERWIEC);
  });

  it('komunikaty przy polach znikają razem z wartościami, których dotyczyły', async () => {
    await otworz('owner', STYCZEN, { ...CZERWIEC, inneOsoby: null });
    potwierdzZakres();
    kliknij(przycisk('Zapisz'));
    expect(kontener.querySelector('#blad-inneOsoby')).not.toBeNull();
    dzien('2026-01-01');
    expect(kontener.querySelector('[id^="blad-"]')).toBeNull();
  });

  it('księgowa: dzień wcześniejszej wersji pokazuje jej składki, a zapis nie wpisuje tam pełnych', async () => {
    await otworz('accountant', STYCZEN, CZERWIEC);
    dzien('2026-01-01');
    expect(pola()).toEqual(POLA_STYCZNIA);

    zaznacz('inneOsoby', 'Nie');
    await zapisz();
    expect(mocks.skladki).toHaveBeenCalledTimes(1);
    expect(baza()).toEqual([{ ...STYCZEN, id: 'od-2026-01-01', inneOsoby: 'nie' }, CZERWIEC]);
  });

  describe('zdanie pod dniem', () => {
    const STYCZEN_Z_ODPOWIEDZIA = { ...STYCZEN, validFrom: '2026-02-01', inneOsoby: 'nie' as const };
    const WCZYTANY_CZERWIEC = 'Wczytane są ustawienia od 01.06.2026.';

    it.each([
      ['owner', '2026-06-01', `${WCZYTANY_CZERWIEC} Zapis je poprawi.`],
      ['owner', '2026-09-01', `${WCZYTANY_CZERWIEC} Zapis ich nie zmieni i utworzy nową wersję od 01.09.2026.`],
      ['owner', '2026-02-01', 'Wczytane są ustawienia od 01.02.2026. Zapis je poprawi.'],
      ['owner', '2026-03-01', 'Wczytane są ustawienia od 01.02.2026. Zapis ich nie zmieni i utworzy nową wersję od 01.03.2026.'],
      ['owner', '2026-01-01', `${WCZYTANY_CZERWIEC} Zapis ich nie zmieni i utworzy nową wersję od 01.01.2026.`],
      ['accountant', '2026-02-01', 'Wczytane są ustawienia od 01.02.2026. Zapis je poprawi.'],
      ['accountant', '2026-03-01', 'Wczytane są ustawienia od 01.02.2026. Zapis ich nie zmieni i utworzy nową wersję od 01.03.2026.'],
    ])('%s, %s: zapowiada to, co robi zapis', async (rola, od, tekst) => {
      await otworz(rola, STYCZEN_Z_ODPOWIEDZIA, CZERWIEC);
      dzien(od);
      expect(zdanie()).toBe(tekst);

      const przed = baza();
      if (rola === 'owner') potwierdzZakres();
      await zapisz();
      const nowa = !przed.some((w) => w.validFrom === od);
      expect(tekst.includes('utworzy nową')).toBe(nowa);
      expect(baza()).toHaveLength(przed.length + (nowa ? 1 : 0));
      expect(baza().filter((w) => w.validFrom !== od)).toEqual(przed.filter((w) => w.validFrom !== od));
    });

    it.each(['', '0202-06-01', '2025-12-31'])('dzień „%s”, którego zapis nie przyjmie: tylko to, co wczytane', async (od) => {
      await otworz('owner', STYCZEN_Z_ODPOWIEDZIA, CZERWIEC);
      dzien(od);
      expect(zdanie()).toBe(WCZYTANY_CZERWIEC);
      potwierdzZakres();
      await zapisz();
      expect(mocks.akcja).not.toHaveBeenCalled();
    });

    it('księgowa i dzień sprzed pierwszej wersji: zdanie mówi, od kiedy zapis jest możliwy', async () => {
      await otworz('accountant', STYCZEN_Z_ODPOWIEDZIA, CZERWIEC);
      dzien('2026-01-01');
      expect(zdanie()).toContain('zaczynają się 01.02.2026');
      expect(zdanie()).not.toContain('utworzy nową');
    });

    it('zmiana formy, którą zapis odrzuci: zdanie podaje odmowę zamiast obiecywać zapis', async () => {
      await otworz('owner', { ...STYCZEN_Z_ODPOWIEDZIA, validFrom: '2026-01-01' }, CZERWIEC);
      dzien('2026-09-01');
      zaznacz('forma', 'Skala podatkowa');
      expect(zdanie()).toMatch(/^Wczytane są ustawienia od 01\.06\.2026\. Forma opodatkowania zmienia się tylko od 1 stycznia/);
      expect(zdanie()).toContain('może obowiązywać od 01.01.2027');
      expect(zdanie()).not.toContain('Zapis');
      zaznacz('forma', RYCZALT);
      expect(zdanie()).toContain('utworzy nową wersję od 01.09.2026');
    });

    it('odmowa przy dniu zastępuje zdanie', async () => {
      await otworz('owner', STYCZEN_Z_ODPOWIEDZIA, CZERWIEC);
      mocks.akcja.mockResolvedValue({ success: false, error: 'Forma opodatkowania zmienia się tylko od 1 stycznia.', pole: 'validFrom' });
      dzien('2026-03-01');
      potwierdzZakres();
      await zapisz();
      expect(kontener.querySelector('#blad-validFrom')).not.toBeNull();
      expect(zdanie()).toBeNull();
    });

    it('firma bez ustawień: pola puste jak dotąd, a zapis tworzy pierwszą wersję', async () => {
      await otworz('owner');
      const PUSTE = { forma: null, stawka: null, najem: null, etap: null, etapOd: '', chorobowe: null, inneOsoby: null, wylaczenieUlg: null, rachunek: '' };
      expect(pola()).toEqual(PUSTE);
      expect(zdanie()).toBe('Zapis utworzy pierwszą wersję ustawień, od 01.01.2027.');
      zaznacz('forma', 'Skala podatkowa');
      dzien('2026-05-01');
      expect(pola()).toEqual({ ...PUSTE, forma: 'Skala podatkowa' });
      dzien('');
      expect(zdanie()).toBeNull();
    });

    it('firma z jedną wersją: każdy dzień zostawia jej pola', async () => {
      await otworz('owner', CZERWIEC);
      for (const od of ['2026-06-01', '2026-12-01', '2026-01-01', '2027-01-01']) {
        dzien(od);
        expect(pola()).toEqual(POLA_CZERWCA);
      }
    });

    it('member nie zapisuje, więc zdania nie ma', async () => {
      await otworz('member', STYCZEN_Z_ODPOWIEDZIA, CZERWIEC);
      expect(zdanie()).toBeNull();
    });

    it('NZ-TRESC-04: zdania bez trybu rozkazującego i długich myślników', async () => {
      // Te same zasady co w tests/filtr/niezmienniki/braki.test.ts.
      const ZAKAZANE = /(?<![\p{L}])(?:zapłać\p{L}*|musisz|powinieneś|powinnaś|należy|zalecamy|radzimy|wybierz\p{L}*|lepiej|uzupełnij|sprawdź|dodaj|wpisz|zmień|przejdź|zapisz|ustaw|podaj|popraw|zaznacz)(?![\p{L}])/iu;
      const zdania = new Set<string>();
      for (const [rola, ...wersje] of [['owner'], ['owner', STYCZEN_Z_ODPOWIEDZIA, CZERWIEC], ['accountant', STYCZEN_Z_ODPOWIEDZIA, CZERWIEC]] as const) {
        await otworz(rola, ...wersje);
        for (const od of ['2026-01-01', '2026-02-01', '2026-03-01', '']) {
          dzien(od);
          if (zdanie()) zdania.add(zdanie()!);
        }
        act(() => root?.unmount());
        kontener.remove();
      }
      expect(zdania.size).toBeGreaterThan(5);
      for (const z of zdania) {
        expect(z).not.toMatch(ZAKAZANE);
        expect(z).not.toMatch(/[—–]/);
      }
    });
  });
});

describe('kreator', () => {
  it('bez wybranej formy nie wysyła i mówi, czego brakuje', async () => {
    pokaz();
    kliknij(przycisk('Zapisz'));
    expect(mocks.akcja).not.toHaveBeenCalled();
    expect(kontener.textContent).toContain('Brak formy opodatkowania.');
  });

  it('bez potwierdzenia zakresu nie wysyła i pokazuje błąd przy polu', () => {
    pokaz({ poczatkowa: WERSJA });
    kliknij(przycisk('Zapisz'));
    expect(mocks.akcja).not.toHaveBeenCalled();
    expect(kontener.querySelector('#blad-zakresV1')?.textContent).toContain('zakresie modułu');
    potwierdzZakres();
    expect(kontener.querySelector('#blad-zakresV1')).toBeNull();
  });

  it('komunikat przy polu znika, gdy klient je poprawi; inne zostają', () => {
    pokaz();
    kliknij(przycisk('Zapisz'));
    expect(kontener.textContent).toContain('Brak formy opodatkowania.');
    kliknij(radio('Skala podatkowa'));
    expect(kontener.textContent).not.toContain('Brak formy opodatkowania.');
    expect(kontener.textContent).toContain('Brak rodzaju składek ZUS.');
  });

  it('stawki ryczałtu dopiero przy ryczałcie, z odnośnikiem do podatki.gov.pl i bez dobierania', () => {
    pokaz();
    expect(kontener.textContent).not.toContain('Stawka ryczałtu');
    kliknij(radio('Ryczałt od przychodów ewidencjonowanych'));
    expect(kontener.textContent).toContain('Stawka ryczałtu');
    expect(kontener.textContent).toContain('FaktWay jej nie dobiera');
    expect(kontener.querySelectorAll('[aria-labelledby="profil-stawka"] [role="radio"]')).toHaveLength(8);
    expect(kontener.querySelector('a[href="https://podatki.gov.pl/podatki-firmowe/pit/stawki-i-limity/"]')).not.toBeNull();
  });

  it('pełny profil idzie do akcji tym samym kształtem co schemat', async () => {
    pokaz({ poczatkowa: WERSJA });
    potwierdzZakres();
    await act(async () => {
      przycisk('Zapisz')!.click();
    });
    expect(mocks.akcja).toHaveBeenCalledWith({
      validFrom: '2027-01-01',
      forma: 'ryczalt',
      stawkaDomyslna: 1200,
      zusEtap: 'pelny',
      zusOd: null,
      chorobowe: true,
      najem: false,
      nrsZus: null,
      inneOsoby: 'nie',
      wylaczenieUlg: null,
      wyzszaPodstawa: 'nie',
      inneTytuly: 'nie',
      najnizszaPensja: null,
      miesiacWieku: '2026-10',
      zakresV1: true,
    }, 'firma-karty');
    expect(mocks.toastSuccess).toHaveBeenCalled();
  });

  it('odmowa akcji pokazuje komunikat przy polu', async () => {
    mocks.akcja.mockResolvedValueOnce({ success: false, error: 'Forma opodatkowania zmienia się tylko od 1 stycznia.', pole: 'validFrom' });
    pokaz({ poczatkowa: WERSJA });
    potwierdzZakres();
    await act(async () => {
      przycisk('Zapisz')!.click();
    });
    expect(mocks.toastError).toHaveBeenCalledWith('Forma opodatkowania zmienia się tylko od 1 stycznia.');
    expect(kontener.querySelector('#blad-validFrom')?.textContent).toContain('1 stycznia');
  });

  it('chorobowe tylko przy składkach społecznych', () => {
    pokaz({ poczatkowa: { ...WERSJA, zusEtap: 'etat_obok' } });
    expect(kontener.textContent).not.toContain('Dobrowolne ubezpieczenie chorobowe');
    kliknij(radio('Pełne składki'));
    expect(kontener.textContent).toContain('Dobrowolne ubezpieczenie chorobowe');
  });

  const grupa = (pole: string) => kontener.querySelector(`[aria-labelledby="profil-${pole}"]`);
  const odpowiedz = (pole: string, etykieta: string) =>
    kliknij([...(grupa(pole)?.querySelectorAll('label') ?? [])].find((l) => l.textContent === etykieta)?.querySelector('[role="radio"]'));

  const WSZYSTKIE_PYTANIA = ['inneOsoby', 'wylaczenieUlg', 'wyzszaPodstawa', 'inneTytuly', 'najnizszaPensja'];
  const poleWieku = () => kontener.querySelector<HTMLInputElement>('#profil-miesiacWieku');
  const wpiszWiek = (wartosc: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(poleWieku()!, wartosc);
      poleWieku()!.dispatchEvent(new Event('input', { bubbles: true }));
    });

  // Z-155 (R-0047-v2): opis mówi to samo co liczenie, więc klient wpisze dobrą datę następnego rodzaju składek.
  it('ulga na start: opis długości ulgi i pierwszy dzień składek przy polu z datą', () => {
    pokaz();
    expect(radio('Ulga na start')!.closest('label')!.textContent).toBe(
      'Ulga na startBez składek społecznych: przy starcie 1. dnia miesiąca przez 6 miesięcy razem z nim, ' +
        'a w innym dniu przez resztę tego miesiąca i 6 następnych. Składka zdrowotna jest płatna.',
    );
    const pole = kontener.querySelector('#profil-zus-od')!.closest('[data-slot="field"]')!;
    expect(pole.textContent).toContain('Po uldze na start składki społeczne zaczynają się 1. dnia miesiąca.');
  });

  it.each([
    ['Ulga na start', 'ulga_na_start', ['inneOsoby', 'wylaczenieUlg']],
    ['Składki preferencyjne', 'preferencyjny', ['inneOsoby', 'wylaczenieUlg', 'wyzszaPodstawa', 'inneTytuly']],
    ['Mały ZUS plus', 'maly_zus_plus', ['inneOsoby']],
    ['Pełne składki', 'pelny', ['inneOsoby', 'wyzszaPodstawa', 'inneTytuly']],
    ['Etat obok działalności', 'etat_obok', ['inneOsoby', 'najnizszaPensja']],
  ])('etap „%s”: pytania, komunikaty bez odpowiedzi i zapis z odpowiedzią', async (nazwa, zusEtap, pola) => {
    pokaz();
    expect(WSZYSTKIE_PYTANIA.filter((p) => grupa(p))).toEqual([]);
    act(() => root?.unmount());
    pokaz({ poczatkowa: { ...WERSJA, zusOd: '2027-01-01' as never, inneOsoby: null, wyzszaPodstawa: null, inneTytuly: null } });
    kliknij(radio(nazwa));
    // Z-150: pytanie o wiek ma tylko etap pełnych składek.
    expect(Boolean(poleWieku())).toBe(zusEtap === 'pelny');
    expect(WSZYSTKIE_PYTANIA.filter((p) => grupa(p))).toEqual(pola);
    expect(kontener.textContent).toContain('Firma, która zgłasza do ZUS inne osoby, jest poza zakresem modułu.');
    // R-0096-v2, warunek W3: osoby, za które nie płaci się Funduszu Pracy, są w pytaniu o inne tytuły.
    expect(kontener.textContent!.includes('jest zwolniony ze składki na Fundusz Pracy')).toBe(pola.includes('inneTytuly'));
    for (const p of pola) expect([...grupa(p)!.querySelectorAll('label')].map((l) => l.textContent)).toEqual(['Nie', 'Tak', 'Nie wiem']);

    potwierdzZakres();
    kliknij(przycisk('Zapisz'));
    expect(mocks.akcja).not.toHaveBeenCalled();
    for (const p of pola) expect(kontener.querySelector(`#blad-${p}`)?.textContent).toContain('Brak odpowiedzi na pytanie');

    for (const p of pola) odpowiedz(p, 'Nie wiem');
    expect(kontener.querySelector('[id^="blad-"]')).toBeNull();
    await act(async () => {
      przycisk('Zapisz')!.click();
    });
    expect(mocks.akcja).toHaveBeenCalledWith(
      expect.objectContaining({ zusEtap, ...Object.fromEntries(WSZYSTKIE_PYTANIA.map((p) => [p, pola.includes(p) ? 'nie_wiem' : null])), miesiacWieku: zusEtap === 'pelny' ? '2026-10' : null }),
      'firma-karty',
    );
  });

  // Z-150: miesiąc wieku jest w polu MM.RRRR, a skutek widać przed zapisem, więc wpisana data urodzenia rzuca się w oczy.
  it('miesiąc ukończenia 55 albo 60 lat: skutek przy polu, odmowa bez odpowiedzi i przy roku urodzenia, „Nie wiem”', async () => {
    pokaz({ poczatkowa: { ...WERSJA, miesiacWieku: null } });
    potwierdzZakres();
    const blad = () => kontener.querySelector('#blad-miesiacWieku')?.textContent;
    kliknij(przycisk('Zapisz'));
    expect(blad()).toBe('Brak odpowiedzi na pytanie o miesiąc ukończenia 55 albo 60 lat.');
    for (const zly of ['03.1985', '05.2001', '13.2026', 'październik']) {
      wpiszWiek(zly);
      kliknij(przycisk('Zapisz'));
      expect(blad(), zly).toContain('ma postać MM.RRRR, od 01.2010');
      expect(kontener.querySelector('#skutek-miesiacWieku')).toBeNull();
    }
    expect(mocks.akcja).not.toHaveBeenCalled();
    // Klawiatura telefonu bywa bez kropki.
    for (const zapis of ['012027', '01,2027', '01 2027', '1.2027']) {
      wpiszWiek(zapis);
      expect(kontener.querySelector('#skutek-miesiacWieku')?.textContent, zapis).toContain('Za 01.2027');
    }
    expect(kontener.querySelector('#skutek-miesiacWieku')!.textContent).toBe(
      'Ostatni miesiąc ze składką na Fundusz Pracy: 12.2026. Pierwszy bez niej: 02.2027. Za 01.2027 składek społecznych nie liczymy.',
    );
    await act(async () => przycisk('Zapisz')!.click());
    expect(mocks.akcja).toHaveBeenLastCalledWith(expect.objectContaining({ miesiacWieku: '2027-01' }), 'firma-karty');

    kliknij(kontener.querySelector('#profil-wiekNieznany'));
    expect(poleWieku()!.disabled).toBe(true);
    await act(async () => przycisk('Zapisz')!.click());
    expect(mocks.akcja).toHaveBeenLastCalledWith(expect.objectContaining({ miesiacWieku: 'nie_wiem' }), 'firma-karty');
  });

  it.each([['2026-10', '10.2026'], ['nie_wiem', 'nie wiem'], [null, 'bez odpowiedzi']])('historia ustawień: miesiąc wieku %s to „%s”', async (miesiacWieku, tekst) => {
    mocks.wersje = [{ ...WERSJA, miesiacWieku }];
    expect(renderToStaticMarkup(await UstawieniaPodatkowePage())).toContain(`emerytura, renta i zwolnienie ze składki na Fundusz Pracy: nie, miesiąc ukończenia 55 albo 60 lat: ${tekst}`);
  });

  it.each(['pelny', 'preferencyjny'] as const)('%s, „nie” na wcześniejsze, węższe pytanie: dopisek w historii, nic zaznaczonego i odmowa zapisu bez odpowiedzi (00297)', async (zus_etap) => {
    const dawna = zWiersza({
      id: 'p1', valid_from: '2026-01-01', forma: 'ryczalt', stawka_domyslna: 1200, zus_etap, zus_od: '2026-01-01', chorobowe: true, nrs_zus: null,
      zus_inne_osoby: 'nie', zus_wylaczenie_ulg: zus_etap === 'pelny' ? null : 'nie', zus_wyzsza_podstawa: 'nie', zus_inne_tytuly: 'nie', zus_miesiac_wieku: '2050-05',
    });
    mocks.wersje = [dawna];
    expect(renderToStaticMarkup(await UstawieniaPodatkowePage())).toContain(
      'zwolnienie ze składki na Fundusz Pracy: bez odpowiedzi (wcześniej „nie” na węższe pytanie, bez zwolnienia ze składki na Fundusz Pracy)',
    );
    pokaz({ poczatkowa: dawna });
    expect(grupa('inneTytuly')!.querySelector('[role="radio"][aria-checked="true"]')).toBeNull();
    expect(grupa('wyzszaPodstawa')!.querySelector('[role="radio"][aria-checked="true"]')).not.toBeNull();
    potwierdzZakres();
    kliknij(przycisk('Zapisz'));
    expect(kontener.querySelector('#blad-inneTytuly')?.textContent).toContain('Brak odpowiedzi na pytanie o inne tytuły');
    expect(mocks.akcja).not.toHaveBeenCalled();
  });

  // Z-111: pytanie o pensję stoi tylko przy ryczałcie, a odpowiedź działa w roku, od którego są ustawienia.
  const ETAT = { ...WERSJA, zusEtap: 'etat_obok' as const, wyzszaPodstawa: null, najnizszaPensja: 'nie' as const };
  const zaznaczona = (pole: string) => grupa(pole)?.querySelector('[role="radio"][aria-checked="true"]')?.closest('label')?.textContent ?? null;

  it('pytanie o najniższą pensję: tylko przy ryczałcie, z opisem, czego dotyczy', async () => {
    pokaz({ poczatkowa: ETAT });
    expect(zaznaczona('najnizszaPensja')).toBe('Nie');
    expect(kontener.textContent).toContain('dotyczy tylko roku, w którym zaczynają się te ustawienia, i tylko składki zdrowotnej');
    expect(kontener.textContent).toContain('tylko przy odpowiedzi „nie” na pytanie o inne osoby w ZUS.');
    for (const forma of ['Skala podatkowa', 'Podatek liniowy']) {
      kliknij(radio(forma));
      expect(grupa('najnizszaPensja')).toBeNull();
    }
    potwierdzZakres();
    await act(async () => przycisk('Zapisz')!.click());
    expect(mocks.akcja).toHaveBeenCalledWith(expect.objectContaining({ forma: 'liniowy', zusEtap: 'etat_obok', najnizszaPensja: null }), 'firma-karty');
  });

  it.each([
    ['właściciel', { canEdit: true }],
    ['księgowa', { canEdit: false, tylkoSkladki: true }],
  ])('%s: wersja od nowego roku wymaga nowej odpowiedzi o pensji, a powrót do starego roku oddaje dawną', async (_kto, props) => {
    pokaz({ poczatkowa: ETAT, ...props });
    const dzien = (wartosc: string) => {
      const pole = kontener.querySelector<HTMLInputElement>('#profil-od')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(pole, wartosc);
        pole.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    dzien('2027-08-01');
    expect(zaznaczona('najnizszaPensja')).toBe('Nie');
    dzien('2028-01-01');
    expect([zaznaczona('najnizszaPensja'), zaznaczona('inneOsoby')]).toEqual([null, 'Nie']);
    if (props.canEdit) potwierdzZakres();
    kliknij(przycisk('Zapisz'));
    expect(kontener.querySelector('#blad-najnizszaPensja')?.textContent).toBe('Brak odpowiedzi na pytanie o najniższą pensję na etacie.');
    expect([mocks.akcja.mock.calls, mocks.skladki.mock.calls]).toEqual([[], []]);

    dzien('2027-01-01');
    expect(zaznaczona('najnizszaPensja')).toBe('Nie');
    dzien('2028-01-01');
    odpowiedz('najnizszaPensja', 'Tak');
    await act(async () => przycisk('Zapisz')!.click());
    expect([...mocks.akcja.mock.calls, ...mocks.skladki.mock.calls]).toEqual([[expect.objectContaining({ validFrom: '2028-01-01', najnizszaPensja: 'tak' }), 'firma-karty']]);
  });

  it('historia ustawień pokazuje odpowiedź o pensji', async () => {
    mocks.wersje = [ETAT];
    expect(renderToStaticMarkup(await UstawieniaPodatkowePage())).toContain('inne osoby w ZUS: nie, najniższa pensja na etacie: nie');
  });

  /** Pola po nazwie: czy da się je zmienić. Grupa jest zablokowana, gdy każda jej odpowiedź jest zablokowana. */
  const odblokowane = () => {
    const zablokowany = (e: Element) => e.hasAttribute('disabled') || e.getAttribute('aria-disabled') === 'true' || e.hasAttribute('data-disabled');
    const pola: Record<string, Element[]> = {
      od: [...kontener.querySelectorAll('#profil-od')],
      forma: [...kontener.querySelectorAll('[aria-labelledby="profil-forma"] [role="radio"]')],
      stawka: [...kontener.querySelectorAll('[aria-labelledby="profil-stawka"] [role="radio"]')],
      najem: [...kontener.querySelectorAll('#profil-najem')],
      etap: [...kontener.querySelectorAll('[aria-labelledby="profil-zus"] [role="radio"]')],
      etapOd: [...kontener.querySelectorAll('#profil-zus-od')],
      inneOsoby: [...(grupa('inneOsoby')?.querySelectorAll('[role="radio"]') ?? [])],
      wylaczenieUlg: [...(grupa('wylaczenieUlg')?.querySelectorAll('[role="radio"]') ?? [])],
      wyzszaPodstawa: [...(grupa('wyzszaPodstawa')?.querySelectorAll('[role="radio"]') ?? [])],
      inneTytuly: [...(grupa('inneTytuly')?.querySelectorAll('[role="radio"]') ?? [])],
      wiek: [...kontener.querySelectorAll('#profil-miesiacWieku, #profil-wiekNieznany')],
      chorobowe: [...kontener.querySelectorAll('#profil-chorobowe')],
      rachunek: [...kontener.querySelectorAll('#profil-nrs')],
      zakres: [...kontener.querySelectorAll('#profil-zakres')],
    };
    return Object.entries(pola).filter(([, e]) => e.length > 0 && !e.some(zablokowany)).map(([nazwa]) => nazwa);
  };
  const WSZYSTKO = ['od', 'forma', 'stawka', 'najem', 'etap', 'etapOd', 'inneOsoby', 'wylaczenieUlg', 'wyzszaPodstawa', 'inneTytuly', 'chorobowe', 'rachunek', 'zakres'];
  const PREFERENCYJNA = { ...WERSJA, zusEtap: 'preferencyjny' as const, zusOd: '2027-01-01' as never, wylaczenieUlg: 'nie' as const };

  it.each([
    ['właściciel i administrator: wszystko', { canEdit: true }, WSZYSTKO],
    ['księgowa: składki ZUS i dzień, od którego działają', { canEdit: false, tylkoSkladki: true }, ['od', 'etap', 'etapOd', 'inneOsoby', 'wylaczenieUlg', 'wyzszaPodstawa', 'inneTytuly', 'chorobowe']],
    ['member: nic', { canEdit: false }, []],
    // Z-150: pole z miesiącem wieku jest tylko przy pełnych składkach.
    ['księgowa przy pełnych składkach', { canEdit: false, tylkoSkladki: true, poczatkowa: WERSJA }, ['od', 'etap', 'etapOd', 'inneOsoby', 'wyzszaPodstawa', 'inneTytuly', 'wiek', 'chorobowe']],
    ['member przy pełnych składkach: nic', { canEdit: false, poczatkowa: WERSJA }, []],
  ])('odblokowane pola: %s', (_nazwa, props, pola) => {
    pokaz({ poczatkowa: PREFERENCYJNA, ...props });
    expect(odblokowane()).toEqual(pola);
    expect(Boolean(przycisk('Zapisz'))).toBe(pola.length > 0);
  });

  it('księgowa zapisuje same składki, bez potwierdzania zakresu modułu', async () => {
    pokaz({ poczatkowa: WERSJA, canEdit: false, tylkoSkladki: true });
    expect(kontener.textContent).toContain('Księgowa zapisuje tu tylko część „Składki ZUS”');
    expect(kontener.textContent).not.toContain('Moje rozliczenie mieści się w zakresie modułu');
    kliknij(radio('Mały ZUS plus'));
    odpowiedz('inneOsoby', 'Tak');
    await act(async () => {
      przycisk('Zapisz')!.click();
    });
    expect(mocks.skladki.mock.calls).toEqual([
      [{ validFrom: '2027-01-01', zusEtap: 'maly_zus_plus', zusOd: null, chorobowe: false, inneOsoby: 'tak', wylaczenieUlg: null, wyzszaPodstawa: null, inneTytuly: null, najnizszaPensja: null, miesiacWieku: null }, 'firma-karty'],
    ]);
    expect(mocks.akcja).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Składki ZUS zapisane');
  });

  it('księgowa bez odpowiedzi nie wysyła, a odmowa bazy stoi przy dacie', async () => {
    pokaz({ poczatkowa: { ...WERSJA, inneOsoby: null }, canEdit: false, tylkoSkladki: true });
    kliknij(przycisk('Zapisz'));
    expect(mocks.skladki).not.toHaveBeenCalled();
    expect(kontener.querySelector('#blad-inneOsoby')?.textContent).toContain('Brak odpowiedzi na pytanie');

    mocks.skladki.mockResolvedValueOnce({ success: false, error: 'Ustawienia zaczynają się 01.01.2027.', pole: 'validFrom' });
    odpowiedz('inneOsoby', 'Nie');
    await act(async () => {
      przycisk('Zapisz')!.click();
    });
    expect(kontener.querySelector('#blad-validFrom')?.textContent).toContain('01.01.2027');
  });

  it('firma bez ustawień: księgowa widzi, kto je zaczyna, i niczego nie zmieni', () => {
    pokaz({ poczatkowa: null, canEdit: false, tylkoSkladki: true });
    expect(kontener.textContent).toContain('Ta firma nie ma jeszcze ustawień podatkowych.');
    expect(odblokowane()).toEqual([]);
    expect(przycisk('Zapisz')).toBeUndefined();
  });

  it('członek firmy widzi ustawienia bez przycisku zapisu', () => {
    pokaz({ poczatkowa: WERSJA, canEdit: false });
    expect(przycisk('Zapisz')).toBeUndefined();
    expect(kontener.textContent).toContain('właściciel albo administrator');
  });

  it('teksty bez długich myślników', () => {
    const html = renderToStaticMarkup(
      <UstawieniaPodatkoweForm wersje={[WERSJA]} poczatkowa={WERSJA} domyslnyOd="2027-01-01" canEdit statusVat="Czynny podatnik VAT" />,
    );
    expect(html).not.toMatch(/[—–]/);
  });
});
