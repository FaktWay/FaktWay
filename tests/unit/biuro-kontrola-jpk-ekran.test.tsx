// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { porownajZJpk, type FakturaKsef, type RodzajKlienta } from '@/lib/biuro/kontrola-jpk';
import type { PlikJpkV7m } from '@/lib/import/jpk-v7m-parser';
import { UPLOAD_FILE_LIMIT_BYTES } from '@/lib/upload-limit';

/**
 * Z-032: ekran kontroli JPK od strony po listę różnic. Prawdziwe: strona, wysyłka pliku,
 * dopasowanie i ocena według reguły R-0092-v8. Atrapy: `fetch`, baza i sesja.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({ flaga: true, klienci: [] as unknown[], blad: null as unknown, nazwa: 'Klient Testowy' as string | null }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {}, prefetch: () => {} }),
}));
vi.mock('@/lib/feature-flags/global-flags', () => ({ getGlobalFlag: async () => m.flaga }));
const baza = {
  auth: { getUser: async () => ({ data: { user: { id: 'u-1' } }, error: null }) },
  rpc: (nazwa: string) => (nazwa === 'moje_biura' ? Promise.resolve({ data: ['b'], error: null }) : { eq: async () => ({ data: m.blad ? null : m.klienci, error: m.blad }) }),
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: m.nazwa && { name: m.nazwa }, error: null }) }) }) }),
};
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => baza, createClientForOrg: async () => baza, createAdminClient: () => baza }));

const { default: KontrolaJpkPage } = await import('@/app/(dashboard)/biuro/klient/[tenantId]/kontrola-jpk/page');

const T = '00000000-0000-4000-8000-000000000001';
const NIP = '1234567890';
const nr = (n: number) => `${NIP}-20261110-010000${n.toString(16).toUpperCase().padStart(6, '0')}-AB`;
const faktura = (n: number, o: Partial<FakturaKsef> = {}): FakturaKsef => ({
  kierunek: 'sprzedaz', numerKsef: nr(n), numerDokumentu: `FV/${n}`, kontrahent: `Kontrahent ${n}`, nipKontrahenta: '5252241585',
  dataWystawienia: '2026-11-10', dataSprzedazy: null, nettoGr: 100_000, vatGr: 23_000,
  tresc: { rodzaj: 'VAT', dostawa: { dzien: '2026-11-10' }, stawki: ['23'], waluta: 'PLN', polskieFirmy: true, metodaKasowa: false, marza: false, doParagonu: false }, ...o,
});
const zakup = (n: number, o: Partial<FakturaKsef> = {}) => faktura(n, { kierunek: 'zakupy', ...o });
const wiersz = (f: FakturaKsef, lp: number) => ({
  lp, numerDokumentu: f.numerDokumentu ?? 'BRAK', nipKontrahenta: f.nipKontrahenta, numerKontrahenta: f.nipKontrahenta, krajKontrahenta: null, dataWystawienia: f.dataWystawienia,
  oznaczenie: { rodzaj: 'numer' as const, numer: f.numerKsef }, nettoGr: f.nettoGr ?? 0, vatGr: f.vatGr ?? 0, marzaBruttoGr: 0, typDokumentu: null,
});
/** Odpowiedź trasy: dopasowanie faktur firmy z plikiem, który ma `wPliku`. */
function odpowiedz(faktury: FakturaKsef[], wPliku: FakturaKsef[], rodzaj: RodzajKlienta = 'spolka') {
  const plik: PlikJpkV7m = {
    naglowek: { kodSystemowy: 'JPK_V7M (3)', nip: NIP, rok: 2026, miesiac: 11, cel: 'zlozenie' },
    sprzedaz: wPliku.filter((f) => f.kierunek === 'sprzedaz').map((f, i) => ({ ...wiersz(f, i + 1), dataSprzedazy: null })),
    zakupy: wPliku.filter((f) => f.kierunek === 'zakupy').map((f, i) => ({ ...wiersz(f, i + 1), dataWplywu: null })),
  };
  const w = porownajZJpk({ nip: NIP, miesiac: '2026-11', faktury, rodzaj }, plik);
  if (!w.ok) throw new Error(w.komunikat);
  return { success: true, dopasowanie: w.dopasowanie, odcisk: `odcisk ${faktury.length}`, zapisano: true };
}

