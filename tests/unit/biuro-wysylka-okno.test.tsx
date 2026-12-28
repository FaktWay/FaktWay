// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WynikAkcjiWysylki, WynikPodsumowania } from '@/app/actions/biuro-wysylka';
import type { BiuroStanMiesiacaRow } from '@/lib/biuro/stan-miesiaca-db';
import type { Podsumowanie, PozycjaPodsumowania, WynikWyslania } from '@/lib/biuro/wysylka';

import { memoryClient, type Row } from './helpers/baza-w-pamieci';
import { daneZWiersza } from './helpers/stan-klientow';

/**
 * Z-054: okno „Wyślij klientom” na prawdziwej stronie „Klienci”. Atrapą jest baza, nawigacja i obie akcje;
 * same akcje, od wierszy bazy do wyniku, sprawdzają `biuro-wysylka.test.ts` i `tests/rls-biuro-wysylka.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
})) as typeof window.matchMedia;

const m = vi.hoisted(() => ({ wiersze: [] as unknown[], kwoty: [] as Record<string, unknown>[], podsumuj: vi.fn(), wyslij: vi.fn() }));

// Paczka miesiąca (Z-181) pyta o swój stan zaraz po wejściu; sprawdza ją `biuro-paczka-ekran.test.tsx`.
vi.mock('@/app/actions/biuro-paczka', () => ({ stanPaczkiAction: async () => ({ success: true, stan: { trwa: null, blad: null, gotowe: [] } }) }));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  usePathname: () => '/biuro/klienci',
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => true }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (nazwa: string) => ({ data: nazwa === 'biuro_stan_miesiaca' ? m.wiersze : nazwa === 'moje_biura' ? ['biuro-1'] : 0, error: null }),
    from: (tabela: string) => memoryClient({ biuro_kwoty: m.kwoty }).from(tabela),
  }),
}));
vi.mock('@/lib/biuro/miesiac-klienta-dane', async (orig) => ({
  ...(await orig<object>()),
  // Dane firmy z liczb jej wiersza; od wierszy bazy idzie `biuro-stan-z-jednego-miejsca.test.tsx`.
  czytajDaneKlientow: async (_klient: unknown, wiersze: BiuroStanMiesiacaRow[], miesiac: string) => wiersze.map((w) => daneZWiersza(w, miesiac)),
}));
vi.mock('@/app/actions/biuro-wysylka', () => ({ podsumujWysylkeAction: m.podsumuj, wyslijKwotyAction: m.wyslij }));

const { BEZ_KONTA } = await import('@/app/(dashboard)/biuro/_components/co-ma-klient');
const { default: KlienciPage } = await import('@/app/(dashboard)/biuro/klienci/page');
const { Zatwierdzenie } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/_components/zatwierdzenie');

const MIESIAC = '2026-11';
const SKROT = 'a'.repeat(64);
const uuid = (n: number) => `00540054-0000-4000-8000-${String(n).padStart(12, '0')}`;
const firma = (n: number) => ({ tenantId: uuid(n), nazwa: `Firma ${n}` });
const TERMIN = '2026-12-21';
/** Firma w oknie: 1 200,00 zł i 498,35 zł, termin 21.12.2026. */
const pozycja = (n: number, { poTerminie = false, ...o }: Partial<PozycjaPodsumowania> & { poTerminie?: boolean } = {}): PozycjaPodsumowania => ({
  nazwa: `Firma ${n}`, poprawka: false, maKonto: true,
  skladki: [{ rodzaj: 'zus_spoleczne', kwotaGr: 120_000, termin: TERMIN, poTerminie }, { rodzaj: 'zdrowotna', kwotaGr: 49_835, termin: TERMIN, poTerminie }], ...o,
});
const wiersz = (n: number, z: Partial<BiuroStanMiesiacaRow> = {}): BiuroStanMiesiacaRow => ({
  tenant_id: uuid(n), nazwa: `Firma ${n}`, nip: '1234567890', rodzaj: 'dzialalnosc', pytania_otwarte: 0, najstarsze_pytanie_o: null, starsze_pytania: 0,
  najstarszy_miesiac_pytan: null, koszty_do_opisania: 0, dokumenty: 1, ksef_podlaczony: true, ksef_certyfikat_wygasl_o: null, dokumenty_komplet_o: null,
  dokumenty_komplet_kto: null, sprawdzone_wyjatki: [], zatwierdzono_o: '2026-12-05T10:00:00+00:00', zatwierdzil: null, kwoty_wyslano_o: null, ...z,
});
const plan = (o: Partial<Podsumowanie> = {}): WynikPodsumowania => ({
  success: true,
  podsumowanie: { skrot: SKROT, doWyslania: [], bezPowiadomienia: [], juzWyslane: 0, pominieci: [], bezDostepu: 0, spolki: 0, ...o },
});
const wyslano = (o: Partial<WynikWyslania> = {}): WynikAkcjiWysylki => ({ success: true, wyslane: [], niewyslane: [], bezKonta: [], bezPowiadomienia: [], ponowione: 0, ...o });