let host: HTMLDivElement;
let root: Root;
const wyslane = vi.fn();
const tekst = () => (host.textContent ?? '').replace(/\u00a0/g, ' ');
const strona = async (miesiac = '2026-11') => {
  const element = await KontrolaJpkPage({ params: Promise.resolve({ tenantId: T }), searchParams: Promise.resolve({ miesiac }) });
  await act(async () => root.render(element));
};
async function wgraj(body: unknown, status = 200, plik = new File(['<JPK/>'], 'jpk.xml')) {
  wyslane.mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  const pole = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(pole, 'files', { configurable: true, value: [plik] });
  await act(async () => { pole.dispatchEvent(new Event('change', { bubbles: true })); });
}
const zaznacz = (nazwa: string) => act(async () => {
  const pole = [...host.querySelectorAll<HTMLElement>('[role="checkbox"]')].find((p) => p.getAttribute('aria-label') === nazwa);
  if (!pole) throw new Error(`brak pola: ${nazwa}`);
  pole.click();
});
const rozwin = (nazwa: string) => act(async () => {
  const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.startsWith(nazwa));
  if (!b) throw new Error(`brak przycisku: ${nazwa}`);
  b.click();
});
const GRUPY = ['Potwierdzam: o spółce', 'Potwierdzam: o sprzedaży', 'Potwierdzam: o zakupach'];
const potwierdz = async () => { for (const g of GRUPY) await zaznacz(g); };
const podsumowanie = () => host.querySelector('[data-podsumowanie]')?.textContent;
const sekcja = (id: string) => (host.querySelector(`[data-sekcja="${id}"]`)?.textContent ?? '').replace(/\u00a0/g, ' ');
const naLiscie = (id?: string) => [...host.querySelectorAll(`${id ? `[data-sekcja="${id}"] ` : ''}li[data-faktura]`)].map((l) => l.getAttribute('data-faktura'));
const wyjatek = (n: number) => `Potwierdzenie nie dotyczy faktury FV/${n}`;

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-10T12:00:00Z'), toFake: ['Date'] });
  vi.stubGlobal('fetch', wyslane);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  wyslane.mockReset();
  m.flaga = true;
  m.klienci = [{ tenant_id: T, biuro_id: 'b', rodzaj: 'spolka' }];
  m.blad = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('strona', () => {
  it.each<[string, () => void]>([
    ['wyłączona flaga', () => { m.flaga = false; }], ['firma spoza biura', () => { m.klienci = []; }],
  ])('%s: nie znaleziono', async (_opis, ustaw) => {
    ustaw();
    await expect(strona()).rejects.toThrow('NOT_FOUND');
  });

  it('awaria sprawdzenia dostępu to komunikat, a nie „nie znaleziono”', async () => {
    m.blad = { message: 'awaria' };
    await strona();
    expect(tekst()).toContain('Nie udało się wczytać klienta');
    expect(host.querySelector('input[type="file"]')).toBeNull();
  });

  it('przy wgraniu stoi firma, miesiąc i zdanie o ostatnim pliku z ewidencją', async () => {
    await strona();
    expect(tekst()).toContain('Klient Testowy, listopad 2026');
    expect(tekst()).toContain('Gdy za ten miesiąc jest kilka plików, liczy się ostatni, który ma ewidencję.');
  });
});

describe('spółka: 87 faktur, jednej nie ma w pliku', () => {
  // 60 sprzedaży i 27 zakupów; w pliku brakuje sprzedaży FV/60.
  const faktury = Array.from({ length: 87 }, (_, i) => (i < 60 ? faktura(i + 1) : zakup(i + 1)));
  const wPliku = faktury.filter((f) => f.numerDokumentu !== 'FV/60');
  beforeEach(async () => {
    await strona();
    await wgraj(odpowiedz(faktury, wPliku));
  });

  it('wysyła plik raz, z firmą i miesiącem w adresie', () => {
    expect(wyslane).toHaveBeenCalledTimes(1);
    expect(wyslane.mock.calls[0]![0]).toBe(`/api/uploads/jpk-v7m?tenantId=${T}&miesiac=2026-11`);
    expect((wyslane.mock.calls[0]![1] as { body: FormData }).body.get('plik')).toBeInstanceOf(File);
  });

  it('bez potwierdzeń: „brak w pliku, do sprawdzenia” i o co ekran jeszcze pyta', () => {
    expect(podsumowanie()).toBe('0 z 87 zgodne; 87 faktur do sprawdzenia');
    expect(sekcja('do-sprawdzenia')).toContain('FV/60');
    expect(sekcja('do-sprawdzenia')).toContain('brak w pliku, do sprawdzenia');
    expect(sekcja('do-sprawdzenia')).toContain('86 faktur jest w pliku z tą samą kwotą i czeka na potwierdzenie');
    expect(tekst()).toContain('Żeby ocenić wszystkie faktury, potwierdź jeszcze: o spółce, o sprzedaży, o zakupach.');
    expect(host.querySelector('[data-sekcja="bledy"]')).toBeNull();
    expect(host.querySelector('[data-bez-roznic]')).toBeNull();
  });

  it('po trzech potwierdzeniach 86 z 87 i jeden błąd z numerem, kontrahentem i kwotami, bez drugiego wgrania', async () => {
    await potwierdz();
    expect(podsumowanie()).toBe('86 z 87 zgodne; jednej faktury z KSeF nie ma w pliku');
    const bledy = sekcja('bledy');
    for (const czesc of ['FV/60', nr(60), 'Kontrahent 60', 'błąd: brak w pliku', '1 000,00 zł', '230,00 zł', 'nie ma w pliku']) expect(bledy).toContain(czesc);
    expect(host.querySelectorAll('[data-sekcja="bledy"] li[data-faktura]')).toHaveLength(1);
    expect(tekst()).not.toContain('potwierdź jeszcze');
    expect(wyslane).toHaveBeenCalledTimes(1);
  });

  it('cofnięte potwierdzenie zmienia wynik od razu', async () => {
    await potwierdz();
    await zaznacz(GRUPY[2]!);
    expect(podsumowanie()).toBe('59 z 87 zgodne; jednej faktury z KSeF nie ma w pliku; 27 faktur do sprawdzenia');
    expect(tekst()).toContain('potwierdź jeszcze: o zakupach.');
  });

  it('faktura zaznaczona jako wyjątek przestaje być błędem, a odznaczona wraca', async () => {
    await potwierdz();
    await zaznacz(wyjatek(60));
    expect(podsumowanie()).toBe('86 z 87 zgodne; jedna faktura do sprawdzenia');
    expect(sekcja('do-sprawdzenia')).toContain('biuro wskazało, że potwierdzenie nie dotyczy tej faktury');
    await zaznacz(wyjatek(60));
    expect(podsumowanie()).toBe('86 z 87 zgodne; jednej faktury z KSeF nie ma w pliku');
  });

  it('wyjątkiem może być też faktura zgodna, po rozwinięciu listy', async () => {
    await potwierdz();
    await rozwin('Zgodne (86)');
    await zaznacz(wyjatek(1));
    expect(podsumowanie()).toBe('85 z 87 zgodne; jednej faktury z KSeF nie ma w pliku; jedna faktura do sprawdzenia');
  });

  it('nowy plik zaczyna od nowa: potwierdzenia dotyczą jednego pliku', async () => {
    await potwierdz();
    await wgraj(odpowiedz(faktury, faktury));
    expect(podsumowanie()).toBe('0 z 87 zgodne; 87 faktur do sprawdzenia');
    expect(host.querySelector('[data-bez-roznic]')).toBeNull();
    await potwierdz();
    expect(podsumowanie()).toBe('87 z 87 zgodne');
    expect(host.querySelector('[data-bez-roznic]')?.textContent).toContain('Bez różnic');
  });

  it('odmowa przy następnym pliku chowa poprzedni wynik', async () => {
    const komunikat = 'To plik za październik 2026, a wybrany miesiąc to listopad 2026. Zmień miesiąc albo wgraj właściwy plik.';
    await wgraj({ success: false, error: komunikat }, 422);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(komunikat);
    expect(podsumowanie()).toBeUndefined();
  });
});