let host: HTMLDivElement;
let root: Root;

async function otworz(miesiac = MIESIAC) {
  window.history.replaceState(null, '', `/biuro/klienci?miesiac=${miesiac}`);
  const strona = await KlienciPage({ searchParams: Promise.resolve({ miesiac }) });
  await act(async () => root.render(strona));
}
const przycisk = (nazwa: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent === nazwa) ?? null;
const kliknij = (nazwa: string) => act(async () => przycisk(nazwa)!.click());
const okno = () => (document.body.querySelector('[role="dialog"]')?.textContent ?? '').replace(/\u00a0/g, ' ');
const firmyWOknie = () => [...document.body.querySelectorAll('[role="dialog"] [data-firma]')].map((f) => f.textContent!.replace(/\u00a0/g, ' '));
const wierszeTabeli = () => [...host.querySelectorAll('tbody tr')];
const kropkiKwot = () => wierszeTabeli().map((w) => w.querySelector('[data-etap="kwoty"]')?.textContent);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('KSEF_ENV', 'test');
  m.wiersze = [wiersz(1), wiersz(2), wiersz(3, { zatwierdzono_o: null })];
  m.kwoty = [];
  m.podsumuj.mockReset().mockResolvedValue(plan({ doWyslania: [pozycja(1), pozycja(2)] }));
  m.wyslij.mockReset().mockResolvedValue(wyslano({ wyslane: [firma(1), firma(2)] }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('okno „Wyślij klientom”', () => {
  it('pokazuje, kto dostanie kwoty, a kto nie i dlaczego; wysyła dopiero po potwierdzeniu', async () => {
    m.podsumuj.mockResolvedValue(plan({
      doWyslania: [pozycja(1), pozycja(2)], juzWyslane: 4, bezDostepu: 1, spolki: 3, pominieci: [{ powod: 'Miesiąc nie jest zatwierdzony.', firmy: ['Firma 3'] }],
    }));
    await otworz();
    await kliknij('Wyślij klientom');
    expect(m.podsumuj).toHaveBeenCalledExactlyOnceWith({ miesiac: MIESIAC });
    for (const zdanie of [
      'Kwoty za listopad 2026', 'bez względu na filtry', 'Kwoty dostaną 2 klienci:Firma 1', 'Aktualne kwoty już wysłane: 4.', 'Kwot nie dostanie 1 klient.',
      'Miesiąc nie jest zatwierdzony. (1)Firma 3', 'Lista nie obejmuje 1 klienta biura, do którego nie masz dostępu.', 'Spółki na liście: 3.',
    ]) expect(okno()).toContain(zdanie);
    expect(m.wyslij).not.toHaveBeenCalled();
    await kliknij('Wyślij kwoty');
    expect(m.wyslij).toHaveBeenCalledExactlyOnceWith({ miesiac: MIESIAC, skrot: SKROT });
  });

  it('przy firmie stoją obie składki, termin, „poprawka” i „termin minął” (Z-145)', async () => {
    m.podsumuj.mockResolvedValue(plan({ doWyslania: [pozycja(1), pozycja(2, { poprawka: true }), pozycja(3, { poTerminie: true })] }));
    await otworz();
    await kliknij('Wyślij klientom');
    const kwoty = 'społeczne 1 200,00 zł, zdrowotna 498,35 zł, termin 21.12.2026';
    expect(firmyWOknie()).toEqual([`Firma 1${kwoty}`, `Firma 2, poprawka${kwoty}`, `Firma 3${kwoty}, termin minął`]);
    // Przewija się sama lista, a przyciski stoją pod nią.
    const lista = document.body.querySelector('[data-przewijane]')!;
    expect(lista.contains(document.body.querySelector('[data-firma]'))).toBe(true);
    expect(lista.contains(przycisk('Wyślij kwoty'))).toBe(false);
  });

  it('różne terminy obu składek stoją przy swoich kwotach', async () => {
    const [spoleczne, zdrowotna] = pozycja(1).skladki;
    m.podsumuj.mockResolvedValue(plan({ doWyslania: [pozycja(1, { skladki: [{ ...spoleczne!, termin: '2026-12-15', poTerminie: true }, zdrowotna!] })] }));
    await otworz();
    await kliknij('Wyślij klientom');
    expect(firmyWOknie()).toEqual(['Firma 1społeczne 1 200,00 zł, termin 15.12.2026, termin minął; zdrowotna 498,35 zł, termin 21.12.2026']);
  });

  it('trzy firmy, w dwóch klient nie ma konta: jedna liczba z nazwami przed wysłaniem i osobny wynik po nim (Z-145)', async () => {
    m.podsumuj.mockResolvedValue(plan({ doWyslania: [pozycja(1), pozycja(2, { maKonto: false }), pozycja(3, { maKonto: false })] }));
    m.wyslij.mockResolvedValue(wyslano({ wyslane: [firma(1), firma(2), firma(3)], bezKonta: [firma(2), firma(3)] }));
    await otworz();
    await kliknij('Wyślij klientom');
    expect(okno()).toContain('Kwoty dostaną 3 klienci:');
    expect(okno()).toContain(`${BEZ_KONTA} (2)Firma 2, Firma 3`);
    await kliknij('Wyślij kwoty');
    expect(okno()).toContain('Kwoty wysłane, klient dostał powiadomienie: 1Firma 1');
    expect(okno()).toContain(`Kwoty wysłane, ale nikt ich jeszcze nie zobaczy: 2Firma 2, Firma 3${BEZ_KONTA}`);
    // Z-169: kto kiedy założy konto, biuro nie musi pamiętać.
    expect(okno()).not.toMatch(/kliknij/i);
    expect(okno()).not.toContain('Kwoty wysłane: 3');
    expect(kropkiKwot()).toEqual(['Kwoty: zrobione', 'Kwoty: zrobione', 'Kwoty: zrobione']);
    // Brak konta to nie błąd powiadomienia: ponawiać nie ma czego.
    expect(host.querySelector('[data-bez-powiadomienia]')).toBeNull();
  });

  it('po wysłaniu kropka „Kwoty” zmienia się bez nowego odczytu strony, a firma bez powiadomienia ma uwagę w wierszu', async () => {
    m.wyslij.mockResolvedValue(wyslano({ wyslane: [firma(1), firma(2)], bezPowiadomienia: [firma(2)] }));
    await otworz();
    expect(kropkiKwot()).toEqual(['Kwoty: do zrobienia', 'Kwoty: do zrobienia', 'Kwoty: do zrobienia']);
    await kliknij('Wyślij klientom');
    await kliknij('Wyślij kwoty');
    expect(okno()).toContain('Kwoty wysłane, klient dostał powiadomienie: 1Firma 1');
    expect(okno()).toContain('Kwoty są wysłane, ale klient nie dostał powiadomienia:Firma 2');
    expect(kropkiKwot()).toEqual(['Kwoty: zrobione', 'Kwoty: zrobione', 'Kwoty: do zrobienia']);
    expect(wierszeTabeli().map((w) => w.querySelector('[data-bez-powiadomienia]') !== null)).toEqual([false, true, false]);

    // Udane ponowienie zdejmuje uwagę.
    await kliknij('Zamknij');
    m.podsumuj.mockResolvedValue(plan({ juzWyslane: 2, bezPowiadomienia: ['Firma 2'] }));
    m.wyslij.mockResolvedValue(wyslano({ ponowione: 1 }));
    await kliknij('Wyślij klientom');
    await kliknij('Wyślij powiadomienia');
    expect(okno()).toContain('Zaległe powiadomienia wysłane: 1.');
    expect(host.querySelector('[data-bez-powiadomienia]')).toBeNull();
  });

  it('po wysłaniu nowej wersji zdanie o poprzednich kwotach znika, a po nowym odczycie mówi o nowych (Z-126)', async () => {
    // Wersja ma zawsze obie składki; z jedną tablica mówi, że kwot nie udało się sprawdzić (Z-167).
    const wersja = (nr: number, o: Row): Row[] => ['zus_spoleczne', 'zdrowotna'].map((rodzaj, i) => ({
      id: uuid(10 * nr + i), tenant_id: uuid(1), miesiac: `${MIESIAC}-01`, wersja: nr, rodzaj, kwota_gr: 49_835, termin: '2026-12-21', zaplacono_o: null, ...o,
    }));
    const pierwsza = wersja(1, { wyslano_o: '2026-12-05T10:00:00+00:00', zaplacono_o: '2026-12-07T10:00:00+00:00' });
    const zdanie = () => wierszeTabeli()[0]!.querySelector('[data-u-klienta]')?.textContent;
    m.kwoty = [...pierwsza, ...wersja(2, { wyslano_o: null })];
    await otworz();
    expect(zdanie()).toBe('Klient ma poprzednie kwoty, wysłane 5 grudnia 2026, zapłacone.');
    await kliknij('Wyślij klientom');
    await kliknij('Wyślij kwoty');
    expect(kropkiKwot()[0]).toBe('Kwoty: zrobione');
    expect(zdanie()).toBeUndefined();

    const TERAZ = '2026-12-10T12:00:00+00:00';
    m.wiersze = [wiersz(1, { kwoty_wyslano_o: TERAZ })];
    m.kwoty = [...pierwsza, ...wersja(2, { wyslano_o: TERAZ })];
    await otworz();
    expect(zdanie()).toBe('Kwoty wysłane 10 grudnia 2026, bez oznaczonej zapłaty.');
  });

  it('w trakcie wysyłania nie da się kliknąć drugi raz ani zamknąć okna', async () => {
    let odpowiedz = (_: WynikAkcjiWysylki): void => undefined;
    m.wyslij.mockReturnValue(new Promise<WynikAkcjiWysylki>((gotowe) => (odpowiedz = gotowe)));
    await otworz();
    await kliknij('Wyślij klientom');
    await kliknij('Wyślij kwoty');
    expect(okno()).toContain('Wysyłam…');
    expect([przycisk('Wyślij kwoty'), przycisk('Anuluj'), przycisk('Zamknij')]).toEqual([null, null, null]);
    await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(okno()).toContain('Wysyłam…');
    await act(async () => odpowiedz(wyslano({ wyslane: [firma(1)] })));
    expect(okno()).toContain('Kwoty wysłane, klient dostał powiadomienie: 1');
  });

  it('lista zmieniona po otwarciu: okno pokazuje nową i czeka na nowe potwierdzenie', async () => {
    const nowa = plan({ skrot: 'b'.repeat(64), doWyslania: [pozycja(1)] });
    m.wyslij.mockResolvedValueOnce({ success: false, error: 'Lista się zmieniła.', podsumowanie: nowa.success ? nowa.podsumowanie : undefined });
    await otworz();
    await kliknij('Wyślij klientom');
    await kliknij('Wyślij kwoty');
    expect(okno()).toContain('Lista się zmieniła.');
    expect(okno()).toContain('Kwoty dostanie 1 klient:Firma 1');
    expect(kropkiKwot()[0]).toBe('Kwoty: do zrobienia');
    await kliknij('Wyślij kwoty');
    expect(m.wyslij).toHaveBeenLastCalledWith({ miesiac: MIESIAC, skrot: 'b'.repeat(64) });
  });

  it('odmowa i utrata połączenia mają komunikat, a kropki zostają', async () => {
    await otworz();
    m.podsumuj.mockResolvedValueOnce({ success: false, error: 'Panel biura jest niedostępny.' });
    await kliknij('Wyślij klientom');
    expect(okno()).toContain('Panel biura jest niedostępny.');
    expect(przycisk('Wyślij kwoty')).toBeNull();
    await kliknij('Zamknij');
    m.wyslij.mockRejectedValueOnce(new Error('sieć'));
    await kliknij('Wyślij klientom');
    await kliknij('Wyślij kwoty');
    expect(okno()).toContain('Serwer nie odpowiedział.');
    expect(new Set(kropkiKwot())).toEqual(new Set(['Kwoty: do zrobienia']));
  });

  it('bez kwot do wysłania nie ma czego potwierdzić, a w miesiącu, który trwa, i przy samych spółkach nie ma przycisku', async () => {
    m.podsumuj.mockResolvedValue(plan({ bezDostepu: null }));
    await otworz();
    await kliknij('Wyślij klientom');
    expect(okno()).toContain('Nie ma teraz kwot do wysłania.');
    expect(okno()).toContain('Nie udało się sprawdzić, czy na liście są wszyscy klienci biura.');
    expect(przycisk('Wyślij kwoty')).toBeNull();
    await kliknij('Zamknij');
    await otworz('2026-12');
    expect(przycisk('Wyślij klientom')).toBeNull();
    m.wiersze = [wiersz(4, { rodzaj: 'spolka' })];
    await otworz();
    expect(przycisk('Wyślij klientom')).toBeNull();
  });
});

describe('„Wyślij klientowi” na stronie klienta (Z-144)', () => {
  const WYSLANE = 'Kwoty wysłane klientowi 10 grudnia 2026.';
  const strona = (wyslano: string | null) =>
    act(async () => root.render(
      <Zatwierdzenie
        tenantId={uuid(1)} miesiac={MIESIAC} filtry="" nazwa="Firma 1" skrot={SKROT} przeszkody={[]} pytania={[]} dokumentyKompletne={null} bezOdpowiedzi="" nastepny={null}
        zatwierdzony={{ kto: 'Osoba Testowa', kiedy: '5 grudnia 2026', ponowienie: null, granica: null, wyslano, uKlienta: 'Klient nie ma jeszcze tych kwot.' }}
      />,
    ));
  beforeEach(() => {
    m.podsumuj.mockResolvedValue(plan({ doWyslania: [pozycja(1)] }));
    m.wyslij.mockResolvedValue(wyslano({ wyslane: [firma(1)] }));
  });

  it('dwa kliknięcia: okno tylko z tą firmą i wysłanie; wynik zostaje, gdy strona pokazuje już dzień wysłania', async () => {
    await strona(null);
    expect(host.textContent).toContain('Klient nie ma jeszcze tych kwot.');
    await kliknij('Wyślij klientowi');
    expect(m.podsumuj).toHaveBeenCalledExactlyOnceWith({ miesiac: MIESIAC, tenantId: uuid(1) });
    expect(okno()).toContain('Dotyczy tylko tego klienta: Firma 1.');
    expect(firmyWOknie()).toHaveLength(1);
    await kliknij('Wyślij kwoty');
    expect(m.wyslij).toHaveBeenCalledExactlyOnceWith({ miesiac: MIESIAC, tenantId: uuid(1), skrot: SKROT });

    // Akcja odświeża stronę klienta, a okno niesie wynik, którego nie ma nigdzie indziej.
    await strona('10 grudnia 2026');
    expect(okno()).toContain('Kwoty wysłane, klient dostał powiadomienie: 1Firma 1');
    await kliknij('Zamknij');
    expect(okno()).toBe('');
    expect(host.textContent).toContain(WYSLANE);
    expect(host.textContent).not.toContain('Klient nie ma jeszcze');
    expect(przycisk('Wyślij klientowi')).toBeNull();
  });

  it('klient bez konta: nic do zapamiętania (Z-169); brak powiadomienia: wynik mówi, gdzie je ponowić, bo tego przycisku już nie ma', async () => {
    for (const [wynik, zdanie] of [
      [{ bezPowiadomienia: [firma(1)] }, 'Kliknij „Wyślij klientom” na liście klientów, żeby ponowić samo powiadomienie.'],
      [{ bezKonta: [firma(1)] }, `nikt ich jeszcze nie zobaczy: 1Firma 1${BEZ_KONTA}`],
    ] as const) {
      m.wyslij.mockResolvedValue(wyslano({ wyslane: [firma(1)], ...wynik, bezKonta: 'bezKonta' in wynik ? [firma(1)] : [], bezPowiadomienia: 'bezPowiadomienia' in wynik ? [firma(1)] : [] }));
      await strona(null);
      await kliknij('Wyślij klientowi');
      await kliknij('Wyślij kwoty');
      expect(okno()).toContain(zdanie);
      if ('bezKonta' in wynik) expect(okno()).not.toMatch(/kliknij/i);
      await kliknij('Zamknij');
    }
  });

  it('utrata połączenia każe odświeżyć stronę, a nie klikać przycisk z listy', async () => {
    m.wyslij.mockRejectedValue(new Error('sieć'));
    await strona(null);
    await kliknij('Wyślij klientowi');
    await kliknij('Wyślij kwoty');
    expect(okno()).toContain('Sprawdź połączenie i odśwież stronę. Gdy kwoty poszły, stoi na niej „Kwoty wysłane klientowi” z dzisiejszym dniem.');
    expect(okno()).not.toContain('Wyślij klientom');
  });
});