describe('korekty (Z-092)', () => {
  const pierwotna = faktura(1);
  const korekta = faktura(2, {
    nettoGr: -50_000, vatGr: -11_500, numerKsef: nr(2).replace('20261110', '20261120'), dataWystawienia: '2026-11-20', korekta: true, korygowaneNumeryKsef: [nr(1)],
    tresc: { ...pierwotna.tresc!, rodzaj: 'KOR', dostawa: 'brak' }, zmianaPozycji: { stawki: ['23'], wDol: true, innaStawka: false },
  });
  const KOREKTY = 'Potwierdzam: o korektach';

  it('o korekty ekran pyta tylko, gdy jakaś jest, a brak korekty w pliku to po potwierdzeniu błąd', async () => {
    await strona();
    await wgraj(odpowiedz([pierwotna], [pierwotna]));
    expect(host.querySelector(`[aria-label="${KOREKTY}"]`)).toBeNull();

    await wgraj(odpowiedz([pierwotna, korekta], [pierwotna]));
    await potwierdz();
    expect(tekst()).toContain('potwierdź jeszcze: o korektach.');
    expect(sekcja('potwierdzenia')).toContain('nie cofnięto go za niezapłaconą fakturę');
    expect(naLiscie('bledy')).toEqual([]);
    await zaznacz(KOREKTY);
    expect(naLiscie('bledy')).toEqual([korekta.numerKsef]);
    expect(sekcja('bledy')).toContain('korekta należy do listopada 2026 r., bo wtedy przesłano ją do KSeF, a w pliku jej nie ma');
    await zaznacz(wyjatek(2));
    expect(naLiscie('bledy')).toEqual([]);
  });
});

describe('pozostałe wyniki', () => {
  it('niezgodne kwoty z obiema kwotami, a informacje zwinięte na końcu', async () => {
    const f = faktura(1);
    const z = zakup(2);
    await strona();
    await wgraj(odpowiedz([f, z], [{ ...f, vatGr: 23_001 }]));
    await potwierdz();
    expect(sekcja('bledy')).toContain('niezgodne kwoty');
    expect(sekcja('bledy')).toContain('230,00 zł');
    expect(sekcja('bledy')).toContain('230,01 zł');
    expect(tekst()).not.toContain('podatek wolno odliczyć');
    await rozwin('Informacje (1)');
    expect(sekcja('informacje')).toContain('podatek wolno odliczyć od listopada 2026 r. do lutego 2027 r.');
    expect([...host.querySelectorAll('[data-sekcja]')].at(-1)?.getAttribute('data-sekcja')).toBe('informacje');
  });

  it('numer z pliku, którego firma nie ma: do sprawdzenia, bez pola wyjątku', async () => {
    await strona();
    await wgraj(odpowiedz([faktura(1)], [faktura(1), faktura(9)]));
    await potwierdz();
    expect(sekcja('do-sprawdzenia')).toContain('tego numeru KSeF nie ma wśród faktur firmy');
    expect(sekcja('do-sprawdzenia')).not.toContain('Potwierdzenie nie dotyczy');
    expect(host.querySelector('[data-bez-roznic]')).toBeNull();
  });

  it.each<[RodzajKlienta]>([['spolka'], ['dzialalnosc']])('%s: każda faktura stoi w dokładnie jednej sekcji, przed potwierdzeniami i po nich', async (rodzaj) => {
    const inna = { ...faktura(3), vatGr: 1 };
    // Zgodna, brak w pliku, inna kwota, nieznana treść, zakup zgodny, zakup spoza pliku i zakup z niższym VAT.
    const faktury = [faktura(1), faktura(2), faktura(3), faktura(4, { tresc: null }), zakup(5), zakup(6), zakup(7)];
    await strona();
    await wgraj(odpowiedz(faktury, [faktura(1), inna, faktura(4), zakup(5), { ...zakup(7), vatGr: 100 }], rodzaj));
    const rozwinWszystko = async () => {
      for (const b of [...host.querySelectorAll<HTMLElement>('button[aria-expanded="false"]')]) await act(async () => b.click());
    };
    const wszystkie = faktury.map((f) => f.numerKsef).sort();
    await rozwinWszystko();
    expect(naLiscie().sort()).toEqual(wszystkie);
    if (rodzaj === 'dzialalnosc') return;
    await potwierdz();
    await rozwinWszystko();
    expect(naLiscie().sort()).toEqual(wszystkie);
    expect(naLiscie('bledy').sort()).toEqual([nr(2), nr(3)]);
    expect(naLiscie('informacje').sort()).toEqual([nr(6), nr(7)]);
  });

  it('faktura uznana po potwierdzeniach za inny miesiąc też może być wyjątkiem i wraca do sprawdzenia', async () => {
    // Dostawa w grudniu, ale biuro wie o zapłacie w listopadzie, więc potwierdzenie o zapłacie jej nie dotyczy.
    const f = faktura(2);
    await strona();
    await wgraj(odpowiedz([faktura(1), { ...f, tresc: { ...f.tresc!, dostawa: { dzien: '2026-12-02' } } }], [faktura(1)]));
    await potwierdz();
    expect(podsumowanie()).toBe('1 z 1 zgodne');
    await rozwin('Faktury z innego miesiąca');
    expect(sekcja('poza-miesiacem')).toContain('należy do grudnia 2026 r.');
    await zaznacz(wyjatek(2));
    expect(podsumowanie()).toBe('1 z 2 zgodne; jedna faktura do sprawdzenia');
    expect(sekcja('do-sprawdzenia')).toContain('FV/2');
    expect(host.querySelector('[data-bez-roznic]')).toBeNull();
  });

  it('faktura z numerem w drugim rejestrze: ekran nie mówi, że jej nie ma w pliku', async () => {
    await strona();
    await wgraj(odpowiedz([faktura(1)], [zakup(1)]));
    expect(sekcja('do-sprawdzenia')).toContain('w pliku zakupy Lp 1');
    expect(sekcja('do-sprawdzenia')).toContain('jest w drugim rejestrze');
    expect(sekcja('do-sprawdzenia')).not.toContain('nie ma w pliku');
  });

  it('nieznana kwota to „nieznana”, nie zero', async () => {
    await strona();
    await wgraj(odpowiedz([faktura(1, { nettoGr: null, vatGr: null })], [faktura(1)]));
    expect(sekcja('do-sprawdzenia')).toContain('nieznana');
    expect(sekcja('do-sprawdzenia')).not.toContain(' 0,00 zł');
  });

  it.each(['spolka', 'dzialalnosc'] as const)('Z-158: inny numer faktury w pliku stoi na liście do sprawdzenia z oboma numerami (%s)', async (rodzaj) => {
    m.klienci = [{ tenant_id: T, biuro_id: 'b', rodzaj }];
    await strona();
    const f = faktura(1, { numerDokumentu: 'FV/12/2027' });
    await wgraj(odpowiedz([f], [{ ...f, numerDokumentu: 'FV/21/2027' }], rodzaj));
    expect(naLiscie('do-sprawdzenia')).toEqual([nr(1)]);
    expect(tekst()).toContain('numer faktury w pliku to „FV/21/2027”, a na fakturze „FV/12/2027”');
    expect(tekst()).toContain('w 14 dni od stwierdzenia błędu');
  });

  it('działalność: samo dopasowanie, bez potwierdzeń i bez ocen', async () => {
    m.klienci = [{ tenant_id: T, biuro_id: 'b', rodzaj: 'dzialalnosc' }];
    await strona();
    await wgraj(odpowiedz([faktura(1), faktura(2)], [faktura(1)], 'dzialalnosc'));
    expect(podsumowanie()).toBe('W pliku z tą samą kwotą: 1 z 2; jedna faktura do sprawdzenia');
    expect(host.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
    expect(tekst()).not.toMatch(/błąd|Potwierdz|zgodne/);
    expect(naLiscie('do-sprawdzenia')).toEqual([nr(2)]);
    await rozwin('Ta sama kwota (1)');
    expect(naLiscie('zgodne')).toEqual([nr(1)]);
    await wgraj(odpowiedz([faktura(1)], [faktura(1)], 'dzialalnosc'));
    expect(host.querySelector('[data-bez-roznic]')?.textContent).toContain('Bez różnic');
  });

  it('plik ponad limit nie wychodzi z przeglądarki', async () => {
    await strona();
    const duzy = new File(['x'], 'jpk.xml');
    Object.defineProperty(duzy, 'size', { value: UPLOAD_FILE_LIMIT_BYTES + 1 });
    await wgraj({}, 200, duzy);
    expect(wyslane).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('najwyżej 10 MB');
  });

  it('odpowiedź bez dopasowania to błąd, a nie pusty wynik', async () => {
    await strona();
    await wgraj({ success: true });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Nie udało się wysłać pliku');
    expect(podsumowanie()).toBeUndefined();
  });
});

describe('zapis wyniku (Z-037)', () => {
  const f = [faktura(1), faktura(2)];
  const przycisk = () => [...host.querySelectorAll<HTMLButtonElement>('[data-zapis] button')][0]!;
  const zapis = () => host.querySelector('[data-zapis]')?.textContent ?? '';
  async function zapisz(body: unknown, status = 200) {
    wyslane.mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    await act(async () => przycisk().click());
  }
  const pole = (nr: number) => (wyslane.mock.calls[nr]![1] as { body: FormData }).body;

  beforeEach(async () => {
    await strona();
    await wgraj(odpowiedz(f, [f[0]!]));
  });

  it('samo wgranie niczego nie zapisuje; przycisk wysyła ten sam plik z odpowiedziami, bez liczb', async () => {
    expect(pole(0).has('zapisz')).toBe(false);
    await potwierdz();
    await zaznacz(wyjatek(2));
    await zapisz(odpowiedz(f, [f[0]!]));
    expect(wyslane).toHaveBeenCalledTimes(2);
    expect(wyslane.mock.calls[1]![0]).toBe(wyslane.mock.calls[0]![0]);
    expect((pole(1).get('plik') as File).name).toBe('jpk.xml');
    expect(JSON.parse(String(pole(1).get('zapisz')))).toEqual({ spolka: true, sprzedaz: true, zakupy: true, korekty: false, wyjatki: [nr(2)], odcisk: 'odcisk 2' });
    expect(zapis()).toContain('Wynik jest zapisany na liście kontrolnej klienta.');
    expect(przycisk().disabled).toBe(true);
  });

  it('gdy faktury zmieniły się od porównania, nic nie jest zapisane: nowa lista i potwierdzenia od nowa', async () => {
    const uwaga = () => host.querySelector('[data-zmienione]')?.textContent;
    await potwierdz();
    expect(podsumowanie()).toBe('1 z 2 zgodne; jednej faktury z KSeF nie ma w pliku');
    const teraz = odpowiedz([...f, faktura(3)], [f[0]!]);
    await zapisz({ ...teraz, zapisano: false });
    expect(uwaga()).toContain('nie jest zapisany');
    expect(zapis()).not.toContain('Wynik jest zapisany');
    expect(zapis()).toContain('zapiszą się jako „do sprawdzenia”');
    expect(host.querySelectorAll('[role="checkbox"][aria-checked="true"]')).toHaveLength(0);
    await potwierdz();
    expect(podsumowanie()).toBe('1 z 3 zgodne; 2 faktur z KSeF nie ma w pliku');
    await zapisz(teraz);
    expect(JSON.parse(String(pole(2).get('zapisz')))).toMatchObject({ sprzedaz: true, odcisk: 'odcisk 3' });
    expect(zapis()).toContain('Wynik jest zapisany');
    expect(uwaga()).toBeUndefined();
  });

  it('w trakcie zapisu nie da się wgrać następnego pliku', async () => {
    let odpowiedzSerwera: (r: Response) => void = () => {};
    wyslane.mockReturnValue(new Promise<Response>((tak) => (odpowiedzSerwera = tak)));
    await act(async () => przycisk().click());
    const plik = () => host.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(plik().disabled).toBe(true);
    await act(async () => odpowiedzSerwera(new Response(JSON.stringify(odpowiedz(f, [f[0]!])), { status: 200, headers: { 'content-type': 'application/json' } })));
    expect(plik().disabled).toBe(false);
  });

  it('zmiana odpowiedzi po zapisie prosi o nowy zapis', async () => {
    await potwierdz();
    await zapisz(odpowiedz(f, [f[0]!]));
    await zaznacz(GRUPY[1]!);
    expect(zapis()).toContain('Zapisz wynik jeszcze raz.');
    expect(zapis()).toContain('zapiszą się jako „do sprawdzenia”');
    expect(przycisk().disabled).toBe(false);
  });

  it('błąd zapisu zostawia wynik i odpowiedzi, a przycisk pozwala ponowić', async () => {
    await potwierdz();
    await zapisz({ success: false, error: 'Nie udało się zapisać wyniku. Spróbuj ponownie za chwilę.' }, 500);
    expect(host.querySelector('[data-zapis] [role="alert"]')?.textContent).toContain('Nie udało się zapisać wyniku.');
    expect(zapis()).not.toContain('Wynik jest zapisany');
    expect(podsumowanie()).toBe('1 z 2 zgodne; jednej faktury z KSeF nie ma w pliku');
    expect(przycisk().disabled).toBe(false);
  });
});
